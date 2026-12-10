import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { SessionRepositoryAction, SessionRepositoryActionResult, SessionRepositoryChange, WorkspaceOverview } from "@zen/shared";

import { commitChanges, pushWithUpstream } from "./git-ipc-write";
import { git } from "./git-exec";
import { getWorkspaceCoordinator, withWorkspaceMutation } from "./workspace-control";
import { snapshot, inside, canonical } from "./workspace-repository-state";
import { createAggregateWorkcopy } from "./workspace-workcopies";
import { resolveSessionWorktreeRoot } from "./session-worktree";
import { withSessionBindingChange } from "./session-binding-lock";
import { getSession } from "./workspace-db";

export type SessionOverviewReader = (workspaceId: string, sessionId: string) => Promise<WorkspaceOverview>;

function safeFile(root: string, file: string): boolean {
  return !!file && !isAbsolute(file) && !file.split(/[\\/]/).some(part => part.toLowerCase() === ".git") && inside(root, resolve(root, file));
}

async function newFileLines(path: string): Promise<{ additions: number; binaryFiles: number }> {
  const info = await lstat(path).catch(() => null);
  if (info?.isSymbolicLink()) return { additions: 1, binaryFiles: 0 };
  if (!info || !info.isFile()) return { additions: 0, binaryFiles: 0 };
  let additions = 0;
  let lastByte = -1;
  for await (const chunk of createReadStream(path)) {
    const bytes = chunk as Buffer;
    if (bytes.includes(0)) return { additions: 0, binaryFiles: 1 };
    for (const byte of bytes) if (byte === 10) additions++;
    lastByte = bytes.at(-1) ?? lastByte;
  }
  if (lastByte >= 0 && lastByte !== 10) additions++;
  return { additions, binaryFiles: 0 };
}

/** Read only the recorded repositories and paths, never all workspace dirt. */
export async function readSessionRepositoryChanges(
  readOverview: SessionOverviewReader, workspaceId: string, sessionId: string,
): Promise<SessionRepositoryChange[]> {
  const overview = await readOverview(workspaceId, sessionId);
  const rows: SessionRepositoryChange[] = [];
  for (const repo of overview.repositories) {
    const records = overview.changes.filter(change => change.sessionId === sessionId && change.repositoryId === repo.id);
    const targets = [...new Set(records.map(change => change.executionPath ?? repo.path))];
    for (const executionPath of targets) {
      const row: SessionRepositoryChange = {
        repositoryId: repo.id, name: repo.name, repositoryPath: repo.path, executionPath,
        branch: repo.branch, head: repo.head, files: [], additions: 0, deletions: 0, binaryFiles: 0,
      };
      try {
        const state = await snapshot(executionPath);
        row.branch = state.branch; row.head = state.head;
        const recorded = new Set(records.filter(change => (change.executionPath ?? repo.path) === executionPath).map(change => change.path));
        // Older persisted ledgers only recorded the destination of a rename.
        const porcelain = (await git(executionPath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).split("\0");
        for (let index = 0; index < porcelain.length; index++) {
          const entry = porcelain[index]!;
          if (!/R|C/.test(entry.slice(0, 2))) continue;
          const from = porcelain[++index];
          if (entry.slice(0, 2).includes("R") && from && (recorded.has(entry.slice(3)) || recorded.has(from))) {
            recorded.add(entry.slice(3)); recorded.add(from);
          }
        }
        row.files = state.dirtyFiles.filter(file => recorded.has(file) && safeFile(executionPath, file));
        if (row.files.length) {
          const stats = state.head ? await git(executionPath, ["--literal-pathspecs", "diff", "HEAD", "--no-renames", "--numstat", "-z", "--", ...row.files]) : "";
          const counted = new Set<string>();
          for (const entry of stats.split("\0")) {
            const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
            if (!match || !recorded.has(match[3]!)) continue;
            counted.add(match[3]!);
            if (match[1] === "-" || match[2] === "-") row.binaryFiles++;
            else { row.additions += Number(match[1]); row.deletions += Number(match[2]); }
          }
          for (const file of row.files) {
            if (counted.has(file)) continue;
            const tracked = await git(executionPath, ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", file]).then(() => true, () => false);
            if (!tracked || !state.head) {
              const parent = await canonical(resolve(executionPath, file, ".."));
              if (!inside(executionPath, parent)) throw new Error("文件目录指向仓库外部，无法统计");
              const counts = await newFileLines(resolve(executionPath, file));
              row.additions += counts.additions; row.binaryFiles += counts.binaryFiles;
            }
          }
        }
      } catch (cause) { row.error = cause instanceof Error ? cause.message : "仓库状态读取失败"; }
      rows.push(row);
    }
  }
  return rows;
}

function assertCurrent(row: SessionRepositoryChange, request: SessionRepositoryAction) {
  if (row.error) throw new Error(row.error);
  if (row.branch !== request.expectedBranch || row.head !== request.expectedHead)
    throw new Error("仓库分支或提交已变化，请刷新后重试");
}

/** Main revalidates the chat and actual checkout; no mutable renderer selection is consulted. */
export async function runSessionRepositoryAction(
  readOverview: SessionOverviewReader, request: SessionRepositoryAction, isSessionBusy: (id: string) => boolean,
): Promise<SessionRepositoryActionResult> {
  try {
    if (!request || !request.workspaceId || !request.sessionId) throw new Error("缺少工作区或会话身份");
    const overview = await readOverview(request.workspaceId, request.sessionId);
    if (isSessionBusy(request.sessionId) || getWorkspaceCoordinator().hasActiveOperations(request.sessionId))
      throw new Error("会话正在执行，请先停止后再操作仓库");
    const rows = await readSessionRepositoryChanges(readOverview, request.workspaceId, request.sessionId);
    const row = rows.find(item => item.repositoryPath === request.repositoryPath && item.executionPath === request.executionPath);
    if (!row) throw new Error("仓库不属于当前会话的改动，请刷新后重试");
    assertCurrent(row, request);
    if (getWorkspaceCoordinator().hasActiveOperationsAt(row.executionPath)) throw new Error("该仓库仍有运行中的写入，请稍后重试");
    if (request.action === "handoff") {
      if (getSession(request.sessionId)?.session.runtimeCli)
        throw new Error("外部 CLI 会话暂不支持安全移交工作树；请使用 API 会话，避免恢复的 CLI 继续写入源目录");
      if (await resolveSessionWorktreeRoot(request.sessionId, overview.root)) throw new Error("会话已经在工作树中");
      if (rows.some(item => item.executionPath !== item.repositoryPath))
        throw new Error("会话已有自动隔离改动，请先在工作区管理中完成回迁再移交工作树");
      if (rows.some(item => item.error)) throw new Error("部分仓库状态不可用，暂时不能移交");
      const paths = [...new Set(rows.map(item => item.repositoryPath))];
      return await withWorkspaceMutation({ ownerId: request.sessionId, workspaceRoot: overview.root, paths, kind: "file" }, async () => {
        if (isSessionBusy(request.sessionId)) throw new Error("会话已开始执行，请停止后再移交");
        const latest = await readSessionRepositoryChanges(readOverview, request.workspaceId, request.sessionId);
        if (latest.length !== rows.length || rows.some(item => {
          const current = latest.find(next => next.executionPath === item.executionPath);
          return !current || current.error || current.head !== item.head || current.branch !== item.branch ||
            [...current.files].sort().join("\0") !== [...item.files].sort().join("\0");
        })) throw new Error("移交前会话文件范围已变化，请刷新后重试");
        for (const item of rows) {
          const state = await snapshot(item.executionPath);
          if (state.head !== item.head || state.branch !== item.branch || item.files.some(file => !state.dirtyFiles.includes(file)))
            throw new Error("移交前仓库状态已变化，请刷新后重试");
        }
        await createAggregateWorkcopy(request.workspaceId, request.sessionId, paths,
          rows.map(item => ({ path: item.repositoryPath, files: item.files, head: item.head, branch: item.branch })),
          () => { if (isSessionBusy(request.sessionId)) throw new Error("会话已开始执行，请停止后再移交"); });
        const root = await resolveSessionWorktreeRoot(request.sessionId, overview.root);
        if (!root) throw new Error("工作树绑定未生效，请检查工作区管理");
        for (const path of paths) await getWorkspaceCoordinator().transferChanges(request.sessionId, path, resolve(root, relative(overview.root, path)));
        return { ok: true };
      });
    }
    const kind = request.action === "checkout" ? "branch" : request.action === "commit" ? "history" : "git";
    return await withSessionBindingChange(request.sessionId, () => withWorkspaceMutation({ ownerId: request.sessionId, workspaceRoot: row.executionPath, paths: [row.executionPath], kind }, async () => {
      const state = await snapshot(row.executionPath);
      assertCurrent({ ...row, branch: state.branch, head: state.head }, request);
      if (isSessionBusy(request.sessionId)) throw new Error("会话已开始执行，请停止后再操作");
      if (request.action === "commit") {
        const files = row.files.filter(file => state.dirtyFiles.includes(file));
        if (!files.length) throw new Error("当前会话没有未提交的文件改动");
        return commitChanges(row.executionPath, "", files, { scopedPaths: true, model: request.model });
      }
      if (request.action === "push") {
        await pushWithUpstream(row.executionPath);
        return { ok: true };
      }
      if (request.action === "checkout") {
        const branch = request.branch?.trim();
        if (!branch || branch.startsWith("-")) throw new Error("分支名称无效");
        await git(row.executionPath, ["check-ref-format", "--branch", branch]);
        const local = await git(row.executionPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
        if (local) await git(row.executionPath, ["switch", "--no-guess", branch]);
        else {
          const remote = await git(row.executionPath, ["show-ref", "--verify", "--quiet", `refs/remotes/${branch}`]).then(() => true, () => false);
          const slash = branch.indexOf("/");
          if (!remote || slash < 1 || !branch.slice(slash + 1)) throw new Error("目标分支已不存在，请刷新后重试");
          await git(row.executionPath, ["switch", "--track", "-c", branch.slice(slash + 1), branch]);
        }
        return { ok: true };
      }
      throw new Error("仓库操作无效");
    }));
  } catch (cause) { return { ok: false, error: cause instanceof Error ? cause.message : "仓库操作失败" }; }
}
