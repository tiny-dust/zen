import { withWorkspaceMutation } from "./workspace-control";
import { ipcMain } from "electron";

import { cleanupBranches } from "./git-cleanup";
import { resolveWorkdir } from "./git-exec";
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
const registerMutation: typeof ipcMain.handle = (channel, listener) => {
  if (channel === "git:stash-list") {
    ipcMain.handle(channel, listener);
    return;
  }
  ipcMain.handle(channel, (event, ...args) => {
    const root = typeof args[0] === "string" && args[0] ? args[0] : process.cwd();
    const changesCheckout = ["git:cleanup-branches", "git:stash-apply"].includes(channel);
    const paths = [root];
    const changesHistory = ["git:pull", "git:merge", "git:merge-abort"].includes(channel);
    const kind = changesCheckout ? "branch" : changesHistory ? "history" : "git";
    return withWorkspaceMutation({ ownerId: "manual", workspaceRoot: root, paths, kind },
      async () => listener(event, ...args));
  });
};

export function registerGitRemoteIpc(): void {
  registerMutation("git:fetch", async (_event, cwd?: string): Promise<ReturnType<typeof fetchRemote>> =>
    fetchRemote(resolveWorkdir(cwd)),
  );

  registerMutation("git:pull", async (_event, cwd?: string): Promise<ReturnType<typeof pullRemote>> =>
    pullRemote(resolveWorkdir(cwd)),
  );

  registerMutation(
    "git:cleanup-branches",
    async (_event, cwd: string | undefined, confirmed: boolean): Promise<ReturnType<typeof cleanupBranches>> =>
      cleanupBranches(resolveWorkdir(cwd), confirmed),
  );

  registerMutation(
    "git:merge",
    async (
      _event,
      cwd: string | undefined,
      branch: string,
    ): Promise<ReturnType<typeof mergeBranch>> => mergeBranch(resolveWorkdir(cwd), branch),
  );

  registerMutation(
    "git:merge-abort",
    async (_event, cwd?: string): Promise<ReturnType<typeof abortMerge>> =>
      abortMerge(resolveWorkdir(cwd)),
  );

  registerMutation(
    "git:discard",
    async (
      _event,
      cwd: string | undefined,
      files?: string[],
    ): Promise<ReturnType<typeof discardChanges>> =>
      discardChanges(resolveWorkdir(cwd), files),
  );

  registerMutation(
    "git:stash-push",
    async (
      _event,
      cwd: string | undefined,
      message?: string,
    ): Promise<ReturnType<typeof stashPush>> => stashPush(resolveWorkdir(cwd), message),
  );

  registerMutation(
    "git:stash-apply",
    async (
      _event,
      cwd: string | undefined,
      index: number,
      mode?: "apply" | "pop",
    ): Promise<ReturnType<typeof stashApply>> => stashApply(resolveWorkdir(cwd), index, mode ?? "apply"),
  );

  registerMutation(
    "git:stash-list",
    async (_event, cwd?: string): Promise<ReturnType<typeof stashList>> =>
      stashList(resolveWorkdir(cwd)),
  );

  registerMutation(
    "git:stash-drop",
    async (
      _event,
      cwd: string | undefined,
      index: number,
    ): Promise<ReturnType<typeof stashDrop>> => stashDrop(resolveWorkdir(cwd), index),
  );
}
