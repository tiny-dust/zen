import { ipcRenderer } from "electron";

import type {
  GitBranchCleanupResult,
  GitBranches,
  GitCommitBatch,
  GitCommitDetail,
  GitLogEntry,
  GitPullRequest,
  GitRepository,
  GitStashEntry,
  GitStatus,
  GitSyncResult,
  WorktreeListResult,
  WorktreeRemoveResult,
} from "@vela/shared";

/** 补全类任务（commit message 等）显式指定的模型：优先于全局选中 */
export interface GitCompletionModel {
  providerId?: string;
  modelId?: string;
}

export const gitApi = {
  git: {
    discover(root: string): Promise<GitRepository[]> {
      return ipcRenderer.invoke("git:discover", root);
    },
    info(cwd?: string): Promise<{ repo: string; branch: string }> {
      return ipcRenderer.invoke("git:info", cwd);
    },
    status(cwd?: string): Promise<GitStatus | null> {
      return ipcRenderer.invoke("git:status", cwd);
    },
    diff(cwd: string | undefined, path: string, staged = false): Promise<string | null> {
      return ipcRenderer.invoke("git:diff", cwd, path, staged);
    },
    commit(
      cwd: string,
      message: string,
      files: string[],
      options?: {
        push?: boolean;
        includeUnstaged?: boolean;
        autoMessage?: boolean;
        /** 只提交已暂存内容（VS Code 行为）：不再先 git add */
        stagedOnly?: boolean;
        model?: GitCompletionModel;
      },
    ): Promise<{ ok: boolean; error?: string; output?: string; message?: string; aiNote?: string; pushError?: string }> {
      return ipcRenderer.invoke("git:commit", cwd, message, files, options);
    },
    log(cwd?: string, ref?: string, skip?: number): Promise<GitLogEntry[]> {
      return ipcRenderer.invoke("git:log", cwd, ref, skip);
    },
    commitDetail(cwd: string | undefined, hash: string): Promise<GitCommitDetail | null> {
      return ipcRenderer.invoke("git:commit-detail", cwd, hash);
    },
    commitFileDiff(
      cwd: string | undefined,
      hash: string,
      path: string,
    ): Promise<string | null> {
      return ipcRenderer.invoke("git:commit-diff", cwd, hash, path);
    },
    commitBatched(
      cwd: string,
      files: string[],
      options?: { push?: boolean; model?: GitCompletionModel },
    ): Promise<{
      ok: boolean;
      batches: GitCommitBatch[];
      error?: string;
      /** AI 规划失败原因：非空表示批次是目录兜底分组而非按内容分组 */
      planNote?: string;
    }> {
      return ipcRenderer.invoke("git:commit-batched", cwd, files, options);
    },
    aiMessage(cwd: string, model?: GitCompletionModel, draft?: string): Promise<string> {
      return ipcRenderer.invoke("git:ai-message", cwd, model, draft);
    },
    createBranch(
      cwd: string,
      name: string,
      base?: string,
    ): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("git:create-branch", cwd, name, base);
    },
    push(cwd: string): Promise<{ ok: boolean; error?: string; output?: string }> {
      return ipcRenderer.invoke("git:push", cwd);
    },
    fetch(cwd: string): Promise<GitSyncResult> {
      return ipcRenderer.invoke("git:fetch", cwd);
    },
    pull(cwd: string): Promise<GitSyncResult> {
      return ipcRenderer.invoke("git:pull", cwd);
    },
    cleanupBranches(cwd: string, confirmed: boolean): Promise<GitBranchCleanupResult> {
      return ipcRenderer.invoke("git:cleanup-branches", cwd, confirmed);
    },
    merge(cwd: string, branch: string): Promise<GitSyncResult> {
      return ipcRenderer.invoke("git:merge", cwd, branch);
    },
    mergeAbort(cwd: string): Promise<GitSyncResult> {
      return ipcRenderer.invoke("git:merge-abort", cwd);
    },
    /** 撤回工作区改动：files 为空撤回全部（不可恢复，UI 侧需二次确认） */
    discard(cwd: string, files?: string[]): Promise<GitSyncResult> {
      return ipcRenderer.invoke("git:discard", cwd, files);
    },
    stashPush(cwd: string, message?: string): Promise<GitSyncResult> {
      return ipcRenderer.invoke("git:stash-push", cwd, message);
    },
    stashApply(cwd: string, index: number, mode?: "apply" | "pop"): Promise<GitSyncResult> {
      return ipcRenderer.invoke("git:stash-apply", cwd, index, mode);
    },
    stashList(cwd?: string): Promise<GitStashEntry[]> {
      return ipcRenderer.invoke("git:stash-list", cwd);
    },
    stashDrop(cwd: string, index: number): Promise<GitSyncResult> {
      return ipcRenderer.invoke("git:stash-drop", cwd, index);
    },
    /** 暂存指定文件（等于 VS Code 的 Stage Changes） */
    stage(cwd: string, paths: string[]): Promise<GitSyncResult> {
      return ipcRenderer.invoke("git:stage", cwd, paths);
    },
    /** 取消暂存（保留工作区改动） */
    unstage(cwd: string, paths: string[]): Promise<GitSyncResult> {
      return ipcRenderer.invoke("git:unstage", cwd, paths);
    },
    /** 仓库里 Git 登记的全部工作树（含 Agent / 其他工具创建的链接工作树） */
    worktrees(cwd: string | string[], currentPath?: string): Promise<WorktreeListResult> {
      return ipcRenderer.invoke("git:worktrees", cwd, currentPath);
    },
    createWorktree(repoPath: string, branch: string): Promise<{ ok: boolean; path?: string; error?: string }> {
      return ipcRenderer.invoke("git:worktree-create", repoPath, branch);
    },
    /** 删除一个链接工作树：不做 --force，不顺带删分支；目录已丢失时只清理 Git 登记 */
    removeWorktree(repoPath: string, worktreePath: string, pruneOnly?: boolean): Promise<WorktreeRemoveResult> {
      return ipcRenderer.invoke("git:worktree-remove", repoPath, worktreePath, pruneOnly);
    },
    branches(cwd?: string): Promise<GitBranches> {
      return ipcRenderer.invoke("git:branches", cwd);
    },
    checkout(
      cwd: string,
      name: string,
    ): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("git:checkout", cwd, name);
    },
    pr(cwd?: string): Promise<GitPullRequest | null> {
      return ipcRenderer.invoke("git:pr", cwd);
    },
  },
};
