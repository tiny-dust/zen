import { ipcMain } from "electron";

import { cleanupBranches } from "./git-cleanup";
import { resolveWorkdir } from "./git-exec";
import { registerMutation } from "./git-ipc-mutation";
import {
  abortMerge,
  discardChanges,
  fetchRemote,
  mergeBranch,
  pullRemote,
  stashApply,
  stashDrop,
  stashList,
  stashPush,
} from "./git-remote";

/** 远端同步组：fetch / pull / merge（含 abort）/ stash；纯逻辑在 git-remote.ts（可单测） */
export function registerGitRemoteIpc(): void {
  registerMutation("git:fetch", (_event, cwd: string) => fetchRemote(cwd));
  registerMutation("git:pull", (_event, cwd: string) => pullRemote(cwd));
  registerMutation("git:cleanup-branches", (_event, cwd: string, confirmed: boolean) => cleanupBranches(cwd, confirmed));
  registerMutation("git:merge", (_event, cwd: string, branch: string) => mergeBranch(cwd, branch));
  registerMutation("git:merge-abort", (_event, cwd: string) => abortMerge(cwd));
  registerMutation("git:discard", (_event, cwd: string, files?: string[]) => discardChanges(cwd, files));
  registerMutation("git:stash-push", (_event, cwd: string, message?: string) => stashPush(cwd, message));
  registerMutation("git:stash-apply", (_event, cwd: string, index: number, mode?: "apply" | "pop") =>
    stashApply(cwd, index, mode ?? "apply"),
  );
  registerMutation("git:stash-drop", (_event, cwd: string, index: number) => stashDrop(cwd, index));

  // 只读列表保留原有查询侧路径约定。
  ipcMain.handle("git:stash-list", (_event, cwd?: string) => stashList(resolveWorkdir(cwd)));
}
