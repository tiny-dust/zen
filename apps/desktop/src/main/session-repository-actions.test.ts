import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionRepositoryAction, WorkspaceOverview } from "@vela/shared";
import { WorkspaceCoordinator } from "./workspace-control";
import type { MutationRequest } from "./workspace-control";
import { readSessionRepositoryChanges, runSessionRepositoryAction } from "./session-repository-actions";
import { repositoryId } from "./workspace-repository-state";
import { waitForSessionBindingChange } from "./session-binding-lock";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const exec = promisify(execFile);
let root: string;
let repo: string;
let coordinator: WorkspaceCoordinator;
const ai = vi.hoisted(() => ({ generate: vi.fn(async () => "fix: 修复当前会话"), runtimeCli: null as string | null }));
vi.mock("electron", () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock("./git-commit-ai", async importOriginal => ({ ...await importOriginal<typeof import("./git-commit-ai")>(), generateAiMessage: ai.generate }));
vi.mock("./workspace-control", async importOriginal => ({
  ...await importOriginal<typeof import("./workspace-control")>(),
  getWorkspaceCoordinator: () => coordinator,
  withWorkspaceMutation: async <T>(request: MutationRequest, action: () => Promise<T>) => {
    const token = await coordinator.begin(request);
    let success = false;
    try { const result = await action(); success = true; return result; }
    finally { await coordinator.finish(token, success); }
  },
}));
vi.mock("./session-worktree", () => ({ resolveSessionWorktreeRoot: async () => null }));
vi.mock("./workspace-db", () => ({ getSession: () => ({ session: { runtimeCli: ai.runtimeCli } }) }));
vi.mock("./workspace-workcopies", () => ({ createAggregateWorkcopy: vi.fn() }));
const git = async (...args: string[]) => (await exec("git", args, { cwd: repo })).stdout.trim();
const readOverview = async (_workspace: string, session: string): Promise<WorkspaceOverview> => ({ ...await coordinator.overview("workspace", root, session), sessions: [] });

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "zen-session-repo-")));
  repo = join(root, "console"); await mkdir(repo); coordinator = new WorkspaceCoordinator();
  await git("init", "-q", "-b", "main");
  await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
  await writeFile(join(repo, "own.txt"), "before\n"); await writeFile(join(repo, "other.txt"), "other\n");
  await git("add", "."); await git("commit", "-qm", "initial");
  const token = await coordinator.begin({ ownerId: "A", workspaceRoot: root, paths: [join(repo, "own.txt")] });
  await writeFile(join(repo, "own.txt"), "after\nextra\n"); await coordinator.finish(token, true);
  ai.generate.mockImplementation(async () => "fix: 修复当前会话");
  ai.runtimeCli = null;
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); vi.clearAllMocks(); });
const request = async (action: SessionRepositoryAction["action"]): Promise<SessionRepositoryAction> => {
  const row = (await readSessionRepositoryChanges(readOverview, "workspace", "A"))[0]!;
  return { workspaceId: "workspace", sessionId: "A", repositoryPath: row.repositoryPath, executionPath: row.executionPath, expectedBranch: row.branch, expectedHead: row.head, action };
};

it("only lists this chat's repositories and counts only its files", async () => {
  await writeFile(join(repo, "other.txt"), "unrelated\nextra\nmore\n");
  const rows = await readSessionRepositoryChanges(readOverview, "workspace", "A");
  expect(rows).toMatchObject([{ repositoryId: repositoryId(repo), files: ["own.txt"], additions: 2, deletions: 1 }]);
  expect(await readSessionRepositoryChanges(readOverview, "workspace", "B")).toEqual([]);
});

it("commits only chat paths with an automatic message, leaving unrelated staged content staged", async () => {
  await writeFile(join(repo, "other.txt"), "staged for someone else\n"); await git("add", "other.txt");
  const result = await runSessionRepositoryAction(readOverview, await request("commit"), () => false);
  expect(result).toMatchObject({ ok: true, message: "fix: 修复当前会话" });
  expect(await git("show", "--pretty=", "--name-only", "HEAD")).toBe("own.txt");
  expect(await git("diff", "--cached", "--name-only")).toBe("other.txt");
  expect(ai.generate).toHaveBeenCalledWith(repo, undefined, ["own.txt"]);
  expect(await readFile(join(repo, "other.txt"), "utf8")).toBe("staged for someone else\n");
});

it("rejects a stale branch/head, a running chat, and a forged repository", async () => {
  const input = await request("commit");
  expect(await runSessionRepositoryAction(readOverview, { ...input, expectedHead: "outdated" }, () => false)).toMatchObject({ ok: false, error: expect.stringContaining("已变化") });
  expect(await runSessionRepositoryAction(readOverview, input, () => true)).toMatchObject({ ok: false, error: expect.stringContaining("正在执行") });
  expect(await runSessionRepositoryAction(readOverview, { ...input, executionPath: root }, () => false)).toMatchObject({ ok: false, error: expect.stringContaining("不属于") });
  expect(await git("log", "--oneline")).toContain("initial");
});

it("never force-checks out dirty changes or bypasses another writer's ownership", async () => {
  const input = await request("checkout");
  expect(await runSessionRepositoryAction(readOverview, { ...input, branch: "other" }, () => false)).toMatchObject({ ok: false, error: expect.stringContaining("未处理改动") });
  await coordinator.release("A");
  const token = await coordinator.begin({ ownerId: "B", workspaceRoot: repo, paths: [repo] });
  expect(await runSessionRepositoryAction(readOverview, await request("commit"), () => false)).toMatchObject({ ok: false, error: expect.stringContaining("写入") });
  await coordinator.finish(token, true);
});

it("counts new text files without mixing them with unrelated untracked files", async () => {
  const token = await coordinator.begin({ ownerId: "A", workspaceRoot: repo, paths: [join(repo, "中文文件.txt")] });
  await writeFile(join(repo, "中文文件.txt"), "中文\n第二行"); await coordinator.finish(token, true);
  await writeFile(join(repo, "unrelated.txt"), "x\ny\nz\n");
  const rows = await readSessionRepositoryChanges(readOverview, "workspace", "A");
  expect(rows[0]).toMatchObject({ files: ["own.txt", "中文文件.txt"], additions: 4, deletions: 1 });
});

it("treats wildcard pathspec-looking filenames literally on every platform", async () => {
  const name = "[own].txt";
  const token = await coordinator.begin({ ownerId: "A", workspaceRoot: repo, paths: [join(repo, name)] });
  await writeFile(join(repo, name), "literal file\n"); await coordinator.finish(token, true);
  await writeFile(join(repo, "other.txt"), "unrelated staged\n"); await git("add", "other.txt");
  const result = await runSessionRepositoryAction(readOverview, await request("commit"), () => false);
  expect(result.ok).toBe(true);
  expect(await git("diff", "--cached", "--name-only")).toBe("other.txt");
  expect((await git("show", "--pretty=", "--name-only", "HEAD")).split("\n")).toEqual([name, "own.txt"]);
});

it("commits both ends of a rename instead of leaving its deletion staged", async () => {
  await runSessionRepositoryAction(readOverview, await request("commit"), () => false);
  const token = await coordinator.begin({ ownerId: "A", workspaceRoot: repo, kind: "command" });
  await git("mv", "own.txt", "renamed.txt"); await coordinator.finish(token, true);
  const rows = await readSessionRepositoryChanges(readOverview, "workspace", "A");
  expect(rows[0]?.files).toEqual(expect.arrayContaining(["own.txt", "renamed.txt"]));
  const result = await runSessionRepositoryAction(readOverview, await request("commit"), () => false);
  expect(result.ok).toBe(true);
  expect(await git("status", "--porcelain")).toBe("");
  expect(await git("ls-tree", "--name-only", "HEAD")).not.toContain("own.txt");
});

it("holds the chat root binding while AI generates the commit message", async () => {
  let entered!: () => void; const generating = new Promise<void>(resolve => { entered = resolve; });
  let resume!: () => void; const held = new Promise<void>(resolve => { resume = resolve; });
  ai.generate.mockImplementationOnce(async () => { entered(); await held; return "fix: protected"; });
  const operation = runSessionRepositoryAction(readOverview, await request("commit"), () => false);
  await generating;
  let prepared = false;
  const nextRun = waitForSessionBindingChange("A").then(() => { prepared = true; });
  await Promise.resolve(); expect(prepared).toBe(false);
  resume(); expect((await operation).ok).toBe(true); await nextRun; expect(prepared).toBe(true);
});

it("a missing branch never falls back to overwriting a same-named tracked file", async () => {
  await runSessionRepositoryAction(readOverview, await request("commit"), () => false);
  await writeFile(join(repo, "ghost"), "content\n"); await git("add", "ghost"); await git("commit", "-qm", "ghost file");
  const result = await runSessionRepositoryAction(readOverview, { ...await request("checkout"), branch: "ghost" }, () => false);
  expect(result).toMatchObject({ ok: false, error: expect.stringContaining("不存在") });
  expect(await readFile(join(repo, "ghost"), "utf8")).toBe("content\n");
});

it("pushes the selected chat repository to a local bare remote without touching any other repository", async () => {
  const remote = join(root, "remote.git");
  await exec("git", ["init", "--bare", "-q", remote], { cwd: root });
  await git("remote", "add", "origin", remote);
  expect((await runSessionRepositoryAction(readOverview, await request("commit"), () => false)).ok).toBe(true);
  const result = await runSessionRepositoryAction(readOverview, await request("push"), () => false);
  expect(result.ok).toBe(true);
  const pushed = (await exec("git", ["--git-dir", remote, "rev-parse", "refs/heads/main"])).stdout.trim();
  expect(pushed).toBe(await git("rev-parse", "HEAD"));
});

it("refuses CLI handoff because a resumed external process can retain source absolute paths", async () => {
  ai.runtimeCli = "codex";
  expect(await runSessionRepositoryAction(readOverview, await request("handoff"), () => false)).toMatchObject({ ok: false, error: expect.stringContaining("外部 CLI") });
});
