import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { ipcMain } from "electron";

import { fallbackCommitMessage, generateAiMessage, planBatches } from "./git-commit-ai";
import type { CompletionModel } from "./git-commit-ai";
import { git } from "./git-exec";
import { registerMutation, requireGitPath } from "./git-ipc-mutation";
import { describeGitError as gitErrorText, isSafeRefName } from "./git-remote";
import { createWorktree, removeWorktree } from "./git-worktrees";

import type { GitCommitBatch, GitSyncResult } from "@vela/shared";

/** 渲染层传来的路径过滤：去空去重，`-` 开头的路径会被 git 当旗标解析，直接拒绝 */
function sanitizePaths(paths: string[] | undefined): { paths: string[]; rejected: string[] } {
  const valid: string[] = [];
  const rejected: string[] = [];
  for (const raw of paths ?? []) {
    const path = raw;
    if (!path.trim()) {
      continue;
    }
    if (path.startsWith("-")) {
      rejected.push(path);
    } else if (!valid.includes(path)) {
      valid.push(path);
    }
  }
  return { paths: valid, rejected };
}

/** 暂存文件（git add）：工作区改动进暂存区，冲突文件 add 后即标记为已解决 */
export async function stageFiles(workdir: string, paths: string[]): Promise<GitSyncResult> {
  const { paths: list, rejected } = sanitizePaths(paths);
  if (rejected.length) {
    return { ok: false, error: `路径不合法：${rejected.join("、")}` };
  }
  if (!list.length) {
    return { ok: false, error: "没有选择要暂存的文件" };
  }
  try {
    await git(workdir, ["--literal-pathspecs", "add", "--", ...list]);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: gitErrorText(error, "暂存失败") };
  }
}

/** 取消暂存（保留工作区改动）：HEAD 存在时 reset 回 HEAD；首个提交前（unborn HEAD）
 *  没有可比对象，改用 rm --cached 把条目移出暂存区并保留磁盘文件 */
export async function unstageFiles(workdir: string, paths: string[]): Promise<GitSyncResult> {
  const { paths: list, rejected } = sanitizePaths(paths);
  if (rejected.length) {
    return { ok: false, error: `路径不合法：${rejected.join("、")}` };
  }
  if (!list.length) {
    return { ok: false, error: "没有选择要取消暂存的文件" };
  }
  try {
    const hasHead = await git(workdir, ["rev-parse", "--verify", "--quiet", "HEAD"])
      .then(() => true)
      .catch(() => false);
    await git(
      workdir,
      hasHead
        ? ["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...list]
        : ["--literal-pathspecs", "rm", "--cached", "-r", "--quiet", "--ignore-unmatch", "--", ...list],
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, error: gitErrorText(error, "取消暂存失败") };
  }
}

export interface GitCommitOptions {
  push?: boolean;
  includeUnstaged?: boolean;
  autoMessage?: boolean;
  /** 只提交已暂存内容（VS Code 行为）：不再先 git add，暂存区为空时直接失败 */
  stagedOnly?: boolean;
  /** Session card commits must never include another chat's already-staged paths. */
  scopedPaths?: boolean;
  model?: CompletionModel;
}

export interface GitCommitResult {
  ok: boolean;
  error?: string;
  output?: string;
  message?: string;
  /** A local commit succeeded but the optional push failed. Retrying commit would duplicate the operation. */
  pushError?: string;
  /** 提交信息走了兜底生成时的 AI 失败原因 */
  aiNote?: string;
}

/** 提交：stagedOnly 只提交暂存区；否则可选先把 files（缺省全部）加入暂存区再提交 */
export async function commitChanges(
  workdir: string,
  message: string,
  files: string[],
  options: GitCommitOptions = {},
): Promise<GitCommitResult> {
  const push = options.push ?? false;
  const stagedOnly = options.stagedOnly ?? false;
  const includeUnstaged = !stagedOnly && (options.includeUnstaged ?? true);
  const { paths, rejected } = sanitizePaths(files);
  if (rejected.length) {
    return { ok: false, error: `路径不合法：${rejected.join("、")}` };
  }
  if (options.scopedPaths && !paths.length) return { ok: false, error: "当前会话没有可提交的文件" };
  let trimmed = (message ?? "").trim();
  /** AI 生成失败原因：提交继续走兜底，但要让用户知道为什么不是 AI 生成 */
  let aiNote = "";

  try {
    // 任意提交相关操作：空 message 一律现场生成（AI 优先，失败用变更摘要兜底）
    if (!trimmed && options.autoMessage !== false) {
      trimmed = (
        await generateAiMessage(workdir, options.model, options.scopedPaths ? paths : undefined).catch((error: unknown) => {
          aiNote = error instanceof Error && error.message ? error.message : "模型调用失败";
          return "";
        })
      ).trim();
    }
    if (!trimmed && options.autoMessage !== false) {
      trimmed = await fallbackCommitMessage(workdir, options.scopedPaths ? paths : undefined);
    }
    if (!trimmed) {
      return { ok: false, error: "提交信息不能为空" };
    }
    if (stagedOnly) {
      // 暂存区为空时明确失败：不偷偷 add 工作区改动（与 VS Code 提交语义一致）
      const staged = await git(workdir, ["diff", "--cached", "--name-only"]).catch(() => "");
      if (!staged.trim()) {
        return { ok: false, error: "暂存区为空：先暂存要提交的变更" };
      }
    } else if (includeUnstaged) {
      let stagePaths = paths;
      if (options.scopedPaths) {
        // A staged rename/deletion may already have removed its old path from the index.
        const present = await Promise.all(paths.map(async path => !!await lstat(resolve(workdir, path)).catch(() => null) ||
          await git(workdir, ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", path]).then(() => true, () => false)));
        stagePaths = paths.filter((_path, index) => present[index]);
      }
      if (!options.scopedPaths || stagePaths.length) await git(workdir, ["--literal-pathspecs", "add", "--", ...(stagePaths.length ? stagePaths : ["."])]);
    }
    const commitOut = await git(workdir, [...(options.scopedPaths ? ["--literal-pathspecs"] : []), "commit", "-m", trimmed, ...(options.scopedPaths ? ["--only", "--", ...paths] : [])]);
    if (push) {
      let pushOut: string;
      try {
        pushOut = await pushWithUpstream(workdir);
      } catch (error) {
        return { ok: true, message: trimmed, output: commitOut.trim(), pushError: gitErrorText(error, "推送失败"), ...(aiNote ? { aiNote } : {}) };
      }
      return {
        ok: true,
        message: trimmed,
        output: `${commitOut.trim()}\n${pushOut.trim()}`.trim(),
        ...(aiNote ? { aiNote } : {}),
      };
    }
    return { ok: true, message: trimmed, output: commitOut.trim(), ...(aiNote ? { aiNote } : {}) };
  } catch (error) {
    return { ok: false, error: gitErrorText(error, "提交失败") };
  }
}

/** 推送当前分支；优先使用该分支的远端配置，不把任意第一个 remote 当作目标。 */
export async function pushWithUpstream(workdir: string): Promise<string> {
  const branch = (await git(workdir, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
  const remotes = (await git(workdir, ["remote"])).split("\n").map(name => name.trim()).filter(Boolean);
  const configured = async (key: string) => (await git(workdir, ["config", "--get", key]).catch(() => "")).trim();
  const remote = await configured(`branch.${branch}.pushRemote`) || await configured("remote.pushDefault") ||
    await configured(`branch.${branch}.remote`) || (remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : "");
  if (!remote || !remotes.includes(remote)) throw new Error("未找到明确的推送远端，请先为当前分支设置远端");
  const merge = await configured(`branch.${branch}.merge`);
  const destination = merge.startsWith("refs/heads/") ? merge : `refs/heads/${branch}`;
  return git(workdir, ["push", "-u", remote, `HEAD:${destination}`]);
}

/** 只切换确实存在的分支，避免 `git checkout <name>` 把同名文件恢复。 */
export async function switchBranch(workdir: string, name: string): Promise<void> {
  const branch = name.trim();
  if (!branch || branch.startsWith("-")) throw new Error("分支名称无效");
  await git(workdir, ["check-ref-format", "--branch", branch]);
  const local = await git(workdir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
  if (local) {
    await git(workdir, ["switch", "--no-guess", branch]);
    return;
  }
  const remote = await git(workdir, ["show-ref", "--verify", "--quiet", `refs/remotes/${branch}`]).then(() => true, () => false);
  const slash = branch.indexOf("/");
  if (!remote || slash < 1 || !branch.slice(slash + 1)) throw new Error("目标分支不存在，请刷新后重试");
  await git(workdir, ["switch", "--track", "-c", branch.slice(slash + 1), branch]);
}

export function registerGitWriteIpc(): void {
  registerMutation("git:stage", (_event, cwd: string, paths: string[]) => stageFiles(cwd, paths));
  registerMutation("git:unstage", (_event, cwd: string, paths: string[]) => unstageFiles(cwd, paths));
  registerMutation(
    "git:commit",
    (_event, cwd: string, message: string, files: string[], options?: GitCommitOptions) =>
      commitChanges(cwd, message, files, options),
  );

  registerMutation("git:push", async (_event, workdir: string) => {
    try {
      const output = await pushWithUpstream(workdir);
      return { ok: true, output: output.trim() };
    } catch (error) {
      return { ok: false, error: gitErrorText(error, "推送失败") };
    }
  });

  registerMutation("git:checkout", async (_event, workdir: string, name: string) => {
    if (!name?.trim()) return { ok: false, error: "分支名不能为空" };
    try {
      await switchBranch(workdir, name);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: gitErrorText(error, "切换分支失败") };
    }
  });

  /** 分批提交：按文件变更内容分组，每批独立 add + pathspec 限定 commit，最后统一 push */
  registerMutation(
    "git:commit-batched",
    async (
      _event,
      workdir: string,
      files: string[],
      options?: { push?: boolean; model?: CompletionModel },
    ): Promise<{
      ok: boolean;
      batches: GitCommitBatch[];
      error?: string;
      /** AI 规划失败原因：非空表示批次是目录兜底分组而非按内容分组 */
      planNote?: string;
    }> => {
      const candidates = [...new Set(files.map((file) => file.trim()).filter(Boolean))];
      if (!candidates.length) {
        return { ok: false, batches: [], error: "没有可提交的文件" };
      }
      const candidateSet = new Set(candidates);
      const committed: GitCommitBatch[] = [];
      try {
        const { batches, note } = await planBatches(workdir, candidates, candidateSet, options?.model);
        for (const batch of batches) {
          // add 保证未跟踪文件入库；pathspec 限定 commit 只提交本批路径，不泄漏其它已暂存内容
          await git(workdir, ["--literal-pathspecs", "add", "--", ...batch.files]);
          await git(workdir, ["--literal-pathspecs", "commit", "-m", batch.message, "--", ...batch.files]);
          const hash = (await git(workdir, ["rev-parse", "--short", "HEAD"])).trim();
          committed.push({ message: batch.message, files: batch.files, hash });
        }
        if (!committed.length) {
          return { ok: false, batches: [], error: "没有生成有效的提交批次" };
        }
        if (options?.push) {
          await pushWithUpstream(workdir);
        }
        return { ok: true, batches: committed, ...(note ? { planNote: note } : {}) };
      } catch (error) {
        const err = error as { stderr?: string; message?: string };
        return {
          ok: false,
          batches: committed,
          error: err.stderr?.trim() || err.message || "分批提交失败",
        };
      }
    },
  );

  ipcMain.handle(
    "git:ai-message",
    async (_event, cwd: string, model?: CompletionModel, draft?: string): Promise<string> => {
      const workdir = requireGitPath(cwd);
      return generateAiMessage(workdir, model, undefined, draft);
    },
  );

  registerMutation(
    "git:create-branch",
    async (_event, workdir: string, name: string, base?: string): Promise<GitSyncResult> => {
      const branch = name.trim();
      if (!isSafeRefName(branch)) return { ok: false, error: "分支名不合法" };
      const from = base?.trim();
      if (from && !isSafeRefName(from)) return { ok: false, error: "基分支名不合法" };
      try {
        await git(workdir, ["check-ref-format", "--branch", branch]);
        if (from) {
          await git(workdir, ["check-ref-format", "--branch", from]);
          const local = await git(workdir, ["show-ref", "--verify", "--quiet", `refs/heads/${from}`]).then(() => true, () => false);
          const remote = await git(workdir, ["show-ref", "--verify", "--quiet", `refs/remotes/${from}`]).then(() => true, () => false);
          if (!local && !remote) throw new Error("基分支不存在，请刷新后重试");
        }
        await git(workdir, from ? ["switch", "-c", branch, from] : ["switch", "-c", branch]);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: gitErrorText(error, "创建分支失败") };
      }
    },
  );

  registerMutation("git:worktree-create", (_event, repoPath: string, branch: string) => createWorktree(repoPath, branch));
  registerMutation("git:worktree-remove", (_event, repoPath: string, target: string, pruneOnly?: boolean) => removeWorktree(repoPath, target, pruneOnly));
}
