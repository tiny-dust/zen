import { isAbsolute, parse, resolve } from "node:path";
import { ipcMain } from "electron";

import { describeGitError } from "./git-remote";
import { withWorkspaceMutation } from "./workspace-control";
import { canonical } from "./workspace-repository-state";

/** 写入不能使用查询侧的 cwd 兜底；Windows 单个根分隔符仍依赖当前盘符。 */
export function requireGitPath(value: unknown, label = "仓库路径"): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label}不能为空`);
  if (!isAbsolute(value) || (process.platform === "win32" && parse(value).root.length === 1)) {
    throw new Error(`${label}必须是绝对路径`);
  }
  if (value.includes("\0")) throw new Error(`${label}不合法`);
  return resolve(value);
}

/** 所有 Git 写入共用路径校验、授权和错误返回；锁与实际 Git 操作使用同一路径。 */
export const registerMutation: typeof ipcMain.handle = (channel, listener) => {
  ipcMain.handle(channel, async (event, cwd: unknown, ...args) => {
    try {
      const removing = channel === "git:worktree-remove";
      const label = removing ? "仓库路径与工作树路径" : undefined;
      const repo = requireGitPath(cwd, label);
      // 删除时原仓只用于确认 Git 登记，不会切换原仓分支。
      const target = removing ? requireGitPath(args[0], label) : repo;
      const root = await canonical(target);
      const changesCheckout = removing || ["git:checkout", "git:create-branch", "git:cleanup-branches", "git:stash-apply"].includes(channel);
      const changesHistory = ["git:commit", "git:commit-batched", "git:pull", "git:merge", "git:merge-abort"].includes(channel);
      const kind = changesCheckout ? "branch" : changesHistory ? "history" : "git";
      return await withWorkspaceMutation({ ownerId: "manual", workspaceRoot: root, paths: [root], kind }, () => {
        // 登记路径如果被换成指向另一棵树的符号链接，不能把删除请求转移过去。
        if (removing && target !== root) return { ok: false, error: "工作树路径已重定向，请核对 Git 登记" };
        return removing ? listener(event, repo, root, args[1] === true) : listener(event, root, ...args);
      });
    } catch (error) {
      const failure = { ok: false, error: describeGitError(error, "Git 写入失败") };
      if (channel === "git:commit-batched") return { ...failure, batches: [] };
      if (channel === "git:cleanup-branches") return { ...failure, deleted: [], skipped: [] };
      return failure;
    }
  });
};
