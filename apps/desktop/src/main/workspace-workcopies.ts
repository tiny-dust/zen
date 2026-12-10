import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, realpath, stat, readdir, rmdir, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { getDb } from "./model-db-connection";
import { getSession, getWorkspace } from "./workspace-db";
import { zenWorktreesRoot } from "./zen-dir";
import { discoverGitRepositories } from "./git-discovery";
import { execFileAsync } from "./git-exec";
import { withWorkspaceMutation } from "./workspace-control";
import { withSessionBindingChange } from "./session-binding-lock";
import { canonical, inside, snapshot } from "./workspace-repository-state";

function table() {
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS session_workspace_copies(
    session_id TEXT PRIMARY KEY, source_root TEXT NOT NULL, execution_root TEXT NOT NULL,
    repositories_json TEXT NOT NULL DEFAULT '[]', error TEXT
  )`);
  return db;
}
interface CopyRow {
  session_id: string;
  source_root: string;
  execution_root: string;
  repositories_json: string;
  error: string | null;
}
export function hasAggregateSessionWorkcopy(sessionId: string): boolean {
  return !!table()
    .prepare("SELECT 1 FROM session_workspace_copies WHERE session_id=?")
    .get(sessionId);
}
export function hasAggregateWorkcopyInWorkspace(workspaceId: string): boolean {
  return !!table()
    .prepare(
      `SELECT 1 FROM session_workspace_copies c JOIN chat_sessions s ON s.id=c.session_id WHERE s.workspace_id=? LIMIT 1`,
    )
    .get(workspaceId);
}
export function removeAggregateWorkcopy(
  workspaceId: string,
  sessionId: string,
): Promise<void> {
  if (pending.has(sessionId))
    return Promise.reject(new Error("工作副本正在创建或移除，请稍后重试"));
  const operation = withSessionBindingChange(sessionId, () =>
    removeCopy(workspaceId, sessionId),
  ).finally(() => pending.delete(sessionId));
  pending.set(sessionId, operation);
  return operation;
}
async function removeCopy(
  workspaceId: string,
  sessionId: string,
): Promise<void> {
  const session = getSession(sessionId)?.session;
  if (!session || session.workspaceId !== workspaceId)
    throw new Error("会话与工作区不匹配");
  const db = table();
  const row = db
    .prepare("SELECT * FROM session_workspace_copies WHERE session_id=?")
    .get(sessionId) as CopyRow | undefined;
  if (!row) return;
  if (row.execution_root !== managedRoot(sessionId))
    throw new Error("拒绝移除非托管目录");
  const paths = JSON.parse(row.repositories_json) as string[];
  const targets = paths.map((source) => ({
    source,
    target: join(row.execution_root, relative(row.source_root, source)),
  }));
  for (const { target } of targets) {
    const status = await runGit(target, [
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignored",
    ]);
    if (status.trim())
      throw new Error("工作副本有修改、未跟踪或忽略文件，请先处理后移除");
  }
  await withWorkspaceMutation(
    { ownerId: sessionId, workspaceRoot: row.execution_root, kind: "branch" },
    async () => {
      try {
        const remaining = [...paths];
        for (const { source, target } of targets) {
          await runGit(source, ["worktree", "remove", target]);
          remaining.splice(remaining.indexOf(source), 1);
          db.prepare(
            "UPDATE session_workspace_copies SET repositories_json=? WHERE session_id=?",
          ).run(JSON.stringify(remaining), sessionId);
        }
        db.prepare(
          "DELETE FROM session_workspace_copies WHERE session_id=?",
        ).run(sessionId);
        const removeEmpty = async (path: string): Promise<void> => {
          for (const entry of await readdir(path, {
            withFileTypes: true,
          }).catch(() => []))
            if (entry.isDirectory()) await removeEmpty(join(path, entry.name));
          await rmdir(path).catch(() => undefined);
        };
        await removeEmpty(row.execution_root);
      } catch (error) {
        db.prepare(
          "UPDATE session_workspace_copies SET error=? WHERE session_id=?",
        ).run(error instanceof Error ? error.message : "移除未完成", sessionId);
        throw error;
      }
    },
  );
}
export async function workspaceExecutionRoots(
  workspaceId: string,
): Promise<string[]> {
  const source = getWorkspace(workspaceId)?.path;
  if (!source) throw new Error("工作区未绑定目录");
  const canonical = await realpath(source);
  const rows = table()
    .prepare("SELECT * FROM session_workspace_copies WHERE source_root=?")
    .all(canonical) as CopyRow[];
  return [
    canonical,
    ...rows
      .filter(
        (row) =>
          !row.error &&
          getSession(row.session_id)?.session.workspaceId === workspaceId,
      )
      .map((row) => row.execution_root),
  ];
}
function managedRoot(sessionId: string): string {
  return join(
    zenWorktreesRoot(),
    `multi-${createHash("sha256").update(sessionId).digest("hex").slice(0, 20)}`,
  );
}
async function runGit(cwd: string, args: string[]): Promise<string> {
  return (
    await execFileAsync("git", args, {
      cwd,
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    })
  ).stdout;
}
export async function resolveAggregateWorkcopyRoot(
  sessionId: string,
  projectPath: string,
): Promise<string | null> {
  await pending.get(sessionId);
  const row = table()
    .prepare("SELECT * FROM session_workspace_copies WHERE session_id=?")
    .get(sessionId) as CopyRow | undefined;
  if (!row) return null;
  if (
    row.source_root !== (await realpath(projectPath)) ||
    row.execution_root !== managedRoot(sessionId)
  )
    throw new Error("会话多仓工作副本绑定不匹配");
  if (row.error)
    throw new Error(
      `工作副本尚未完整创建：${row.error}；请在工作区管理页继续处理`,
    );
  if (!(await stat(row.execution_root).catch(() => null))?.isDirectory())
    throw new Error("会话工作副本目录丢失，拒绝回退到源目录");
  for (const source of JSON.parse(row.repositories_json) as string[]) {
    const target = join(row.execution_root, relative(row.source_root, source));
    const actual = await runGit(target, ["rev-parse", "--show-toplevel"])
      .then((value) => realpath(value.trim()))
      .catch(() => null);
    if (actual !== (await realpath(target).catch(() => null)) || !actual)
      throw new Error("会话中的仓库工作树已丢失或损坏，拒绝回退到源目录");
  }
  return row.execution_root;
}
const pending = new Map<string, Promise<void>>();
interface CarryRepositoryFiles { path: string; files: string[]; head?: string; branch?: string }
export function createAggregateWorkcopy(
  workspaceId: string,
  sessionId: string,
  repoPaths: string[],
  carry?: CarryRepositoryFiles[],
  assertIdle?: () => void,
): Promise<void> {
  const previous = pending.get(sessionId);
  if (previous)
    return Promise.reject(new Error("工作副本正在创建或移除，请稍后重试"));
  const operation = withSessionBindingChange(sessionId, () => {
    assertIdle?.();
    return create(workspaceId, sessionId, repoPaths, carry);
  },
  ).finally(() => pending.delete(sessionId));
  pending.set(sessionId, operation);
  return operation;
}
async function create(
  workspaceId: string,
  sessionId: string,
  repoPaths: string[],
  carry?: CarryRepositoryFiles[],
): Promise<void> {
  const session = getSession(sessionId)?.session;
  const workspace = getWorkspace(workspaceId);
  if (!session || session.workspaceId !== workspaceId || !workspace?.path)
    throw new Error("会话与工作区不匹配");
  if (!repoPaths.length || repoPaths.length > 50)
    throw new Error("请选择1至50个源码仓库（包含需要的本地源码依赖）");
  const source = await realpath(workspace.path);
  const found = await discoverGitRepositories(source);
  const chosen = await Promise.all(
    [...new Set(repoPaths)].map(async (path) => {
      const canonical = await realpath(path);
      if (!found.some((repo) => repo.path === canonical))
        throw new Error("工作副本仓库不属于此工作区");
      const sub = relative(source, canonical);
      if (isAbsolute(sub) || sub === ".." || sub.startsWith(`..${sep}`))
        throw new Error("不支持工作区范围外的仓库");
      return { path: canonical, sub };
    }),
  );
  for (const left of chosen)
    for (const right of chosen) {
      if (left === right) continue;
      const rel = relative(left.path, right.path);
      if (
        !rel ||
        (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
      )
        throw new Error("父子嵌套仓库请分别建立会话副本，避免目录互相覆盖");
    }
  const carryByPath = new Map(await Promise.all((carry ?? []).map(async item => {
    const path = await realpath(item.path);
    if (!chosen.some(repo => repo.path === path) || !Array.isArray(item.files) || item.files.length > 2000)
      throw new Error("移交文件范围不属于所选仓库");
    return [path, item] as const;
  })));
  const db = table();
  const legacy = db
    .prepare("SELECT 1 FROM session_worktrees WHERE session_id=?")
    .get(sessionId);
  if (legacy) throw new Error("请先处理现有单仓工作树，再创建多仓工作副本");
  const existing = db
    .prepare("SELECT * FROM session_workspace_copies WHERE session_id=?")
    .get(sessionId) as CopyRow | undefined;
  const root = managedRoot(sessionId);
  if (
    existing &&
    (existing.source_root !== source || existing.execution_root !== root)
  )
    throw new Error("已有工作副本属于其它目录");
  const completed: string[] = existing
    ? (JSON.parse(existing.repositories_json) as string[])
    : [];
  db.prepare(
    `INSERT INTO session_workspace_copies(session_id,source_root,execution_root,repositories_json,error) VALUES(?,?,?,?,'正在创建')
    ON CONFLICT(session_id) DO UPDATE SET error='正在创建'`,
  ).run(sessionId, source, root, JSON.stringify(completed));
  try {
    for (const repo of chosen) {
      if (completed.includes(repo.path)) continue;
      const target = repo.sub ? join(root, repo.sub) : root;
      if (await stat(target).catch(() => null))
        throw new Error(`目标目录已存在：${target}；保留已有内容，请人工核对`);
      await mkdir(resolve(target, ".."), { recursive: true });
      const head = (
        await runGit(repo.path, ["rev-parse", "--verify", "HEAD"])
      ).trim();
      const branch = `zen/workspace-${createHash("sha256").update(sessionId).digest("hex").slice(0, 10)}-${randomUUID().slice(0, 8)}`;
      await runGit(repo.path, ["worktree", "add", "-b", branch, target, head]);
      completed.push(repo.path);
      db.prepare(
        "UPDATE session_workspace_copies SET repositories_json=? WHERE session_id=?",
      ).run(JSON.stringify(completed), sessionId);
    }
    for (const repo of chosen) {
      const target = await realpath(repo.sub ? join(root, repo.sub) : root);
      const carried = carryByPath.get(repo.path);
      const files = carried?.files ?? [];
      const before = carried ? await snapshot(repo.path, files.map(file => resolve(repo.path, file))) : undefined;
      if (before && ((carried?.head !== undefined && carried.head !== before.head) || (carried?.branch !== undefined && carried.branch !== before.branch)))
        throw new Error("移交前仓库版本已变化，请刷新后重试");
      if (before && before.head !== (await runGit(target, ["rev-parse", "HEAD"])).trim())
        throw new Error("创建工作树期间源提交发生变化，已保留源文件和副本，请核对后继续");
      if (files.length) {
        await withWorkspaceMutation({ ownerId: sessionId, workspaceRoot: target, paths: files, kind: "file" }, async () => {
          for (const file of files) {
            const from = resolve(repo.path, file);
            const to = resolve(target, file);
            if (!inside(repo.path, from) || !inside(target, to) || file.split(/[\\/]/).some(part => part.toLowerCase() === ".git"))
              throw new Error("移交文件路径超出仓库范围");
            // Canonicalize parents before writes: a tracked directory symlink must not escape the checkout.
            const parent = resolve(to, "..");
            if (!inside(target, await canonical(parent))) throw new Error("移交目标目录含工作树外的符号链接");
            if (!inside(repo.path, await canonical(resolve(from, "..")))) throw new Error("移交源目录含仓库外的符号链接");
            await mkdir(parent, { recursive: true });
            const info = await lstat(from).catch((error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return null;
              throw error;
            });
            if (info?.isDirectory()) throw new Error("会话文件列表包含目录，拒绝扩大复制范围");
            await rm(to, { force: true });
            if (info) await cp(from, to, { verbatimSymlinks: true });
          }
          const after = await snapshot(repo.path, files.map(file => resolve(repo.path, file)));
          if (before && (before.head !== after.head || before.branch !== after.branch || files.some(file => before.hashes.get(file) !== after.hashes.get(file))))
            throw new Error("移交期间源文件发生变化，已保留源文件和副本，请核对后继续");
        });
      }
    }
    db.prepare(
      "UPDATE session_workspace_copies SET error=NULL WHERE session_id=?",
    ).run(sessionId);
  } catch (error) {
    db.prepare(
      "UPDATE session_workspace_copies SET error=? WHERE session_id=?",
    ).run(error instanceof Error ? error.message : "创建失败", sessionId);
    throw error;
  }
}
