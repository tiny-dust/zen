import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import type { WorkspaceReconnectResult } from "@vela/shared";
import { waitForSessionBindingChange } from "./session-binding-lock";
import { hasWorktreeInWorkspace } from "./session-worktree";
import { getAutomaticWorkspaceStates } from "./workspace-auto-isolation";
import { getWorkspaceCoordinator } from "./workspace-control";
import { getWorkspace, replaceWorkspacePath, workspaceReconnectScope } from "./workspace-db";
import { hasAggregateWorkcopyInWorkspace } from "./workspace-workcopies";

async function directoryMissing(path: string) {
  try {
    return !(await stat(path)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return true;
    throw error; // Permission and transient I/O errors do not mean the directory moved.
  }
}

/** Only a native folder selection can replace a missing root. Never move files or rewrite session history. */
export async function reconnectWorkspace(
  id: string,
  expectedPath: string,
  choose: () => Promise<string | undefined>,
  isSessionBusy: (id: string) => boolean,
): Promise<WorkspaceReconnectResult> {
  if (typeof id !== "string" || !id || id === "common" || typeof expectedPath !== "string" || !isAbsolute(expectedPath)) {
    return { ok: false, code: "invalid" };
  }
  try {
    const current = getWorkspace(id);
    if (current?.kind !== "workspace" || current.path !== expectedPath || !await directoryMissing(expectedPath)) {
      return { ok: false, code: "changed" };
    }
    const selected = await choose();
    if (!selected) return { ok: false, code: "cancelled" };
    if (!isAbsolute(selected)) return { ok: false, code: "invalid" };
    const path = await realpath(selected);
    const scope = workspaceReconnectScope(id);
    const roots = await Promise.all(scope.paths.map(root => realpath(root).catch(() => root)));
    if (roots.some(root => relative(root, path) === "")) return { ok: false, code: "duplicate" };

    // A worktree or workcopy may be created while the picker is open.
    await Promise.all(scope.sessionIds.map(waitForSessionBindingChange));
    if (!(await stat(path)).isDirectory()) return { ok: false, code: "invalid" };
    await access(path, constants.R_OK | constants.X_OK);
    if (!await directoryMissing(expectedPath)) return { ok: false, code: "changed" };

    // Keep the final database and in-process checks synchronous with the conditional update.
    const latest = workspaceReconnectScope(id);
    if (latest.paths.some(root => !scope.paths.includes(root))) return { ok: false, code: "changed" };
    const coordinator = getWorkspaceCoordinator();
    if (latest.sessionIds.some(session => isSessionBusy(session) || coordinator.hasActiveOperations(session))
      || hasWorktreeInWorkspace(id) || hasAggregateWorkcopyInWorkspace(id)
      || getAutomaticWorkspaceStates(expectedPath).length) {
      return { ok: false, code: "in-use" };
    }
    if (!replaceWorkspacePath(id, expectedPath, path)) return { ok: false, code: "changed" };
    return { ok: true, path };
  } catch {
    return { ok: false, code: "invalid" };
  }
}
