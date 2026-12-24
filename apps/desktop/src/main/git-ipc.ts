import { ipcMain } from "electron";

import type { GitRepository } from "@vela/shared";

import { discoverGitRepositories } from "./git-discovery";
import { registerGitQueryIpc } from "./git-ipc-query";
import { registerGitRemoteIpc } from "./git-ipc-remote";
import { registerGitWriteIpc } from "./git-ipc-write";

/** 同一渲染进程只有一个 Git 面板。只合并尚在进行的扫描，不缓存磁盘结果。
 * 工作区写入检查直接调用 discoverGitRepositories，不参与此处的取消。
 */
export function createPanelDiscovery() {
  const pending = new Map<number, { root: string; controller: AbortController; promise: Promise<GitRepository[]> }>();
  return (sender: number, root: string) => {
    const previous = pending.get(sender);
    if (previous?.root === root) return previous.promise;
    previous?.controller.abort();
    const controller = new AbortController();
    const promise = discoverGitRepositories(root, controller.signal)
      .catch((error) => {
        // 过期结果由 git store 的 scopeKey 和 generation 丢弃，避免在 IPC 报错。
        if (controller.signal.aborted) return [];
        throw error;
      })
      .finally(() => {
        if (pending.get(sender)?.controller === controller) pending.delete(sender);
      });
    pending.set(sender, { root, controller, promise });
    return promise;
  };
}

export function registerGitIpc(): void {
  const discover = createPanelDiscovery();
  ipcMain.handle("git:discover", (_event, root: unknown): Promise<GitRepository[]> => {
    if (typeof root !== "string" || !root.trim()) {
      throw new Error("扫描目录不能为空");
    }
    return discover(_event.sender.id, root);
  });
  registerGitQueryIpc();
  registerGitWriteIpc();
  registerGitRemoteIpc();
}
