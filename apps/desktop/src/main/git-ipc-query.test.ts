import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { git } from "./git-exec";
import { generateAiMessage } from "./git-commit-ai";
import { registerGitQueryIpc } from "./git-ipc-query";
import type { GitBranches, GitCommitDetail, GitLogEntry, GitStatus } from "@vela/shared";

const { handlers, model } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  model: vi.fn(async (_prompt: string) => "feat(ui): 支持中文路径"),
}));
vi.mock("electron", () => ({ ipcMain: { handle: handlers.set.bind(handlers) } }));
vi.mock("./git-worktrees", () => ({ listRepoWorktrees: vi.fn() }));
vi.mock("./model-api", () => ({ completeOnce: model }));
registerGitQueryIpc();

let repo: string;
const file = "中文 [v1].txt";
function invoke<T>(channel: string, ...args: unknown[]) {
  return handlers.get(channel)!(null, repo, ...args) as Promise<T>;
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "vela-git-query-"));
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await writeFile(join(repo, file), "staged line\n");
  await git(repo, ["add", "--", file]);
});
afterEach(async () => { await rm(repo, { recursive: true, force: true }); });

describe("Git 工作台查询", () => {
  it("批量统计未跟踪文件，保留输出顺序、行尾语义与暂存行数", async () => {
    const inputs = [
      "", "\n", "a\r\nb", "\n\n", "中".repeat(22_000) + "\n尾",
      "a".repeat(65_535) + "\n", "b".repeat(65_536) + "\n\n", "\n".repeat(1_999) + "尾",
      "一行\n".repeat(40_000), "c".repeat(150_000),
    ];
    await Promise.all(inputs.map((value, i) => writeFile(join(repo, i + ".txt"), value)));
    const status = await invoke<GitStatus>("git:status");
    expect(status.files.filter(row => row.untracked).map(row => [row.path, row.add])).toEqual([
      ["0.txt", 0], ["1.txt", 1], ["2.txt", 2], ["3.txt", 2], ["4.txt", 2],
      ["5.txt", 1], ["6.txt", 2], ["7.txt", 2000], ["8.txt", 2000], ["9.txt", 1],
    ]);
    expect(status.files.find(row => row.path === file)).toMatchObject({ add: 1, untracked: false });
  });

  it.skipIf(process.platform === "win32")("按链接自身统计未跟踪的符号链接，不跟随目标", async () => {
    await symlink("missing-target", join(repo, "link"));
    const status = await invoke<GitStatus>("git:status");
    expect(status.files.find(row => row.path === "link")).toMatchObject({ add: 1, untracked: true });
  });

  it("首次提交前也可识别暂存区，AI 不读取同一文件的未暂存行", async () => {
    await writeFile(join(repo, file), "unstaged-only\n");
    const status = await invoke<GitStatus>("git:status");
    expect(status).toMatchObject({ branch: "main", files: [{ path: file, x: "A", y: "M" }] });
    await generateAiMessage(repo, undefined, undefined, "支持中文路径");
    const prompt = model.mock.calls[0]![0];
    expect(prompt).toContain("staged line");
    expect(prompt).not.toContain("unstaged-only");
  });

  it("按分支及偏移取图谱，保留父提交和引用，详情与单文件 patch 使用同一路径", async () => {
    await git(repo, ["commit", "--no-gpg-sign", "-qm", "first"]);
    await git(repo, ["commit", "--no-gpg-sign", "--allow-empty", "-qm", "second"]);
    const rows = await invoke<GitLogEntry[]>("git:log", "main");
    expect(rows.map(row => row.subject)).toEqual(["second", "first"]);
    expect(rows[0]!.refs).toContain("HEAD -> main");
    expect(rows[0]!.parents).toEqual([rows[1]!.hash]);
    expect(await invoke("git:log", "main", 1)).toEqual(rows.slice(1));
    expect(await invoke("git:log", "main", -1)).toEqual([]);
    const hash = rows[1]!.hash;
    const detail = await invoke<GitCommitDetail>("git:commit-detail", hash);
    expect(detail.files).toEqual([{ path: file, add: 1, del: 0, status: "A" }]);
    expect(await invoke("git:commit-diff", hash, file)).toContain("+staged line");
  });

  it("合并提交只展示相对于第一父提交引入的文件，差异与详情一致", async () => {
    await git(repo, ["commit", "--no-gpg-sign", "-qm", "base"]);
    await git(repo, ["switch", "-qc", "feature"]);
    await writeFile(join(repo, "feature.txt"), "feature change\n");
    await git(repo, ["add", "--", "feature.txt"]);
    await git(repo, ["commit", "--no-gpg-sign", "-qm", "feature change"]);
    await git(repo, ["switch", "-q", "main"]);
    await writeFile(join(repo, file), "another change\n");
    await git(repo, ["commit", "--no-gpg-sign", "-qam", "main change"]);
    await git(repo, ["merge", "--no-gpg-sign", "-qm", "merge", "feature"]);
    const [merge] = await invoke<GitLogEntry[]>("git:log", "HEAD");
    expect(merge!.parents).toHaveLength(2);
    const detail = await invoke<GitCommitDetail>("git:commit-detail", merge!.hash);
    expect(detail.files).toEqual([{ path: "feature.txt", add: 1, del: 0, status: "A" }]);
    expect(await invoke("git:commit-diff", merge!.hash, "feature.txt")).toContain("+feature change");
  });
});

it("图谱分开读取同名本地和远端分支，忽略远端 HEAD 并保持检出分支", async () => {
  await git(repo, ["commit", "--no-gpg-sign", "-qm", "base"]);
  await git(repo, ["branch", "origin/topic"]);
  await git(repo, ["commit", "--no-gpg-sign", "--allow-empty", "-qm", "next"]);
  await git(repo, ["update-ref", "refs/remotes/origin/topic", "HEAD"]);
  await git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/topic"]);
  const refs = await invoke<GitBranches>("git:branches");
  expect(refs.local.map(item => item.name)).toEqual(["main", "origin/topic"]);
  expect(refs.remote.map(item => item.name)).toEqual(["origin/topic"]);
  const local = await invoke<GitLogEntry[]>("git:log", "refs/heads/origin/topic");
  const remote = await invoke<GitLogEntry[]>("git:log", "refs/remotes/origin/topic");
  expect(local.map(item => item.subject)).toEqual(["base"]);
  expect(remote.map(item => item.subject)).toEqual(["next", "base"]);
  expect(await invoke("git:log", "refs/remotes/origin/topic", 1)).toEqual(local);
  expect((await git(repo, ["branch", "--show-current"])).trim()).toBe("main");
});
