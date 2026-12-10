import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceCoordinator } from "./workspace-control";
import type { MutationRequest } from "./workspace-control";
import { readSessionRepositoryChanges, runSessionRepositoryAction } from "./session-repository-actions";
import { resolveSessionWorktreeRoot } from "./session-worktree";

// Multiple real repositories/worktrees also run in the full desktop suite's worker pool.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const exec = promisify(execFile);
let root: string;
let source: string;
let db: Database.Database;
let coordinator: WorkspaceCoordinator;
vi.mock("electron", () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock("./workspace-control", async importOriginal => ({
  ...await importOriginal<typeof import("./workspace-control")>(), getWorkspaceCoordinator: () => coordinator,
  withWorkspaceMutation: async <T>(request: MutationRequest, action: () => Promise<T>): Promise<T> => {
    const token = await coordinator.begin(request); let success = false;
    try { const result = await action(); success = true; return result; }
    finally { await coordinator.finish(token, success); }
  },
}));
vi.mock("./model-db-connection", () => ({ getDb: () => db }));
vi.mock("./workspace-db", () => ({
  getSession: () => ({ session: { workspaceId: "workspace", runtimeCli: null } }),
  getWorkspace: () => ({ path: source }), hasSession: () => true,
}));
vi.mock("./zen-dir", () => ({ zenWorktreesRoot: () => join(root, "worktrees") }));
const readOverview = async (_workspace: string, session: string) => ({
  ...await coordinator.overview("workspace", await resolveSessionWorktreeRoot(session, source) ?? source, session), sessions: [],
});
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "zen-chat-handoff-"))); source = join(root, "source");
  coordinator = new WorkspaceCoordinator(); db = new Database(":memory:");
  db.exec("CREATE TABLE session_worktrees(session_id TEXT PRIMARY KEY);CREATE TABLE chat_sessions(id TEXT PRIMARY KEY,workspace_id TEXT);INSERT INTO chat_sessions VALUES('A','workspace')");
  for (const name of ["console", "auth"]) {
    const repo = join(source, name); await mkdir(repo, { recursive: true });
    const git = async (...args: string[]) => exec("git", args, { cwd: repo });
    await git("init", "-q", "-b", "main"); await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "source.txt"), "base\n"); await git("add", "."); await git("commit", "-qm", "initial");
    const token = await coordinator.begin({ ownerId: "A", workspaceRoot: source, paths: [join(repo, "source.txt"), join(repo, "new.txt")] });
    await writeFile(join(repo, "source.txt"), `${name} changed\n`); await writeFile(join(repo, "new.txt"), `${name} new\n`);
    await coordinator.finish(token, true);
    await writeFile(join(repo, "unrelated.txt"), "not this chat\n");
  }
});
afterEach(async () => { db.close(); await rm(root, { recursive: true, force: true }); });

it("the real handoff action binds both repositories, carries exact chat edits and retains provenance", async () => {
  const rows = await readSessionRepositoryChanges(readOverview, "workspace", "A");
  const row = rows[0]!;
  const result = await runSessionRepositoryAction(readOverview, {
    workspaceId: "workspace", sessionId: "A", repositoryPath: row.repositoryPath, executionPath: row.executionPath,
    expectedBranch: row.branch, expectedHead: row.head, action: "handoff",
  }, () => false);
  expect(result).toEqual({ ok: true });
  const execution = await resolveSessionWorktreeRoot("A", source);
  expect(execution).toBeTruthy(); expect(execution).not.toBe(source);
  for (const name of ["console", "auth"]) {
    expect(await readFile(join(execution!, name, "source.txt"), "utf8")).toBe(`${name} changed\n`);
    expect(await readFile(join(execution!, name, "new.txt"), "utf8")).toBe(`${name} new\n`);
    await expect(readFile(join(execution!, name, "unrelated.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(source, name, "source.txt"), "utf8")).toBe(`${name} changed\n`);
    expect(await readFile(join(source, name, "unrelated.txt"), "utf8")).toBe("not this chat\n");
  }
  const transferred = await readSessionRepositoryChanges(readOverview, "workspace", "A");
  expect(transferred).toHaveLength(2);
  expect(transferred.every(item => item.executionPath.startsWith(execution!))).toBe(true);
  expect(transferred.every(item => item.files.includes("source.txt") && item.files.includes("new.txt"))).toBe(true);
});
