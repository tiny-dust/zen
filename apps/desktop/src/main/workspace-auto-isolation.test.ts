import { execFile } from "node:child_process";
import { mkdtemp, mkdir, open, readFile, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceCoordinator } from "./workspace-control";
import { SqliteWorkspaceControlStore } from "./workspace-control-store";
import { AutomaticIsolationManager } from "./workspace-auto-isolation";

const exec = promisify(execFile);
// Real Git subprocesses can contend with parallel desktop integration suites.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });
let root: string;
let repo: string;
let manager: AutomaticIsolationManager;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "zen-auto-isolation-")));
  repo = join(root, "workspace", "repo");
  await mkdir(repo, { recursive: true });
  await exec("git", ["init", "-q"], { cwd: repo });
  await writeFile(join(repo, "file.txt"), "first\nsecond\nthird\n");
  await exec("git", ["add", "."], { cwd: repo });
  await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=a@b.invalid", "commit", "-qm", "initial"], { cwd: repo });
  manager = new AutomaticIsolationManager(new WorkspaceCoordinator(), join(root, "copies"));
});

it("carries ignored runtime inputs without sharing dependency directories", async () => {
  await writeFile(join(repo, ".gitignore"), ".env\nnode_modules/\n");
  await writeFile(join(repo, ".env"), "SECRET=fixture");
  await mkdir(join(repo, "node_modules"));
  await writeFile(join(repo, "node_modules", "fixture.txt"), "source dependency");
  const a = manager.bridge("A", repo);
  const claim = await a.prepare(["file.txt"], "file");
  const b = manager.bridge("B", repo);
  const copy = await b.prepare([repo], "command");
  expect(await readFile(join(copy.cwd!, ".env"), "utf8")).toBe("SECRET=fixture");
  await expect(readFile(join(copy.cwd!, "node_modules", "fixture.txt"))).rejects.toThrow();
  await b.finish(copy.token, true);
  await a.finish(claim.token, false);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("isolates only the occupied repository including dirty baseline and reconciles after its writer completes", async () => {
  const a = manager.bridge("A", join(root, "workspace"));
  const b = manager.bridge("B", join(root, "workspace"));
  const first = await a.prepare([join(repo, "file.txt")], "file");
  await writeFile(join(repo, "file.txt"), "dirty baseline\nsecond\nthird\n");
  await a.finish(first.token, true);
  const second = await b.prepare([join(repo, "new.txt")], "file");
  const mapped = await b.resolvePath(join(repo, "file.txt"));
  expect(mapped).not.toBe(join(repo, "file.txt"));
  expect(await readFile(mapped, "utf8")).toBe("dirty baseline\nsecond\nthird\n");
  await writeFile(second.paths![0]!, "from B");
  await b.finish(second.token, true);
  expect((await b.complete()).pending).toEqual([repo]);
  await a.complete();
  expect(await readFile(join(repo, "new.txt"), "utf8")).toBe("from B");
  expect(await readFile(join(repo, "file.txt"), "utf8")).toContain("dirty baseline");
});

it.each([false, true])("retains the original session's source history after retiring a merged route (source already matches: %s)", async (sourceMatches) => {
  const db = new Database(":memory:");
  try {
    const store = new SqliteWorkspaceControlStore(db);
    const coordinator = new WorkspaceCoordinator(store);
    manager = new AutomaticIsolationManager(coordinator, join(root, "copies"), db);
    const a = manager.bridge("A", repo);
    const b = manager.bridge("B", repo);
    const held = await a.prepare(["file.txt"], "file");
    const edit = await b.prepare(["file.txt"], "file");
    const privateFile = edit.paths![0]!;
    await writeFile(privateFile, "B private edit\n");
    await b.finish(edit.token, true);
    const privateHistory = await coordinator.overview("workspace", dirname(privateFile), "B");
    const original = privateHistory.changes.find(change => change.path === "file.txt");
    expect(original?.certainty).toBe("confirmed");
    expect((await b.complete()).pending).toEqual([repo]);
    if (sourceMatches) await writeFile(join(repo, "file.txt"), "B private edit\n");
    await a.finish(held.token, true);
    await a.complete();
    expect(manager.states(repo)).toEqual([]);
    expect(await b.mappings()).toEqual([]);
    expect(await readFile(join(repo, "file.txt"), "utf8")).toBe("B private edit\n");

    // Reopen the durable coordinator so the retired route cannot supply attribution.
    const reopened = new WorkspaceCoordinator(new SqliteWorkspaceControlStore(db));
    const overview = await reopened.overview("workspace", repo, "B");
    expect(overview.repositories).toMatchObject([{ path: repo, name: "repo" }]);
    expect(overview.changes).toContainEqual(expect.objectContaining({
      sessionId: "B", repositoryPath: repo, repositoryName: "repo", path: "file.txt",
      certainty: "confirmed", source: "file", at: original?.at,
    }));
    expect(overview.changes.every(change => change.executionPath === undefined)).toBe(true);
    const sourceWriter = await reopened.overview("workspace", repo, "A");
    expect(sourceWriter.changes.every(change => change.sessionId === "A")).toBe(true);
    if (!sourceMatches) expect(sourceWriter.repositories).toEqual([]);
  } finally { db.close(); }
});

it("merges independent edits in the same file without erasing later source changes", async () => {
  const a = manager.bridge("A", repo);
  const b = manager.bridge("B", repo);
  const claim = await a.prepare(["file.txt"], "file");
  await writeFile(join(repo, "a.txt"), "A");
  const edit = await b.prepare(["file.txt"], "file");
  await writeFile(edit.paths![0]!, "first\nsecond\nB third\n");
  await b.finish(edit.token, true);
  await writeFile(join(repo, "file.txt"), "A first\nsecond\nthird\n");
  await a.finish(claim.token, true);
  await a.complete();
  expect(await b.complete()).toEqual({ pending: [], conflicts: [] });
  expect(await readFile(join(repo, "file.txt"), "utf8")).toBe("A first\nsecond\nB third\n");
});

it("keeps both versions on a real conflict and never partially applies other files", async () => {
  const a = manager.bridge("A", repo);
  const b = manager.bridge("B", repo);
  const claim = await a.prepare(["file.txt"], "file");
  const edit = await b.prepare(["file.txt"], "file");
  await writeFile(edit.paths![0]!, "B version\n");
  await writeFile(await b.resolvePath(join(repo, "independent.txt")), "must stay isolated");
  await b.finish(edit.token, true);
  await writeFile(join(repo, "file.txt"), "A version\n");
  await a.finish(claim.token, true);
  await a.complete();
  const result = await b.complete();
  expect(result.conflicts[0]).toContain("file.txt");
  expect(await readFile(join(repo, "file.txt"), "utf8")).toBe("A version\n");
  expect(await readFile(edit.paths![0]!, "utf8")).toBe("B version\n");
  await expect(readFile(join(repo, "independent.txt"))).rejects.toThrow();
});

it("allows command scopes in another repository and services do not block commands", async () => {
  const coordinator = new WorkspaceCoordinator();
  manager = new AutomaticIsolationManager(coordinator, join(root, "copies"));
  await coordinator.pinCheckout(repo, "fixture-service");
  const service = manager.bridge("service-test", repo);
  const serviceCommand = await service.prepare([repo], "command");
  expect(serviceCommand.cwd).toBe(repo);
  await service.finish(serviceCommand.token, true);
  const secondRepo = join(root, "workspace", "second");
  await mkdir(secondRepo);
  await exec("git", ["init", "-q"], { cwd: secondRepo });
  const a = manager.bridge("A", join(root, "workspace"));
  const b = manager.bridge("B", join(root, "workspace"));
  const claim = await a.prepare([join(repo, "file.txt")], "file");
  const command = await b.prepare([secondRepo], "command");
  expect(command.cwd).toBe(secondRepo);
  expect(await b.mappings()).toEqual([]);
  await b.finish(command.token, true);
  await a.finish(claim.token, false);
});

it("restores persisted pending routes after reopening without losing isolated edits", async () => {
  const db = new Database(":memory:");
  try {
    const coordinator = new WorkspaceCoordinator();
    manager = new AutomaticIsolationManager(coordinator, join(root, "copies"), db);
    const a = manager.bridge("A", repo);
    const b = manager.bridge("B", repo);
    const claim = await a.prepare(["file.txt"], "file");
    const edit = await b.prepare(["new.txt"], "file");
    await writeFile(edit.paths![0]!, "persisted edit");
    await b.finish(edit.token, true);
    await b.complete();
    manager = new AutomaticIsolationManager(coordinator, join(root, "copies"), db);
    const restored = manager.bridge("B", repo);
    expect(await readFile(await restored.resolvePath(join(repo, "new.txt")), "utf8")).toBe("persisted edit");
    await a.finish(claim.token, false);
    await manager.bridge("A", repo).complete();
    expect(await readFile(join(repo, "new.txt"), "utf8")).toBe("persisted edit");
    expect(await restored.mappings()).toEqual([]);
  } finally { db.close(); }
});

it("completing an isolated run preserves uncertain authorization recovered from a prior process", async () => {
  const db = new Database(":memory:");
  try {
    const store = new SqliteWorkspaceControlStore(db);
    store.putClaim({ path: repo, ownerId: "A", activeOperations: 1, dirtyOwned: true });
    const coordinator = new WorkspaceCoordinator(store);
    manager = new AutomaticIsolationManager(coordinator, join(root, "copies"), db);
    const bridge = manager.bridge("A", repo);
    const edit = await bridge.prepare(["file.txt"], "file");
    await writeFile(edit.paths![0]!, "isolated resumed edit");
    await bridge.finish(edit.token, true);
    expect((await bridge.complete()).pending).toEqual([repo]);
    expect(await readFile(join(repo, "file.txt"), "utf8")).toBe("first\nsecond\nthird\n");
    expect(await readFile(edit.paths![0]!, "utf8")).toBe("isolated resumed edit");
    expect(store.claims().find((claim) => claim.path === repo)?.recoveryRequired).toBe(true);
    await expect(coordinator.begin({ ownerId: "B", workspaceRoot: repo, paths: [repo], kind: "command" })).rejects.toThrow("核对并交接");
  } finally { db.close(); }
});

it("keeps a pending copy stable while the next turn reads it", async () => {
  const a = manager.bridge("A", repo);
  const b = manager.bridge("B", repo);
  const claim = await a.prepare(["file.txt"], "file");
  const edit = await b.prepare(["new.txt"], "file");
  await writeFile(edit.paths![0]!, "next turn context");
  await b.finish(edit.token, true);
  expect((await b.complete()).pending).toEqual([repo]);
  const resumed = manager.bridge("B", repo);
  await resumed.activate();
  const readPath = await resumed.resolvePath(join(repo, "new.txt"));
  expect(await readFile(readPath, "utf8")).toBe("next turn context");
  await a.finish(claim.token, false);
  await a.complete();
  expect(await resumed.resolvePath(join(repo, "new.txt"))).toBe(readPath);
  await expect(readFile(join(repo, "new.txt"))).rejects.toThrow();
  await resumed.complete();
  expect(await readFile(join(repo, "new.txt"), "utf8")).toBe("next turn context");
});

it("activation cancels a prior turn's deferred completion before its retry fires", async () => {
  const a = manager.bridge("A", repo);
  const b = manager.bridge("B", repo);
  const claim = await a.prepare(["file.txt"], "file");
  const edit = await b.prepare(["new.txt"], "file");
  await writeFile(edit.paths![0]!, "deferred context");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect((await b.complete()).pending).toEqual([repo]);
    await b.finish(edit.token, true);
    const resumed = manager.bridge("B", repo);
    await resumed.activate();
    await vi.advanceTimersByTimeAsync(2000);
    await a.finish(claim.token, false);
    await a.complete();
    expect(await resumed.resolvePath(join(repo, "new.txt"))).toBe(edit.paths![0]);
    await expect(readFile(join(repo, "new.txt"))).rejects.toThrow();
    await resumed.complete();
    expect(await readFile(join(repo, "new.txt"), "utf8")).toBe("deferred context");
  } finally { vi.useRealTimers(); }
});

it("permits external read paths but refuses external mutation targets", async () => {
  const bridge = manager.bridge("A", repo);
  const external = join(root, "outside.txt");
  expect(await bridge.resolvePath(external)).toBe(external);
  await expect(bridge.prepare([external], "file")).rejects.toThrow("范围");
});

it("routes umbrella commands into one aggregate cwd with independent repositories and root files", async () => {
  const coordinator = new WorkspaceCoordinator();
  manager = new AutomaticIsolationManager(coordinator, join(root, "copies"));
  const workspace = join(root, "workspace");
  const other = join(workspace, "other");
  await mkdir(other);
  await exec("git", ["init", "-q"], { cwd: other });
  await writeFile(join(other, "other.txt"), "other baseline");
  await writeFile(join(workspace, "config.json"), "root baseline");
  const a = manager.bridge("A", workspace);
  const b = manager.bridge("B", workspace);
  const claim = await a.prepare([join(repo, "file.txt")], "file");
  const command = await b.prepare([workspace], "command");
  expect(command.cwd).not.toBe(workspace);
  expect(await readFile(join(command.cwd!, "repo", "file.txt"), "utf8")).toContain("first");
  expect(await readFile(join(command.cwd!, "other", "other.txt"), "utf8")).toBe("other baseline");
  expect(await readFile(join(command.cwd!, "config.json"), "utf8")).toBe("root baseline");
  await writeFile(join(command.cwd!, "other", "other.txt"), "other edited");
  await writeFile(join(command.cwd!, "config.json"), "root edited");
  await b.finish(command.token, true);
  const privateHistory = await coordinator.overview("workspace", command.cwd!, "B");
  const original = privateHistory.changes.find(change => change.repositoryName === "other" && change.path === "other.txt");
  expect(original).toMatchObject({ sessionId: "B", source: "command", certainty: "observed" });
  await b.complete();
  await a.finish(claim.token, false);
  await a.complete();
  expect(await readFile(join(other, "other.txt"), "utf8")).toBe("other edited");
  expect(await readFile(join(workspace, "config.json"), "utf8")).toBe("root edited");
  expect(manager.states(workspace)).toEqual([]);
  const overview = await coordinator.overview("workspace", workspace, "B");
  expect(overview.repositories.map(repository => repository.path)).toEqual([other]);
  expect(overview.changes).toContainEqual(expect.objectContaining({
    repositoryPath: other, repositoryName: "other", sessionId: "B", path: "other.txt", at: original?.at,
  }));
});

it("retains every aggregate repository route while one source repository is still occupied", async () => {
  const workspace = join(root, "workspace");
  const other = join(workspace, "other");
  await mkdir(other);
  await exec("git", ["init", "-q"], { cwd: other });
  await writeFile(join(other, "other.txt"), "other baseline");
  const a = manager.bridge("A", workspace);
  const b = manager.bridge("B", workspace);
  const claim = await a.prepare([join(repo, "file.txt")], "file");
  const first = await b.prepare([workspace], "command");
  await writeFile(join(first.cwd!, "other", "other.txt"), "first edit");
  await b.finish(first.token, true);
  await b.complete();
  const resumed = manager.bridge("B", workspace);
  await resumed.activate();
  const second = await resumed.prepare([join(other, "other.txt")], "file");
  await writeFile(second.paths![0]!, "resumed edit");
  await resumed.finish(second.token, true);
  await a.finish(claim.token, false);
  await a.complete();
  await resumed.complete();
  expect(await readFile(join(other, "other.txt"), "utf8")).toBe("resumed edit");
});

it("preserves isolated edits when the source switches to another named branch", async () => {
  await exec("git", ["branch", "other"], { cwd: repo });
  const a = manager.bridge("A", repo);
  const b = manager.bridge("B", repo);
  const claim = await a.prepare(["file.txt"], "file");
  const edit = await b.prepare(["file.txt"], "file");
  await writeFile(edit.paths![0]!, "old branch edit");
  await b.finish(edit.token, true);
  await a.finish(claim.token, false);
  await a.complete();
  await exec("git", ["checkout", "-q", "other"], { cwd: repo });
  expect((await b.complete()).conflicts[0]).toContain("分支");
  expect(await readFile(join(repo, "file.txt"), "utf8")).toBe("first\nsecond\nthird\n");
  expect(await readFile(edit.paths![0]!, "utf8")).toBe("old branch edit");
});

it("preserves isolated edits when a detached source moves to another commit", async () => {
  const oldHead = (await exec("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
  await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=a@b.invalid", "commit", "--allow-empty", "-qm", "second"], { cwd: repo });
  await exec("git", ["checkout", "--detach", "-q"], { cwd: repo });
  const a = manager.bridge("A", repo);
  const b = manager.bridge("B", repo);
  const claim = await a.prepare(["file.txt"], "file");
  const edit = await b.prepare(["file.txt"], "file");
  await writeFile(edit.paths![0]!, "detached edit");
  await b.finish(edit.token, true);
  await a.finish(claim.token, false);
  await a.complete();
  await exec("git", ["checkout", "--detach", "-q", oldHead], { cwd: repo });
  expect((await b.complete()).conflicts[0]).toContain("HEAD");
  expect(await readFile(join(repo, "file.txt"), "utf8")).toBe("first\nsecond\nthird\n");
});

it("merges independent changes after the same named source branch advances", async () => {
  const a = manager.bridge("A", repo);
  const b = manager.bridge("B", repo);
  const claim = await a.prepare(["file.txt"], "file");
  const edit = await b.prepare(["file.txt"], "file");
  await writeFile(edit.paths![0]!, "first\nsecond\nprivate third\n");
  await b.finish(edit.token, true);
  await a.finish(claim.token, false);
  await a.complete();
  await writeFile(join(repo, "file.txt"), "committed first\nsecond\nthird\n");
  await exec("git", ["add", "file.txt"], { cwd: repo });
  await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=a@b.invalid", "commit", "-qm", "advance"], { cwd: repo });
  expect(await b.complete()).toEqual({ pending: [], conflicts: [] });
  expect(await readFile(join(repo, "file.txt"), "utf8")).toBe("committed first\nsecond\nprivate third\n");
});

it("rebases absolute internal symlinks so a private command cannot modify the source through them", async () => {
  try { await symlink(join(repo, "file.txt"), join(repo, "linked.txt"), "file"); }
  catch (error) { if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return; throw error; }
  const a = manager.bridge("A", repo);
  const b = manager.bridge("B", repo);
  const claim = await a.prepare(["file.txt"], "file");
  const command = await b.prepare([repo], "command");
  await writeFile(join(command.cwd!, "linked.txt"), "private linked edit");
  expect(await readFile(join(repo, "file.txt"), "utf8")).toBe("first\nsecond\nthird\n");
  await b.finish(command.token, true);
  await a.finish(claim.token, false);
  await a.complete();
  expect(await b.complete()).toEqual({ pending: [], conflicts: [] });
  expect(await readFile(join(repo, "file.txt"), "utf8")).toBe("private linked edit");
});

it("retries a completed pending copy after manual source authorization is released", async () => {
  const coordinator = new WorkspaceCoordinator();
  manager = new AutomaticIsolationManager(coordinator, join(root, "copies"));
  const held = await coordinator.begin({ ownerId: "manual", workspaceRoot: repo, paths: [repo], kind: "command" });
  await writeFile(join(repo, "manual.txt"), "manual edit");
  await coordinator.finish(held, true);
  const b = manager.bridge("B", repo);
  const edit = await b.prepare(["new.txt"], "file");
  await writeFile(edit.paths![0]!, "automatically reconciled");
  await b.finish(edit.token, true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect((await b.complete()).pending).toEqual([repo]);
    await coordinator.release("manual", repo);
    await vi.advanceTimersByTimeAsync(1500);
    // Queue behind the scheduled reconciliation instead of triggering another completion.
    await b.activate();
    expect(await readFile(join(repo, "new.txt"), "utf8")).toBe("automatically reconciled");
  } finally { vi.useRealTimers(); }
});

it("does not reactivate a pending copy when the host turn guard rejects activation", async () => {
  const a = manager.bridge("A", repo);
  const b = manager.bridge("B", repo);
  const claim = await a.prepare(["file.txt"], "file");
  const edit = await b.prepare(["new.txt"], "file");
  await writeFile(edit.paths![0]!, "pending edit");
  await b.finish(edit.token, true);
  await b.complete();
  const stale = manager.bridge("B", repo);
  await expect(stale.activate(() => { throw new Error("superseded turn"); })).rejects.toThrow("superseded turn");
  await a.finish(claim.token, false);
  await a.complete();
  expect(await readFile(join(repo, "new.txt"), "utf8")).toBe("pending edit");
});

it("copies oversized source files into independent bounded-memory snapshots", async () => {
  await writeFile(join(repo, "large.bin"), "");
  await truncate(join(repo, "large.bin"), 64 * 1024 * 1024 + 1);
  const a = manager.bridge("A", repo);
  const claim = await a.prepare(["file.txt"], "file");
  const b = manager.bridge("B", repo);
  const copy = await b.prepare([repo], "command");
  expect((await stat(join(copy.cwd!, "large.bin"))).size).toBe(64 * 1024 * 1024 + 1);
  const file = await open(join(copy.cwd!, "large.bin"), "r+");
  try { await file.write("B", 0, "utf8"); } finally { await file.close(); }
  await b.finish(copy.token, true);
  await b.complete();
  await a.finish(claim.token, false);
  await a.complete();
  expect(await b.complete()).toEqual({ pending: [], conflicts: [] });
  const result = await open(join(repo, "large.bin"), "r");
  try {
    const first = Buffer.alloc(1);
    await result.read(first, 0, 1, 0);
    expect(first.toString()).toBe("B");
  } finally { await result.close(); }
});

it("does not treat a nested Git repository directory as a file during isolation", async () => {
  const nested = join(repo, "nested");
  await mkdir(nested);
  await exec("git", ["init", "-q"], { cwd: nested });
  await writeFile(join(nested, "nested.txt"), "nested baseline");
  const a = manager.bridge("A", repo);
  const claim = await a.prepare(["file.txt"], "file");
  const b = manager.bridge("B", repo);
  const command = await b.prepare([repo], "command");
  expect(await readFile(join(command.cwd!, "file.txt"), "utf8")).toBe("first\nsecond\nthird\n");
  await b.finish(command.token, false);
  await a.finish(claim.token, false);
});


it("isolates ignored database dumps over 64 MiB and preserves a later source update", async () => {
  await writeFile(join(repo, ".gitignore"), ".data/\n");
  const backup = join(repo, ".data", "backups", "x_docs.dump");
  await mkdir(dirname(backup), { recursive: true });
  await writeFile(backup, "original-dump");
  await truncate(backup, 64 * 1024 * 1024 + 4096);
  const a = manager.bridge("A", repo), b = manager.bridge("B", repo);
  const owner = await a.prepare(["file.txt"], "file");
  const command = await b.prepare([repo], "command");
  const privateDump = join(command.cwd!, ".data", "backups", "x_docs.dump");
  expect((await stat(privateDump)).size).toBe((await stat(backup)).size);
  const copied = await open(privateDump, "r");
  try {
    const bytes = Buffer.alloc(13);
    await copied.read(bytes, 0, bytes.length, 0);
    expect(bytes.toString()).toBe("original-dump");
  } finally { await copied.close(); }
  await writeFile(join(command.cwd!, "new-small-file.txt"), "from B");
  const source = await open(backup, "r+");
  try { await source.write("updated!-dump", 0, "utf8"); } finally { await source.close(); }
  await b.finish(command.token, true);
  expect((await b.complete()).pending).toEqual([repo]);
  await a.finish(owner.token, true);
  await a.complete();
  expect(await b.complete()).toEqual({ pending: [], conflicts: [] });
  expect(await readFile(join(repo, "new-small-file.txt"), "utf8")).toBe("from B");
  const restored = await open(backup, "r");
  try {
    const bytes = Buffer.alloc(13);
    await restored.read(bytes, 0, bytes.length, 0);
    expect(bytes.toString()).toBe("updated!-dump");
  } finally { await restored.close(); }
});

it("coordinates already-approved external file writes without copying their parent directory", async () => {
  const external = join(root, "external", "skills", "x-docs", "SKILL.md");
  const bridge = manager.bridge("A", repo);
  const prepared = await bridge.prepare([external], "file", { authorizedExternal: true });
  expect(prepared.paths).toEqual([external]);
  await mkdir(dirname(external), { recursive: true });
  await writeFile(external, "authorized external skill");
  await bridge.finish(prepared.token, true);
  expect(await bridge.mappings()).toEqual([]);
  expect(await bridge.complete()).toEqual({ pending: [], conflicts: [] });
  const next = manager.bridge("B", repo);
  const second = await next.prepare([external], "file", { authorizedExternal: true });
  await next.finish(second.token, false);
});


it("serializes authorized external writes and releases their short-lived claims", async () => {
  const external = join(root, "outside", "config.json");
  const a = manager.bridge("A", repo), b = manager.bridge("B", repo);
  const held = await a.prepare([external], "file", { authorizedExternal: true });
  const waiting = b.prepare([external], "file", { authorizedExternal: true });
  await a.finish(held.token, false);
  const next = await waiting;
  await b.finish(next.token, false);
  expect(await b.mappings()).toEqual([]);
});

it("preserves both large binary versions and all pending edits on a real conflict", async () => {
  const large = join(repo, "dump.bin");
  await writeFile(large, "original dump");
  await truncate(large, 64 * 1024 * 1024 + 4096);
  const a = manager.bridge("A", repo), b = manager.bridge("B", repo);
  const held = await a.prepare(["file.txt"], "file");
  const copy = await b.prepare([repo], "command");
  const edit = async (path: string, text: string) => {
    const file = await open(path, "r+");
    try { await file.write(text, 0, "utf8"); } finally { await file.close(); }
  };
  await edit(join(copy.cwd!, "dump.bin"), "private! dump");
  await edit(large, "source!! dump");
  await writeFile(join(copy.cwd!, "another.txt"), "must stay private");
  await b.finish(copy.token, true);
  await b.complete();
  await a.finish(held.token, true);
  await a.complete();
  expect((await b.complete()).conflicts[0]).toContain("dump.bin");
  await expect(readFile(join(repo, "another.txt"))).rejects.toThrow();
  for (const [path, expected] of [[large, "source!! dump"], [join(copy.cwd!, "dump.bin"), "private! dump"]]) {
    const file = await open(path!, "r");
    try {
      const bytes = Buffer.alloc(13);
      await file.read(bytes, 0, bytes.length, 0);
      expect(bytes.toString()).toBe(expected);
    } finally { await file.close(); }
  }
});


it("does not let authorized external writes enter another session's isolated checkout", async () => {
  const a = manager.bridge("A", repo), b = manager.bridge("B", repo);
  const held = await a.prepare(["file.txt"], "file");
  const isolated = await b.prepare(["file.txt"], "file");
  const c = manager.bridge("C", repo);
  await expect(c.prepare(isolated.paths, "file", { authorizedExternal: true })).rejects.toThrow("其他会话");
  await b.finish(isolated.token, false);
  await a.finish(held.token, false);
});

it("does not retain a broad dirty claim after an authorized external repository file write", async () => {
  const externalRepo = join(root, "external-repo");
  await mkdir(externalRepo);
  await exec("git", ["init", "-q"], { cwd: externalRepo });
  const path = join(externalRepo, "outside.txt");
  await writeFile(path, "base");
  await exec("git", ["add", "."], { cwd: externalRepo });
  await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=a@b.invalid", "commit", "-qm", "initial"], { cwd: externalRepo });
  const a = manager.bridge("A", repo), b = manager.bridge("B", repo);
  const first = await a.prepare([path], "file", { authorizedExternal: true });
  await writeFile(path, "approved A");
  await a.finish(first.token, true);
  const second = await b.prepare([path], "file", { authorizedExternal: true });
  await writeFile(path, "approved B");
  await b.finish(second.token, true);
  expect(await readFile(path, "utf8")).toBe("approved B");
  expect(await b.mappings()).toEqual([]);
});

it("protects another session's private checkout even when the workspace includes the copy storage", async () => {
  const a = manager.bridge("A", repo), b = manager.bridge("B", repo);
  const held = await a.prepare(["file.txt"], "file");
  const isolated = await b.prepare(["file.txt"], "file");
  const broadWorkspace = manager.bridge("C", root);
  await expect(broadWorkspace.prepare(isolated.paths, "file")).rejects.toThrow("其他会话");
  await b.finish(isolated.token, false);
  await a.finish(held.token, false);
});
