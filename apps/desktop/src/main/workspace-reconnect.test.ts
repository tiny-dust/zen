import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getWorkspace } from "./workspace-db";
import { reconnectWorkspace } from "./workspace-reconnect";

let db: Database.Database;
let root: string;
let old: string;
let next: string;
const active = vi.fn(() => false);
const isolations = vi.fn((): unknown[] => []);
vi.mock("./model-db-connection", () => ({ getDb: () => db }));
vi.mock("./workspace-control", () => ({ getWorkspaceCoordinator: () => ({ hasActiveOperations: active }) }));
vi.mock("./workspace-auto-isolation", () => ({ getAutomaticWorkspaceStates: () => isolations() }));
vi.mock("./zen-dir", () => ({ zenWorktreesRoot: () => join(root, "copies") }));

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "vela-reconnect-")));
  old = join(root, "old");
  next = join(root, "picked");
  await mkdir(next);
  db = new Database(":memory:");
  db.exec(`
    CREATE TABLE workspaces(id TEXT PRIMARY KEY, name TEXT, path TEXT, kind TEXT, pinned INTEGER, archived INTEGER, created_at INTEGER);
    CREATE TABLE chat_sessions(id TEXT PRIMARY KEY, workspace_id TEXT, side_chat_of TEXT);
    CREATE TABLE session_worktrees(session_id TEXT PRIMARY KEY);
    CREATE TABLE session_workspace_copies(session_id TEXT PRIMARY KEY);
    INSERT INTO chat_sessions VALUES('a','w',NULL), ('side','w','a');
  `);
  db.prepare("INSERT INTO workspaces VALUES('w', 'My docs', ?, 'workspace', 1, 0, 1)").run(old);
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
  vi.clearAllMocks();
});

function reconnect(choose: () => Promise<string | undefined> = async () => next) {
  return reconnectWorkspace("w", old, choose, () => false);
}

it("only replaces the obsolete directory, retaining the display name, pin and all chat bindings", async () => {
  const original = getWorkspace("w");
  await expect(reconnect()).resolves.toEqual({ ok: true, path: next });
  expect(getWorkspace("w")).toEqual({ ...original, path: next });
  expect(db.prepare("SELECT COUNT(*) FROM chat_sessions WHERE workspace_id='w'").pluck().get()).toBe(2);
});

it("does not open a picker for stale requests or an existing folder", async () => {
  const choose = vi.fn(async () => next);
  await expect(reconnectWorkspace("w", next, choose, () => false)).resolves.toEqual({ ok: false, code: "changed" });
  await expect(reconnectWorkspace("common", old, choose, () => false)).resolves.toEqual({ ok: false, code: "invalid" });
  await mkdir(old);
  await expect(reconnect(choose)).resolves.toEqual({ ok: false, code: "changed" });
  expect(choose).not.toHaveBeenCalled();
});

it("does not write when cancelled or given a missing folder or file", async () => {
  const before = db.prepare("SELECT total_changes()").pluck().get();
  await expect(reconnect(async () => undefined)).resolves.toEqual({ ok: false, code: "cancelled" });
  await expect(reconnect(async () => old)).resolves.toEqual({ ok: false, code: "invalid" });
  const file = join(root, "readme.txt");
  await writeFile(file, "fixture");
  await expect(reconnect(async () => file)).resolves.toEqual({ ok: false, code: "invalid" });
  expect(getWorkspace("w")?.path).toBe(old);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(before);
});

it("rejects a canonical directory already owned through an alias, even if archived", async () => {
  const alias = join(root, "alias");
  await symlink(next, alias, process.platform === "win32" ? "junction" : "dir");
  db.prepare("INSERT INTO workspaces VALUES('other','Other',?,'workspace',0,1,2)").run(alias);
  await expect(reconnect()).resolves.toEqual({ ok: false, code: "duplicate" });
  expect(getWorkspace("w")?.path).toBe(old);
});

it("does not overwrite a concurrent repair or a restored original directory", async () => {
  await expect(reconnect(async () => { await mkdir(old); return next; })).resolves.toEqual({ ok: false, code: "changed" });
  expect(getWorkspace("w")?.path).toBe(old);
});

it("rechecks the stored path after choosing a folder", async () => {
  await expect(reconnect(async () => {
    db.prepare("UPDATE workspaces SET path = ? WHERE id = 'w'").run(root);
    return next;
  })).resolves.toEqual({ ok: false, code: "changed" });
  expect(getWorkspace("w")?.path).toBe(root);
});

it.each(["session_worktrees", "session_workspace_copies"])("keeps a workspace with %s in place", async table => {
  db.prepare(`INSERT INTO ${table} VALUES('a')`).run();
  await expect(reconnect()).resolves.toEqual({ ok: false, code: "in-use" });
  expect(getWorkspace("w")?.path).toBe(old);
});

it("guards busy side chats, active operations and pending automatic isolation", async () => {
  await expect(reconnectWorkspace("w", old, async () => next, id => id === "side")).resolves.toEqual({ ok: false, code: "in-use" });
  active.mockReturnValueOnce(true);
  await expect(reconnect()).resolves.toEqual({ ok: false, code: "in-use" });
  isolations.mockReturnValueOnce([{}]);
  await expect(reconnect()).resolves.toEqual({ ok: false, code: "in-use" });
  expect(getWorkspace("w")?.path).toBe(old);
});
