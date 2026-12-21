import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";

import type { RepoWorktree, WorktreeListResult, WorktreeRemoveResult } from "@vela/shared";

import { git } from "./git-exec";
import { requireGitPath } from "./git-ipc-mutation";
import { describeGitError, isSafeRefName } from "./git-remote";
import { findSessionIdByWorktreePath } from "./session-worktree";
import { canonical, inside } from "./workspace-repository-state";
import { zenWorktreesRoot } from "./zen-dir";

interface ParsedWorktree {
  path: string;
  head: string;
  branchRef: string;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  lockReason: string;
  prunable: boolean;
}

/**
 * `git worktree list --porcelain -z`：字段之间用 \0 分隔，块之间多一个 \0。
 * 路径可能含空格/换行，不能按行切。
 */
export function parseWorktreeListPorcelain(output: string): ParsedWorktree[] {
  const blocks: ParsedWorktree[] = [];
  let current: ParsedWorktree | null = null;
  for (const token of output.split("\0")) {
    if (!token) {
      if (current) {
        blocks.push(current);
        current = null;
      }
      continue;
    }
    const space = token.indexOf(" ");
    const key = space === -1 ? token : token.slice(0, space);
    const value = space === -1 ? "" : token.slice(space + 1);
    if (key === "worktree") {
      // 正常由空 token 分块；这里兜底，避免首个块前缺分隔时丢数据
      if (current) {
        blocks.push(current);
      }
      current = {
        path: value,
        head: "",
        branchRef: "",
        detached: false,
        bare: false,
        locked: false,
        lockReason: "",
        prunable: false,
      };
      continue;
    }
    if (!current) {
      continue;
    }
    if (key === "HEAD") {
      current.head = value;
    } else if (key === "branch") {
      current.branchRef = value;
    } else if (key === "detached") {
      current.detached = true;
    } else if (key === "bare") {
      current.bare = true;
    } else if (key === "locked") {
      current.locked = true;
      current.lockReason = value;
    } else if (key === "prunable") {
      current.prunable = true;
    }
  }
  if (current) {
    blocks.push(current);
  }
  return blocks;
}

async function readWorktrees(repoPath: string): Promise<ParsedWorktree[]> {
  return parseWorktreeListPorcelain(await git(repoPath, ["worktree", "list", "--porcelain", "-z"]));
}

function branchLabel(entry: ParsedWorktree): string {
  if (entry.branchRef) {
    return entry.branchRef.replace(/^refs\/heads\//, "");
  }
  if (entry.bare) {
    return "bare";
  }
  return `detached@${entry.head.slice(0, 7) || "unknown"}`;
}

function blockedReasonOf(entry: ParsedWorktree, index: number, managedRoot: string, sessionId: string | null): string | undefined {
  if (index === 0 || entry.bare) {
    return "主工作树不能删除";
  }
  if (entry.locked) {
    return entry.lockReason ? `该工作树已锁定（${entry.lockReason}）` : "该工作树已锁定";
  }
  const container = relative(managedRoot, entry.path).split(sep)[0] ?? "";
  if (sessionId || (inside(managedRoot, entry.path) && /^(automatic-|multi-)/.test(container))) {
    return "工作树由会话管理，请先在对应会话中处理";
  }
  return undefined;
}

/**
 * 仓库里 Git 登记的全部工作树（含 Agent / 其他工具创建的链接工作树）。
 * repoPath 可以是仓库根或仓库内任意目录；返回的 repoPath 统一为 Git 认定的主工作树路径。
 */
export async function listRepoWorktrees(
  repoPath: string,
  currentPath?: string,
): Promise<WorktreeListResult> {
  const target = repoPath?.trim();
  if (!target) {
    return { repos: [], error: "仓库路径不能为空" };
  }
  try {
    const entries = await readWorktrees(target);
    if (!entries.length) {
      return { repos: [], error: "该目录不是 Git 仓库" };
    }
    const root = resolve(entries[0]!.path);
    const current = currentPath?.trim() ? resolve(currentPath) : null;
    const managed = entries.length > 1 ? await canonical(zenWorktreesRoot()) : "";
    const worktrees: RepoWorktree[] = [];
    for (const [index, entry] of entries.entries()) {
      const entryPath = resolve(entry.path);
      // 权限错误、重定向与真实缺失分开，只有 Git 也认定可清理时才允许移除登记。
      const info = await lstat(entryPath).catch((error: NodeJS.ErrnoException) =>
        error.code === "ENOENT" ? null : undefined);
      const missing = info === null;
      const sessionId = index === 0 ? null : findSessionIdByWorktreePath(entryPath);
      const blockedReason = blockedReasonOf(entry, index, managed, sessionId)
        ?? (missing ? (entry.prunable ? undefined : "Git 未确认该工作树登记可清理，请检查仓库状态")
          : !info?.isDirectory() || entry.prunable ? "工作树目录与 Git 登记不符，请先检查" : undefined);
      worktrees.push({
        path: entryPath,
        branch: branchLabel(entry),
        head: entry.head,
        kind: index === 0 ? "main" : "linked",
        detached: entry.detached,
        bare: entry.bare,
        locked: entry.locked,
        ...(entry.lockReason ? { lockReason: entry.lockReason } : {}),
        prunable: entry.prunable,
        missing,
        ...(sessionId ? { sessionId } : {}),
        current: !!current && inside(entryPath, current),
        operable: !entry.bare && !!info?.isDirectory() && !entry.prunable,
        ...(blockedReason ? { blockedReason } : {}),
      });
    }
    return { repos: [{ repoPath: root, repoName: basename(root), worktrees }] };
  } catch (error) {
    return { repos: [], error: describeGitError(error, "读取工作树列表失败") };
  }
}

/** 面板新建工作树不绑定会话，不从分支名或渲染层参数拼接目录。 */
export async function createWorktree(
  repoPath: string,
  name: string,
): Promise<{ ok: boolean; path?: string; error?: string }> {
  try {
    const repo = requireGitPath(repoPath);
    const branch = typeof name === "string" ? name.trim() : "";
    if (!isSafeRefName(branch) || branch.includes("@{")) return { ok: false, error: "分支名不合法" };
    await git(repo, ["check-ref-format", "--branch", branch]);
    const head = (await git(repo, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    const root = zenWorktreesRoot();
    const repoRoot = (await git(repo, ["rev-parse", "--show-toplevel"])).trimEnd();
    if (inside(repoRoot, await canonical(root))) return { ok: false, error: "工作树目录不能位于当前仓库内" };
    await mkdir(root, { recursive: true });
    if (!(await lstat(root)).isDirectory()) return { ok: false, error: "工作树根目录不合法" };
    const path = join(await realpath(root), `panel-${randomUUID()}`);
    await git(repo, ["worktree", "add", "-b", branch, path, head]);
    return { ok: true, path };
  } catch (error) {
    return { ok: false, error: describeGitError(error, "创建工作树失败") };
  }
}

/** 只移除当前仓库登记的单个链接工作树，不强制删除、不删分支。 */
export async function removeWorktree(
  repoPath: string,
  worktreePath: string,
  pruneOnly = false,
): Promise<WorktreeRemoveResult> {
  try {
    const label = "仓库路径与工作树路径";
    const repo = requireGitPath(repoPath, label);
    const target = requireGitPath(worktreePath, label);
    const entries = await readWorktrees(repo);
    const index = entries.findIndex((entry) => resolve(entry.path) === target);
    const entry = entries[index];
    if (!entry) return { ok: false, error: "该目录不是这个仓库登记的工作树" };
    const blocked = blockedReasonOf(entry, index, await canonical(zenWorktreesRoot()), findSessionIdByWorktreePath(target));
    if (blocked) return { ok: false, error: blocked };

    const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (info) {
      if (pruneOnly) return { ok: false, error: "工作树目录已恢复，未清理登记。请刷新后重新确认" };
      if (!info.isDirectory() || entry.prunable || await realpath(target) !== target) {
        return { ok: false, error: "工作树目录与 Git 登记不符，请先检查" };
      }
      const changes = await git(target, ["status", "--porcelain", "--untracked-files=all", "--ignored"]);
      if (changes.trim()) return { ok: false, error: "工作树内仍有修改、未跟踪或忽略的文件，请先处理后再移除" };
    } else if (!entry.prunable) {
      return { ok: false, error: "Git 未确认该工作树登记可清理，请检查仓库状态" };
    }

    // 目录已丢失时也只删除目标登记；不能用会波及同仓其他工作树的 prune。
    await git(resolve(entries[0]!.path), ["worktree", "remove", target]);
    return info ? { ok: true } : { ok: true, pruned: true };
  } catch (error) {
    return { ok: false, error: describeGitError(error, "移除工作树失败") };
  }
}
