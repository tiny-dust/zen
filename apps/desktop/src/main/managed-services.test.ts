import { EventEmitter, once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { WorkspaceCoordinator } from "./workspace-control";
import { tmpdir } from "node:os";
import { mkdtemp, rm, writeFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import { observeExistingManagedService, managedServicePortAvailable, managedServiceRepositoryVersion, probeManagedService, spawnManagedService, terminateManagedService, verifyManagedServicePortOwnership } from "./managed-services-process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ManagedServiceDefinition } from "@vela/shared";
import { ManagedServicesManager, type ManagedServicesDependencies, type ManagedServiceProcess } from "./managed-services";

const roots: string[] = [];
const managers: ManagedServicesManager[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.shutdown();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function setup(overrides: Partial<ManagedServicesDependencies> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "zen-managed-"))); roots.push(root);
  let starts = 0; let stops = 0;
  const coordinator = { async begin() { return "token"; }, async finish() {}, async pinCheckout() {}, unpinCheckout() {} };
  const manager = new ManagedServicesManager({ coordinator,
    async spawn() { starts++; return Object.assign(new EventEmitter(), { pid: 90000 + starts, output: new EventEmitter() }) as ManagedServiceProcess; },
    async terminate() { stops++; }, async portAvailable() { return true; }, async probe() { return true; }, async verifyPortOwnership() { return true; }, ...overrides,
  }); managers.push(manager);
  const definition = (id: string, dependencies: string[] = []): ManagedServiceDefinition => ({
    id, workspaceId: "workspace", workspaceRoot: root, repositoryPath: root, name: id, command: "node server.js", ports: [], dependencies, sourcePolicy: "runtime", trusted: true,
  });
  return { manager, root, definition, starts: () => starts, stops: () => stops };
}

describe("completed service history", () => {
  it("removes only confirmed generations in one service directory and keeps snapshots on failed persistence", async () => {
    const base = { id: "old", name: "Console", definitionId: "console", workspaceId: "workspace", repositoryPath: "/work",
      cwd: "/work/ui", command: "pnpm dev", status: "failed" as const, pids: [], ports: [], consumers: [],
      creatorSessionId: "one", output: "", configurationKey: "v1", startedAt: 1 };
    const records = [
      base, { ...base, id: "latest", status: "exited" as const, ownership: "external" as const, pids: [1234], startedAt: 2 },
      { ...base, id: "other", cwd: "/work/other" }, { ...base, id: "foreign", workspaceId: "another" },
      { ...base, id: "different", definitionId: "different" }, { ...base, id: "after-confirm", startedAt: 3 },
    ].map(instance => ({ instance, leases: {} }));
    const save = vi.fn();
    const { manager, stops } = await setup({ store: { load: () => ({ definitions: [], records }), save } });
    const request = { workspaceId: "workspace", instanceId: "latest", completedIds: ["old", "latest"] };
    for (const id of ["other", "foreign", "different", "missing"]) {
      expect(await manager.acknowledge({ ...request, completedIds: [...request.completedIds, id] })).toMatchObject({ ok: false });
    }
    save.mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(await manager.acknowledge(request)).toMatchObject({ ok: false, error: "disk full" });
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ value: expect.arrayContaining([expect.objectContaining({ id: "old" }), expect.objectContaining({ id: "latest" })]) });
    expect(await manager.acknowledge(request)).toMatchObject({ ok: true });
    expect(save.mock.lastCall?.[0].records.map((row: typeof records[number]) => row.instance.id)).toEqual(["other", "foreign", "different", "after-confirm"]);
    expect(stops()).toBe(0);
  });
  it("rejects deleting an active process together with a completed generation", async () => {
    const { manager, definition, stops } = await setup();
    await manager.save(definition("console"));
    const first = await manager.acquire({ definitionId: "console", consumerId: "one" });
    if (!first.ok) throw new Error(first.error);
    await manager.stop({ instanceId: first.value.id, sessionId: "one" });
    const active = await manager.acquire({ definitionId: "console", consumerId: "one" });
    if (!active.ok) throw new Error(active.error);
    expect(await manager.acknowledge({ workspaceId: "workspace", instanceId: first.value.id,
      completedIds: [first.value.id, active.value.id] })).toMatchObject({ ok: false, code: "conflict" });
    expect(stops()).toBe(1);
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ value: [{ status: "exited" }, { status: "ready" }] });
  });
});

describe("interactive workspace launches", () => {
  it("accepts input during a pending health check, credits time spent selecting and rejects stale generations", async () => {
    const write = vi.fn();
    const resize = vi.fn();
    const output = new EventEmitter();
    let answered = false;
    const spawn = vi.fn(async () => Object.assign(new EventEmitter(), { pid: 71234, output, write, resize }));
    const { manager, definition } = await setup({ spawn, async probe() { return answered; } });
    await manager.save({ ...definition("menu"), ports: [8901], health: { type: "tcp", port: 8901, timeoutMs: 180, intervalMs: 15 } });
    const owner = "workspace:workspace";
    const start = manager.acquire({ definitionId: "menu", consumerId: owner }, "workspace");
    await vi.waitFor(() => expect(output.listenerCount("data")).toBe(1), { interval: 5 });
    expect(spawn).toHaveBeenCalledWith(expect.anything(), expect.any(String), true);
    output.emit("data", "\x1b[?25l│\r\n◆  选择项目（空格选择，回车确认）\r\n");
    await new Promise(resolve => setTimeout(resolve, 230));
    const list = await manager.list({ workspaceId: "workspace" });
    if (!list.ok) throw new Error(list.error);
    const item = list.value[0]!;
    expect(item).toMatchObject({ status: "starting", terminal: "waiting" });
    const scope = { instanceId: item.id, workspaceId: "workspace" };
    const key = { ...scope, type: "input" as const, data: " " };
    expect(manager.terminal({ ...scope, type: "resize", cols: 0, rows: 20 }).ok).toBe(false);
    expect(manager.terminal({ ...scope, type: "resize", cols: 80, rows: 20 }).ok).toBe(true);
    expect(resize).toHaveBeenCalledExactlyOnceWith(80, 20);
    expect(manager.terminal({ ...key, workspaceId: "foreign" }).ok).toBe(false);
    for (const data of ["\x1b[B", " ", "\r"]) expect(manager.terminal({ ...key, data }).ok).toBe(true);
    expect(write.mock.calls.flat()).toEqual(["\x1b[B", " ", "\r"]);
    expect(manager.terminal({ ...key, data: "typed-only" }).ok).toBe(true);
    output.emit("data", "\x1b[?25hStarting");
    answered = true;
    expect(await start).toMatchObject({ ok: true, value: { terminal: "available", status: "ready" } });
    const afterInput = await manager.list({ workspaceId: "workspace" });
    expect(afterInput.ok && afterInput.value[0]!.output).not.toContain("typed-only");
    const replacement = await manager.restart({ instanceId: item.id, sessionId: owner });
    expect(replacement.ok).toBe(true);
    expect(manager.terminal(key).ok).toBe(false);
    expect(manager.bridge("session")).not.toHaveProperty("terminal");
  });

  it("distinguishes a submitted BI selection and split compiler warnings from pending input", async () => {
    const output = new EventEmitter();
    const spawn = async () => Object.assign(new EventEmitter(), { pid: 71234, output, write: vi.fn() });
    const { manager, definition } = await setup({ spawn });
    await manager.save(definition("dynamic"));
    const launch = await manager.acquire({ definitionId: "dynamic", consumerId: "workspace:workspace" }, "workspace");
    if (!launch.ok) throw new Error(launch.error);
    const expectTerminal = async (terminal: string) =>
      expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ value: [{ terminal }] });
    output.emit("data", "◆  选择要启动的 BI 项目（空格选择，回车确认）\r\n");
    await expectTerminal("waiting");
    manager.terminal({ instanceId: launch.value.id, workspaceId: "workspace", type: "input", data: "\r" });
    output.emit("data", "◇  选择要启动的 BI 项目（空格选择，回车确认）\r\n│  tars\r\n\x1b[?25h");
    output.emit("data", "[tars web] public is not found, are you sure it's correct?\r\n");
    await expectTerminal("available");
    output.emit("data", "are you sure it's correct?");
    output.emit("data", "\r\n[tars web] Local: http://localhost:5173/\r\n");
    await expectTerminal("available");
    output.emit("data", "是否继续？");
    await expectTerminal("waiting");
  });

  it("never enables session-driven input even if the adapter offers it", async () => {
    const write = vi.fn();
    const spawn = vi.fn(async () => Object.assign(new EventEmitter(), { pid: 71234, output: new EventEmitter(), write }));
    const { manager, definition } = await setup({ spawn });
    await manager.save(definition("batch"));
    const start = await manager.acquire({ definitionId: "batch", consumerId: "user-session" });
    if (!start.ok) throw new Error(start.error);
    expect(spawn).toHaveBeenCalledWith(expect.anything(), expect.any(String), false);
    expect(start.value.terminal).toBeUndefined();
    expect(manager.terminal({ workspaceId: "workspace", instanceId: start.value.id, type: "input", data: "input" }).ok).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });
});

describe("managed service consumer lifecycle", () => {
  it("starts shared auth once and preserves it until its final consumer releases", async () => {
    const { manager, definition, starts, stops } = await setup();
    expect((await manager.save(definition("auth"))).ok).toBe(true);
    const [a, b] = await Promise.all([manager.acquire({ definitionId: "auth", consumerId: "A" }), manager.acquire({ definitionId: "auth", consumerId: "B" })]);
    expect(a.ok && b.ok && a.value.id === b.value.id).toBe(true); expect(starts()).toBe(1);
    if (!a.ok) throw new Error(a.error);
    expect((await manager.release({ instanceId: a.value.id, consumerId: "A" })).ok).toBe(true); expect(stops()).toBe(0);
    const listed = await manager.list({ workspaceId: "workspace" });
    expect(listed.ok && listed.value[0]?.consumers).toEqual(["B"]);
    await manager.release({ instanceId: a.value.id, consumerId: "B" }); expect(stops()).toBe(1);
  });
  it("rolls back only new dependency leases when a later dependency fails", async () => {
    const { manager, definition } = await setup({ async spawn(def) { if (def.id === "broken") throw new Error("broken startup"); return Object.assign(new EventEmitter(), { pid: 98765, output: new EventEmitter() }) as ManagedServiceProcess; } });
    for (const def of [definition("auth"), definition("broken"), definition("app", ["auth", "broken"])]) await manager.save(def);
    await manager.acquire({ definitionId: "auth", consumerId: "A" });
    expect((await manager.acquire({ definitionId: "app", consumerId: "B" })).ok).toBe(false);
    const list = await manager.list({ workspaceId: "workspace" });
    expect(list.ok && list.value.find(i => i.definitionId === "auth")?.consumers).toEqual(["A"]);
    expect(list.ok && list.value.find(i => i.definitionId === "auth")?.status).toBe("ready");
  });
  it("preserves cleanup failures and rejects replacement on its reserved port", async () => {
    const { manager, definition } = await setup({ async terminate() { throw new Error("cannot verify cleanup"); } });
    await manager.save({ ...definition("auth"), ports: [54321] });
    const started = await manager.acquire({ definitionId: "auth", consumerId: "A" }); if (!started.ok) throw new Error(started.error);
    expect(await manager.stop({ instanceId: started.value.id })).toMatchObject({ ok: false, code: "cleanup-unconfirmed" });
    expect(await manager.acquire({ definitionId: "auth", consumerId: "B" })).toMatchObject({ ok: false, code: "conflict" });
  });
  it("blocks dependency cycles and Agent trust promotion", async () => {
    const { manager, definition } = await setup(); await manager.save(definition("a")); await manager.save(definition("b", ["a"]));
    expect(await manager.save(definition("a", ["b"]))).toMatchObject({ ok: false, code: "dependency-cycle" });
    expect(manager.bridge("session")).not.toHaveProperty("save");
  });
});

describe("managed service validation protection", () => {
  it("blocks another session and unidentified controls without changing PID or health, while unrelated services work", async () => {
    const { manager, definition, stops } = await setup();
    for (const id of ["auth", "other"]) await manager.save(definition(id));
    const acquired = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!acquired.ok) throw new Error(acquired.error);
    const protectedResult = await manager.protect({ instanceId: acquired.value.id, sessionId: "A", reason: "Checking login" });
    expect(protectedResult).toMatchObject({ ok: true, value: { ownerSessionId: "A", scope: "run" } });
    expect(await manager.restart({ instanceId: acquired.value.id, sessionId: "B" })).toMatchObject({ ok: false, code: "validation-protected", validation: { ownerSessionId: "A" } });
    expect(await manager.stop({ instanceId: acquired.value.id })).toMatchObject({ ok: false, code: "validation-protected" });
    expect(await manager.acquire({ definitionId: "auth", consumerId: "B" })).toMatchObject({ ok: true, value: { id: acquired.value.id, pids: acquired.value.pids } });
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ ok: true, value: [expect.objectContaining({ status: "ready", pids: acquired.value.pids })] });
    expect(stops()).toBe(0);
    const other = await manager.acquire({ definitionId: "other", consumerId: "B" });
    if (!other.ok) throw new Error(other.error);
    expect((await manager.restart({ instanceId: other.value.id, sessionId: "B" })).ok).toBe(true);
  });
  it("protects dependencies atomically and serializes conflicting protection/control requests", async () => {
    const { manager, definition } = await setup();
    for (const def of [definition("auth"), definition("console", ["auth"]), definition("admin", ["auth"])]) await manager.save(def);
    const consoleResult = await manager.acquire({ definitionId: "console", consumerId: "A" });
    const admin = await manager.acquire({ definitionId: "admin", consumerId: "B" });
    if (!consoleResult.ok || !admin.ok) throw new Error("startup failed");
    const [protectedResult, conflict] = await Promise.all([
      manager.protect({ instanceId: consoleResult.value.id, sessionId: "A" }),
      manager.protect({ instanceId: admin.value.id, sessionId: "B" }),
    ]);
    expect(protectedResult.ok).toBe(true);
    expect(conflict).toMatchObject({ ok: false, code: "validation-protected" });
    const list = await manager.list({ workspaceId: "workspace" });
    if (!list.ok) throw new Error(list.error);
    const auth = list.value.find(i => i.definitionId === "auth")!;
    expect(auth.validation?.ownerSessionId).toBe("A");
    expect(list.value.find(i => i.definitionId === "admin")?.validation).toBeUndefined();
    expect(await manager.restart({ instanceId: auth.id, sessionId: "B" })).toMatchObject({ ok: false, code: "validation-protected" });
  });
  it("carries owner protection across generations, and owner stop releases it", async () => {
    const { manager, definition } = await setup();
    await manager.save(definition("auth"));
    const acquired = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!acquired.ok) throw new Error(acquired.error);
    const guard = await manager.protect({ instanceId: acquired.value.id, sessionId: "A" });
    if (!guard.ok) throw new Error(guard.error);
    const replacement = await manager.restart({ instanceId: acquired.value.id, sessionId: "A" });
    expect(replacement).toMatchObject({ ok: true, value: { validation: { id: guard.value.id, ownerSessionId: "A" } } });
    if (!replacement.ok) throw new Error(replacement.error);
    expect(replacement.value.id).not.toBe(acquired.value.id);
    expect(await manager.stop({ instanceId: replacement.value.id, sessionId: "B" })).toMatchObject({ ok: false, code: "validation-protected" });
    expect((await manager.stop({ instanceId: replacement.value.id, sessionId: "A" })).ok).toBe(true);
    expect(await manager.releaseValidation({ id: guard.value.id, sessionId: "A" })).toMatchObject({ ok: true });
  });
  it("renews bounded leases and releases expired protection before control", async () => {
    vi.useFakeTimers();
    try {
      const { manager, definition } = await setup();
      await manager.save(definition("auth"));
      const acquired = await manager.acquire({ definitionId: "auth", consumerId: "A" });
      if (!acquired.ok) throw new Error(acquired.error);
      const guard = await manager.protect({ instanceId: acquired.value.id, sessionId: "A", ttlMs: 1 });
      if (!guard.ok) throw new Error(guard.error);
      expect(guard.value.expiresAt).toBe(Date.now() + 60000);
      await vi.advanceTimersByTimeAsync(30000);
      const renewed = await manager.renewValidation({ id: guard.value.id, sessionId: "A" });
      expect(renewed).toMatchObject({ ok: true, value: { expiresAt: Date.now() + 60000 } });
      await vi.advanceTimersByTimeAsync(30001);
      expect(await manager.stop({ instanceId: acquired.value.id, sessionId: "B" })).toMatchObject({ ok: false, code: "validation-protected" });
      await vi.advanceTimersByTimeAsync(30000);
      expect((await manager.restart({ instanceId: acquired.value.id, sessionId: "B" })).ok).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it("releases run protection independently from manual session protection and rejects wrong-owner release", async () => {
    const { manager, definition } = await setup();
    await manager.save(definition("auth"));
    const acquired = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!acquired.ok) throw new Error(acquired.error);
    const run = await manager.protect({ instanceId: acquired.value.id, sessionId: "A" });
    const manual = await manager.protect({ instanceId: acquired.value.id, sessionId: "A", scope: "session" });
    if (!run.ok || !manual.ok) throw new Error("protection failed");
    expect(await manager.releaseValidation({ id: manual.value.id, sessionId: "B" })).toMatchObject({ ok: false, code: "validation-protected" });
    await manager.releaseSessionValidation("A", { runOnly: true });
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ ok: true, value: [{ validation: { id: manual.value.id } }] });
    await manager.releaseSessionValidation("A");
    expect((await manager.restart({ instanceId: acquired.value.id, sessionId: "B" })).ok).toBe(true);
  });
  it("retains protected services after consumer release then cleans up immediately when protection releases", async () => {
    const { manager, definition, stops } = await setup();
    await manager.save(definition("auth")); await manager.save(definition("console", ["auth"]));
    const acquired = await manager.acquire({ definitionId: "console", consumerId: "B" });
    if (!acquired.ok) throw new Error(acquired.error);
    const guard = await manager.protect({ instanceId: acquired.value.id, sessionId: "A" });
    if (!guard.ok) throw new Error(guard.error);
    await manager.releaseConsumer("B");
    expect(stops()).toBe(0);
    await manager.releaseValidation({ id: guard.value.id, sessionId: "A" });
    expect(stops()).toBe(2);
  });
  it("never persists protection or restores orphaned guards", async () => {
    const snapshots: import("./managed-services").ManagedServicesSnapshot[] = [];
    const { manager, definition } = await setup({ store: { load: () => ({ definitions: [], records: [] }), save(snapshot) { snapshots.push(structuredClone(snapshot)); } } });
    await manager.save(definition("auth"));
    const acquired = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!acquired.ok) throw new Error(acquired.error);
    const guard = await manager.protect({ instanceId: acquired.value.id, sessionId: "A" });
    if (!guard.ok) throw new Error(guard.error);
    expect(snapshots.at(-1)?.records[0]?.instance).not.toHaveProperty("validation");
    const stale = structuredClone(snapshots.at(-1)!);
    stale.records[0]!.instance.validation = guard.value;
    const restored = await setup({ store: { load: () => stale, save() {} } });
    const result = await restored.manager.list({ workspaceId: "workspace" });
    expect(result.ok && result.value[0]?.validation).toBeUndefined();
    await manager.releaseAllValidation();
    expect((await manager.stop({ instanceId: acquired.value.id, sessionId: "B" })).ok).toBe(true);
  });
  it("deduplicates owner protection, clamps long durations, and renews only run guards during an active run", async () => {
    vi.useFakeTimers();
    try {
      const { manager, definition } = await setup();
      await manager.save(definition("auth"));
      const acquired = await manager.acquire({ definitionId: "auth", consumerId: "A" });
      if (!acquired.ok) throw new Error(acquired.error);
      const run = await manager.protect({ instanceId: acquired.value.id, sessionId: "A", ttlMs: Infinity });
      expect(run).toMatchObject({ ok: false, code: "invalid-definition" });
      const manual = await manager.protect({ instanceId: acquired.value.id, sessionId: "A", scope: "session", ttlMs: Number.MAX_SAFE_INTEGER });
      if (!manual.ok) throw new Error(manual.error);
      expect(manual.value.expiresAt).toBe(Date.now() + 30 * 60000);
      const first = await manager.protect({ instanceId: acquired.value.id, sessionId: "A" });
      const repeated = await manager.protect({ instanceId: acquired.value.id, sessionId: "A" });
      if (!first.ok || !repeated.ok) throw new Error("protection failed");
      expect(repeated.value.id).toBe(first.value.id);
      await vi.advanceTimersByTimeAsync(1000);
      await manager.renewSessionValidation("A", { runOnly: true });
      await manager.releaseValidation({ id: manual.value.id, sessionId: "A" });
      expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ ok: true, value: [{ validation: { id: first.value.id, expiresAt: Date.now() + 15 * 60000 } }] });
      await manager.releaseValidation({ id: first.value.id, sessionId: "A" });
      expect((await manager.releaseValidation({ id: first.value.id, sessionId: "A" })).ok).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it("automatically expires abandoned protection and frees unused processes without another caller", async () => {
    vi.useFakeTimers();
    try {
      const { manager, definition, stops } = await setup();
      await manager.save(definition("auth"));
      const acquired = await manager.acquire({ definitionId: "auth", consumerId: "A" });
      if (!acquired.ok) throw new Error(acquired.error);
      await manager.protect({ instanceId: acquired.value.id, sessionId: "A", ttlMs: 60000 });
      await manager.releaseConsumer("A");
      expect(stops()).toBe(0);
      await vi.advanceTimersByTimeAsync(60001);
      expect(stops()).toBe(1);
    } finally { vi.useRealTimers(); }
  });
  it("releases crashed service protection and permits a fresh generation", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 98765, output: new EventEmitter() }) as ManagedServiceProcess;
    const { manager, definition } = await setup({ async spawn() { return child; } });
    await manager.save(definition("auth"));
    const acquired = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!acquired.ok) throw new Error(acquired.error);
    await manager.protect({ instanceId: acquired.value.id, sessionId: "A" });
    child.emit("exit", 1);
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ ok: true, value: [{ status: "failed" }] });
    const next = await manager.acquire({ definitionId: "auth", consumerId: "B" });
    if (!next.ok) throw new Error(next.error);
    expect(next.value.validation).toBeUndefined();
    expect((await manager.stop({ instanceId: next.value.id, sessionId: "B" })).ok).toBe(true);
  });
  it("gates explicit verified external control before signaling and preserves guards and consumers across restart", async () => {
    let occupied = true;
    let signals = 0;
    const { manager, definition, starts } = await setup({
      async portAvailable() { return !occupied; },
      async observeExisting() { return occupied ? { pids: [12345], identity: "verified-source-and-birth" } : null; },
      async terminateObserved() { signals++; occupied = false; },
    });
    await manager.save({ ...definition("auth"), ports: [54321] });
    const acquired = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!acquired.ok) throw new Error(acquired.error);
    expect(acquired.value.controllable).toBe(true);
    await manager.acquire({ definitionId: "auth", consumerId: "B" });
    await manager.protect({ instanceId: acquired.value.id, sessionId: "A" });
    expect(await manager.restart({ instanceId: acquired.value.id, sessionId: "B" })).toMatchObject({ ok: false, code: "validation-protected" });
    expect(signals).toBe(0); expect(starts()).toBe(0);
    const replacement = await manager.restart({ instanceId: acquired.value.id, sessionId: "A" });
    expect(replacement).toMatchObject({ ok: true, value: { consumers: ["A", "B"], validation: { ownerSessionId: "A" } } });
    if (!replacement.ok) throw new Error(replacement.error);
    expect(replacement.value.ownership).not.toBe("external");
    expect(signals).toBe(1); expect(starts()).toBe(1);
  });
  it("detaches external services on consumer release and shutdown without invoking explicit controls", async () => {
    let signals = 0;
    const { manager, definition } = await setup({
      async portAvailable() { return false; }, async observeExisting() { return { pids: [12345], identity: "verified-source-and-birth" }; },
      async terminateObserved() { signals++; },
    });
    await manager.save({ ...definition("auth"), ports: [54321] });
    await manager.acquire({ definitionId: "auth", consumerId: "A" });
    await manager.releaseConsumer("A");
    expect(signals).toBe(0);
    await manager.acquire({ definitionId: "auth", consumerId: "B" });
    await manager.shutdown();
    expect(signals).toBe(0);
  });
  it("releases an explicitly stopped external application's root leases from owned dependencies", async () => {
    let externalSignals = 0;
    const { manager, definition, stops } = await setup({
      async portAvailable(port) { return port !== 54321; },
      async observeExisting() { return { pids: [12345], identity: "verified-external-app" }; },
      async terminateObserved() { externalSignals++; },
    });
    await manager.save(definition("auth"));
    await manager.save({ ...definition("console", ["auth"]), ports: [54321] });
    const acquired = await manager.acquire({ definitionId: "console", consumerId: "A" });
    if (!acquired.ok) throw new Error(acquired.error);
    expect(acquired.value.ownership).toBe("external");
    expect((await manager.stop({ instanceId: acquired.value.id, sessionId: "A" })).ok).toBe(true);
    const listed = await manager.list({ workspaceId: "workspace" });
    if (!listed.ok) throw new Error(listed.error);
    expect(listed.value.find(instance => instance.definitionId === "auth")).toMatchObject({ status: "exited", consumers: [] });
    expect(stops()).toBe(1); expect(externalSignals).toBe(1);
  });
  it("keeps owned dependencies alive through explicit external restart and replaces their root leases", async () => {
    let occupied = true;
    const { manager, definition, stops, starts } = await setup({
      async portAvailable(port) { return port !== 54321 || !occupied; },
      async observeExisting() { return { pids: [12345], identity: "verified-external-app" }; },
      async terminateObserved() { occupied = false; },
    });
    await manager.save(definition("auth"));
    await manager.save({ ...definition("console", ["auth"]), ports: [54321] });
    const acquired = await manager.acquire({ definitionId: "console", consumerId: "A" });
    if (!acquired.ok) throw new Error(acquired.error);
    const restarted = await manager.restart({ instanceId: acquired.value.id, sessionId: "A" });
    if (!restarted.ok) throw new Error(restarted.error);
    expect(stops()).toBe(0); expect(starts()).toBe(2);
    await manager.release({ instanceId: restarted.value.id, consumerId: "A" });
    const listed = await manager.list({ workspaceId: "workspace" });
    if (!listed.ok) throw new Error(listed.error);
    expect(listed.value.find(instance => instance.definitionId === "auth")).toMatchObject({ status: "exited", consumers: [] });
    expect(stops()).toBe(2);
  });
  it("preserves a protected dependency when another application's acquisition rolls back", async () => {
    const { manager, definition, stops } = await setup({
      async spawn(def) {
        if (def.id === "broken") throw new Error("broken startup");
        return Object.assign(new EventEmitter(), { pid: 98765, output: new EventEmitter() }) as ManagedServiceProcess;
      },
    });
    for (const def of [definition("auth"), definition("broken"), definition("app", ["auth", "broken"])]) await manager.save(def);
    const acquired = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!acquired.ok) throw new Error(acquired.error);
    await manager.protect({ instanceId: acquired.value.id, sessionId: "A" });
    await manager.releaseConsumer("A");
    expect((await manager.acquire({ definitionId: "app", consumerId: "B" })).ok).toBe(false);
    expect(stops()).toBe(0);
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ ok: true, value: expect.arrayContaining([expect.objectContaining({ id: acquired.value.id, status: "ready", validation: { ownerSessionId: "A", id: expect.any(String), instanceId: acquired.value.id, scope: "run", expiresAt: expect.any(Number) } })]) });
  });
  it("makes concurrent stop/protect requests atomic in both arrival orders", async () => {
    const { manager, definition } = await setup();
    for (const id of ["first", "second"]) await manager.save(definition(id));
    const first = await manager.acquire({ definitionId: "first", consumerId: "A" });
    const second = await manager.acquire({ definitionId: "second", consumerId: "A" });
    if (!first.ok || !second.ok) throw new Error("startup failed");
    const [protection, stopped] = await Promise.all([
      manager.protect({ instanceId: first.value.id, sessionId: "A" }),
      manager.stop({ instanceId: first.value.id, sessionId: "B" }),
    ]);
    expect(protection.ok).toBe(true);
    expect(stopped).toMatchObject({ ok: false, code: "validation-protected" });
    const [stoppedFirst, lateProtection] = await Promise.all([
      manager.stop({ instanceId: second.value.id, sessionId: "B" }),
      manager.protect({ instanceId: second.value.id, sessionId: "A" }),
    ]);
    expect(stoppedFirst.ok).toBe(true);
    expect(lateProtection).toMatchObject({ ok: false, code: "conflict" });
  });
  it("removes crashed-service protection even when descendant cleanup cannot be confirmed", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 98765, output: new EventEmitter() }) as ManagedServiceProcess;
    const { manager, definition } = await setup({ async spawn() { return child; }, async terminate() { throw new Error("cleanup unavailable"); } });
    await manager.save(definition("auth"));
    const acquired = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!acquired.ok) throw new Error(acquired.error);
    await manager.protect({ instanceId: acquired.value.id, sessionId: "A" });
    child.emit("exit", 1);
    const listed = await manager.list({ workspaceId: "workspace" });
    if (!listed.ok) throw new Error(listed.error);
    expect(listed.value[0]?.status).toBe("cleanup-unconfirmed");
    expect(listed.value[0]?.validation).toBeUndefined();
  });
});


describe("managed service safety and persistence", () => {
  it("keeps a direct dependency lease when a sibling application releases", async () => {
    const { manager, definition, stops } = await setup();
    await manager.save(definition("auth")); await manager.save(definition("app", ["auth"]));
    await manager.acquire({ definitionId: "auth", consumerId: "A" });
    const app = await manager.acquire({ definitionId: "app", consumerId: "A" });
    if (!app.ok) throw new Error(app.error);
    await manager.release({ instanceId: app.value.id, consumerId: "A" });
    const list = await manager.list({ workspaceId: "workspace" });
    expect(list.ok && list.value.find(i => i.definitionId === "auth")?.status).toBe("ready");
    expect(stops()).toBe(1);
  });
  it("explicit stop releases its own application dependency leases", async () => {
    const { manager, definition } = await setup();
    await manager.save(definition("auth")); await manager.save(definition("app", ["auth"]));
    const app = await manager.acquire({ definitionId: "app", consumerId: "A" });
    if (!app.ok) throw new Error(app.error);
    await manager.stop({ instanceId: app.value.id });
    const list = await manager.list({ workspaceId: "workspace" });
    expect(list.ok && list.value.find(i => i.definitionId === "auth")?.status).toBe("exited");
  });
  it("keeps recovered PIDs unknown and refuses stale-PID shutdown or reuse", async () => {
    const { manager, definition } = await setup();
    await manager.save(definition("auth"));
    const acquired = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!acquired.ok) throw new Error(acquired.error);
    let signals = 0;
    const restored = await setup({
      store: { load: () => ({ definitions: [definition("auth")], records: [{ instance: acquired.value, leases: { A: ["auth"] } }] }), save() {} },
      async terminate() { signals++; },
    });
    expect(await restored.manager.acquire({ definitionId: "auth", consumerId: "B" })).toMatchObject({ ok: false, code: "conflict" });
    expect(await restored.manager.stop({ instanceId: acquired.value.id })).toMatchObject({ ok: false, code: "conflict" });
    await restored.manager.shutdown(); expect(signals).toBe(0);
  });
  it("bounds a never healthy startup and records its failed terminal state", async () => {
    const { manager, definition, stops } = await setup({ async probe() { return false; } });
    await manager.save({ ...definition("auth"), health: { type: "tcp", port: 34567, timeoutMs: 60, intervalMs: 10 } });
    const start = Date.now();
    expect(await manager.acquire({ definitionId: "auth", consumerId: "A" })).toMatchObject({ ok: false, code: "health-timeout" });
    expect(Date.now() - start).toBeLessThan(1000); expect(stops()).toBe(1);
    const list = await manager.list({ workspaceId: "workspace" });
    expect(list.ok && list.value[0]?.status).toBe("failed");
  });
});

describe("service process transitions", () => {
  it("allows cold Spring Boot startup beyond the old ten-second deadline, including on restart", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    let checks = 0;
    try {
      const { manager, definition } = await setup({ async probe() {
        clock.mockReturnValue(Date.now() + 12_000);
        return ++checks % 3 === 0;
      } });
      await manager.save({ ...definition("api"), command: "mvn spring-boot:run", ports: [8894], health: { type: "tcp", port: 8894, intervalMs: 10 } });
      const started = await manager.acquire({ definitionId: "api", consumerId: "A" });
      if (!started.ok) throw new Error(started.error);
      expect(await manager.restart({ instanceId: started.value.id, sessionId: "A" })).toMatchObject({ ok: true, value: { status: "ready" } });
      expect(checks).toBe(6);
    } finally { clock.mockRestore(); }
  });

  it("exposes live scope snapshots and cancels just the starting generation without waiting for health timeout", async () => {
    let notify!: () => void;
    const probing = new Promise<void>(resolve => { notify = resolve; });
    const { manager, definition, stops } = await setup({ async probe() { notify(); return false; } });
    await manager.save({ ...definition("api"), health: { type: "tcp", port: 8894, timeoutMs: 1500, intervalMs: 1500 } });
    const startup = manager.acquire({ definitionId: "api", consumerId: "A" });
    await probing;
    const start = Date.now();
    expect(await manager.list({ workspaceId: "other" })).toMatchObject({ value: [] });
    expect(await manager.definitions({ workspaceId: "workspace" })).toMatchObject({ value: [{ id: "api" }] });
    const snapshot = await manager.list({ workspaceId: "workspace" });
    if (!snapshot.ok) throw new Error(snapshot.error);
    const entry = snapshot.value[0]!;
    expect(entry.status).toBe("starting");
    expect(await manager.stop({ instanceId: entry.id, sessionId: "B", cancelStartupOnly: true })).toMatchObject({ ok: false, code: "conflict" });
    expect(await manager.stop({ instanceId: entry.id, sessionId: "A", cancelStartupOnly: true })).toMatchObject({ ok: true });
    expect(await startup).toMatchObject({ ok: false, error: expect.stringContaining("取消") });
    expect(Date.now() - start).toBeLessThan(700);
    expect(stops()).toBe(1);
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ value: [{ status: "exited", pids: [], consumers: [] }] });
  });

  it("does not report missing Git metadata as a service failure outside repositories", async () => {
    const { root } = await setup();
    expect(await managedServiceRepositoryVersion(root)).toEqual({});
  });

  it("rejects a stale cancellation and allows only the restarting session to interrupt replacement", async () => {
    let notify!: () => void;
    const probing = new Promise<void>(resolve => { notify = resolve; });
    let warm = true;
    const { manager, definition, stops } = await setup({
      async probe() { if (!warm) notify(); return warm; },
    });
    await manager.save({ ...definition("api"), health: { type: "tcp", port: 8894, timeoutMs: 2500, intervalMs: 2500 } });
    const original = await manager.acquire({ definitionId: "api", consumerId: "A" });
    if (!original.ok) throw new Error(original.error);
    const instanceId = original.value.id;
    expect(await manager.stop({ instanceId, sessionId: "A", cancelStartupOnly: true })).toMatchObject({ ok: false, code: "conflict" });
    expect(stops()).toBe(0);
    warm = false;
    const restart = manager.restart({ instanceId, sessionId: "B" });
    await probing;
    const snapshot = await manager.list({ workspaceId: "workspace" });
    if (!snapshot.ok) throw new Error(snapshot.error);
    const replacement = snapshot.value.find(item => item.status === "starting")!;
    expect(replacement.creatorSessionId).toBe("B");
    const cancel = { instanceId: replacement.id, cancelStartupOnly: true };
    expect(await manager.stop({ ...cancel, sessionId: "A" })).toMatchObject({ ok: false, code: "conflict" });
    expect(await manager.stop({ ...cancel, sessionId: "B" })).toEqual({ ok: true, value: undefined });
    expect(await restart).toMatchObject({ ok: false, error: expect.stringContaining("取消") });
    expect(stops()).toBe(2);
  });

  it("surfaces unverified cancellation cleanup and never signals the same generation twice", async () => {
    let notify!: (id: string) => void;
    const ready = new Promise<string>(resolve => { notify = resolve; });
    const terminate = vi.fn(async () => { throw new Error("still alive"); });
    const { manager, definition } = await setup({
      terminate, async probe() { return false; },
      broadcast(list) { if (list[0]?.status === "starting" && list[0].processId) notify(list[0].id); },
    });
    await manager.save({ ...definition("api"), ports: [8894] });
    const startup = manager.acquire({ definitionId: "api", consumerId: "A" });
    const instanceId = await ready;
    const stopped = manager.stop({ instanceId, sessionId: "A", cancelStartupOnly: true });
    expect(await startup).toMatchObject({ ok: false, code: "cleanup-unconfirmed" });
    expect(await stopped).toMatchObject({ ok: false, code: "cleanup-unconfirmed", error: "still alive" });
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it("does not publish ready if the process exits during listener verification", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 90001, output: new EventEmitter() });
    const { manager, definition, stops } = await setup({
      async spawn() { return child; },
      async verifyPortOwnership() { child.emit("exit", 23); return true; },
    });
    await manager.save({ ...definition("web"), ports: [9010] });
    expect(await manager.acquire({ definitionId: "web", consumerId: "A" })).toMatchObject({
      ok: false, code: "startup-failed", error: expect.stringContaining("23"),
    });
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ value: [{ status: "failed", consumers: [] }] });
    expect(stops()).toBe(1);
  });

  it("keeps stopped generations terminal even when their child events arrive late", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 90001, output: new EventEmitter() });
    const { manager, definition, stops } = await setup({ async spawn() { return child; } });
    await manager.save(definition("web"));
    const first = await manager.acquire({ definitionId: "web", consumerId: "A" });
    if (!first.ok) throw new Error(first.error);
    await manager.stop({ instanceId: first.value.id });
    child.emit("error", new Error("late error")); child.emit("exit", null);
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ value: [{ status: "exited", pids: [] }] });
    expect(stops()).toBe(1);
  });

  it("records a successful one-shot command as exited instead of failed", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 90001, output: new EventEmitter() });
    const { manager, definition } = await setup({ async spawn() { return child; } });
    await manager.save({ ...definition("build"), sourcePolicy: "unknown", trusted: false });
    await manager.acquire({ definitionId: "build", consumerId: "A" });
    child.emit("exit", 0);
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ value: [{ status: "exited", pids: [] }] });
  });

  it("rechecks a transiently unhealthy owned instance and verifies ownership before recovery", async () => {
    vi.useFakeTimers();
    try {
      let healthy = true; let owned = true;
      const { manager, definition, starts } = await setup({
        async probe() { return healthy; }, async verifyPortOwnership() { return owned; },
      });
      await manager.save({ ...definition("web"), ports: [9010] });
      await manager.acquire({ definitionId: "web", consumerId: "A" });
      healthy = false;
      await vi.advanceTimersByTimeAsync(5000);
      expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ value: [{ status: "unhealthy" }] });
      healthy = true; owned = false;
      await vi.advanceTimersByTimeAsync(5000);
      expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ value: [{ status: "unhealthy" }] });
      owned = true;
      await vi.advanceTimersByTimeAsync(5000);
      expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ value: [{ status: "ready", consumers: ["A"] }] });
      expect(starts()).toBe(1);
    } finally { vi.useRealTimers(); }
  });
});

describe("real isolated managed process integration", () => {
  it("cancels a warming child and its wrapper, releases the port and restarts the same recipe", async () => {
    const reserved = createServer();
    await new Promise<void>(resolve => reserved.listen(0, "127.0.0.1", resolve));
    const address = reserved.address();
    if (!address || typeof address === "string") throw new Error("missing port");
    await new Promise<void>(resolve => reserved.close(() => resolve()));
    let notify!: (id: string) => void;
    const warming = new Promise<string>(resolve => { notify = resolve; });
    const { manager, root, definition } = await setup({
      spawn: spawnManagedService, terminate: terminateManagedService, portAvailable: managedServicePortAvailable,
      probe: probeManagedService, verifyPortOwnership: verifyManagedServicePortOwnership,
      broadcast(list) { if (list[0]?.status === "starting" && list[0].output.includes("服务预热")) notify(list[0].id); },
    });
    await writeFile(join(root, "wrapper.cjs"), "require('node:child_process').spawn(process.execPath, ['worker.cjs'], {stdio:'inherit'});");
    await writeFile(join(root, "worker.cjs"), `
      const fs = require('node:fs');
      const cold = !fs.existsSync("warm");
      fs.writeFileSync("warm", "");
      require('node:http').createServer((req,res) => { res.statusCode = cold ? 503 : 200; res.end(); })
        .listen(${address.port}, "127.0.0.1", () => {
          const bytes = Buffer.from("服务预热");
          process.stdout.write(bytes.subarray(0, 2));
          setTimeout(() => process.stdout.write(bytes.subarray(2)), 60);
        });
    `);
    const node = process.platform === "win32" ? `"${process.execPath}"` : "'" + process.execPath.replaceAll("'", "'\\''") + "'";
    const def = { ...definition("api"), command: `${node} wrapper.cjs`, ports: [address.port],
      health: { type: "http" as const, url: `http://127.0.0.1:${address.port}/`, timeoutMs: 7000 } };
    expect((await manager.save(def)).ok).toBe(true);
    const launch = manager.acquire({ definitionId: "api", consumerId: "A" });
    const instanceId = await Promise.race([warming, launch.then(result => { throw new Error(JSON.stringify(result)); })]);
    expect(await manager.stop({ instanceId, sessionId: "workspace:other", cancelStartupOnly: true })).toMatchObject({ ok: false, code: "conflict" });
    expect(await manager.stop({ instanceId, sessionId: "workspace:workspace", cancelStartupOnly: true })).toMatchObject({ ok: true });
    expect(await launch).toMatchObject({ ok: false, error: expect.stringContaining("取消") });
    expect(await managedServicePortAvailable(address.port)).toBe(true);
    const owner = "workspace:workspace";
    const start = () => manager.acquire({ definitionId: "api", consumerId: owner }, "workspace");
    const [started, duplicate] = await Promise.all([start(), start()]);
    if (!started.ok) throw new Error(started.error);
    expect(duplicate).toMatchObject({ ok: true, value: { id: started.value.id } });
    let current = started.value;
    for (let cycle = 0; cycle < 2; cycle++) {
      const control = { instanceId: current.id, sessionId: owner };
      const [restarted, stale] = await Promise.all([manager.restart(control), manager.restart(control)]);
      if (!restarted.ok) throw new Error(restarted.error);
      expect(stale).toMatchObject({ ok: false, code: "conflict" });
      expect(restarted.value.id).not.toBe(current.id);
      expect(await manager.stop(control)).toMatchObject({ ok: true });
      expect(await probeManagedService(def, 500)).toBe(true);
      current = restarted.value;
    }
    const stop = () => manager.stop({ instanceId: current.id, sessionId: owner });
    expect(await Promise.all([stop(), stop()])).toMatchObject([{ ok: true }, { ok: true }]);
    expect(await managedServicePortAvailable(address.port)).toBe(true);
  }, 25000);
  it("reports a startup crash immediately and keeps its diagnostic output available", async () => {
    const { manager, root, definition } = await setup({
      spawn: spawnManagedService, terminate: terminateManagedService, async probe() { return false; },
    });
    await writeFile(join(root, "fail.cjs"), "console.error('fixture-crash'); process.exitCode = 37;");
    const node = process.platform === "win32" ? `"${process.execPath}"` : "'" + process.execPath.replaceAll("'", "'\\''") + "'";
    await manager.save({ ...definition("broken"), command: `${node} fail.cjs`, ports: [9010],
      health: { type: "tcp", port: 9010, timeoutMs: 30000, intervalMs: 15000 } });
    expect(await manager.acquire({ definitionId: "broken", consumerId: "A" })).toMatchObject({
      ok: false, code: "startup-failed", error: expect.stringContaining("37"),
    });
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({
      value: [{ status: "failed", pids: [], output: expect.stringContaining("fixture-crash") }],
    });
  }, 10000);
  it("owns one detached process, retains ongoing logs and stops only after the final session leaves", async () => {
    const { manager, root, definition } = await setup({ spawn: spawnManagedService, terminate: terminateManagedService, portAvailable: managedServicePortAvailable, probe: probeManagedService, verifyPortOwnership: verifyManagedServicePortOwnership });
    const reserved = createServer(); await new Promise<void>(resolve => reserved.listen(0, "127.0.0.1", resolve));
    const address = reserved.address(); if (!address || typeof address === "string") throw new Error("missing port");
    await new Promise<void>(resolve => reserved.close(() => resolve()));
    const fixture = join(root, "server.cjs");
    await writeFile(fixture, `require('node:http').createServer((req,res)=>res.end('ok')).listen(${address.port},'127.0.0.1'); setInterval(()=>console.log('service-log'),40);`);
    const quote = (value: string) => process.platform === "win32" ? `"${value}"` : "'" + value.replaceAll("'", "'\\''") + "'";
    const def = { ...definition("auth"), command: `${quote(process.execPath)} ${quote(fixture)}`, ports: [address.port], health: { type: "tcp" as const, port: address.port, timeoutMs: 6000 } };
    expect((await manager.save(def)).ok).toBe(true);
    const [a, b] = await Promise.all([manager.acquire({ definitionId: "auth", consumerId: "A" }), manager.acquire({ definitionId: "auth", consumerId: "B" })]);
    if (!a.ok || !b.ok) throw new Error(JSON.stringify([a, b]));
    expect(a.value.id).toBe(b.value.id); expect(a.value.processId).not.toBe(process.pid);
    await new Promise(resolve => setTimeout(resolve, 125));
    const logs = await manager.list({ workspaceId: "workspace" }); expect(logs.ok && logs.value[0]?.output).toContain("service-log");
    expect((await manager.release({ instanceId: a.value.id, consumerId: "A" })).ok).toBe(true);
    expect(await probeManagedService(def, 500)).toBe(true);
    expect((await manager.release({ instanceId: a.value.id, consumerId: "B" })).ok).toBe(true);
    expect(await probeManagedService(def, 500)).toBe(false);
    const list = await manager.list({ workspaceId: "workspace" }); expect(list.ok && list.value[0]?.status).toBe("exited");
    const next = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!next.ok) throw new Error(next.error);
    const restarted = await manager.restart({ instanceId: next.value.id, sessionId: "A" });
    if (!restarted.ok) throw new Error(restarted.error);
    expect(restarted.value.id).not.toBe(next.value.id);
    expect(await probeManagedService(def, 500)).toBe(true);
    expect((await manager.stop({ instanceId: restarted.value.id, sessionId: "A" })).ok).toBe(true);
    expect(await probeManagedService(def, 500)).toBe(false);
  }, 15000);
});


describe("service source trust contract", () => {
  it("restarts a writer after source changes without retaining the old generation's claim", async () => {
    const coordinator = new WorkspaceCoordinator();
    const { manager, definition, root } = await setup({ coordinator });
    execFileSync("git", ["init", "-q"], { cwd: root });
    await manager.save({ ...definition("bi"), sourcePolicy: "codegen" });
    const first = await manager.acquire({ definitionId: "bi", consumerId: "A" });
    if (!first.ok) throw new Error(first.error);
    await writeFile(join(root, "generated.txt"), "keep me");
    const result = await manager.restart({ instanceId: first.value.id });
    if (!result.ok) throw new Error(result.error);
    expect(result.value.id).not.toEqual(first.value.id);
    expect(coordinator.hasActiveOperations(`service:${result.value.id}`)).toBe(true);
  });
  it("pins a runtime checkout without taking a source writer claim", async () => {
    const claims: unknown[] = []; const pins: string[] = [];
    const { manager, definition, root } = await setup({ coordinator: {
      async begin(request) { claims.push(request); return "writer"; }, async finish() {},
      async pinCheckout(path) { pins.push(path); }, unpinCheckout() {},
    } });
    await manager.save(definition("runtime"));
    expect((await manager.acquire({ definitionId: "runtime", consumerId: "A" })).ok).toBe(true);
    expect(claims).toEqual([]); expect(pins).toEqual([root]);
  });
  it("takes a codegen checkout claim but untrusted commands hold their whole workspace", async () => {
    const claims: { ownerId: string; workspaceRoot: string; paths?: string[]; kind: string }[] = [];
    const { manager, definition, root } = await setup({ coordinator: {
      async begin(request) { claims.push(request); return "writer"; }, async finish() {}, async pinCheckout() {}, unpinCheckout() {},
    } });
    await manager.save({ ...definition("codegen"), sourcePolicy: "codegen" });
    expect((await manager.acquire({ definitionId: "codegen", consumerId: "A" })).ok).toBe(true);
    expect(claims[0]).toMatchObject({ workspaceRoot: root, paths: [root], kind: "service" });
    expect(claims[0]?.ownerId).toMatch(/^service:/);
    await manager.save({ ...definition("unknown"), trusted: false, sourcePolicy: "runtime" });
    expect((await manager.acquire({ definitionId: "unknown", consumerId: "A" })).ok).toBe(true);
    expect(claims[1]).toMatchObject({ workspaceRoot: root, kind: "command" }); expect(claims[1]).not.toHaveProperty("paths");
    expect(await manager.acquire({ definitionId: "unknown", consumerId: "B" })).toMatchObject({ ok: false, code: "conflict" });
  });
  it("records the branch and HEAD at startup as instance version evidence", async () => {
    const { manager, definition } = await setup({ async repositoryVersion() { return { branch: "feature/auth", head: "a1b2c3", dirty: true }; } });
    await manager.save(definition("auth"));
    const acquired = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    expect(acquired.ok && acquired.value.version).toEqual({ branch: "feature/auth", head: "a1b2c3", dirty: true });
  });
});

describe("instance generations and pinned dependency leases", () => {
  it("retains a keepAlive application's dependency graph until explicit stop", async () => {
    const { manager, definition } = await setup();
    await manager.save(definition("auth")); await manager.save({ ...definition("app", ["auth"]), keepAlive: true });
    const app = await manager.acquire({ definitionId: "app", consumerId: "A" }); if (!app.ok) throw new Error(app.error);
    await manager.release({ instanceId: app.value.id, consumerId: "A" });
    const retained = await manager.list({ workspaceId: "workspace" });
    expect(retained.ok && retained.value.find(i => i.definitionId === "app")?.status).toBe("ready");
    expect(retained.ok && retained.value.find(i => i.definitionId === "auth")?.status).toBe("ready");
    await manager.stop({ instanceId: app.value.id });
    const stopped = await manager.list({ workspaceId: "workspace" });
    expect(stopped.ok && stopped.value.find(i => i.definitionId === "auth")?.status).toBe("exited");
  });
  it("a late release for an exited generation cannot release its replacement", async () => {
    const { manager, definition } = await setup(); await manager.save(definition("auth"));
    const first = await manager.acquire({ definitionId: "auth", consumerId: "A" }); if (!first.ok) throw new Error(first.error);
    await manager.stop({ instanceId: first.value.id });
    const second = await manager.acquire({ definitionId: "auth", consumerId: "A" }); if (!second.ok) throw new Error(second.error);
    expect(second.value.id).not.toBe(first.value.id);
    expect((await manager.release({ instanceId: first.value.id, consumerId: "A" })).ok).toBe(true);
    const list = await manager.list({ workspaceId: "workspace" });
    expect(list.ok && list.value.find(i => i.id === second.value.id)?.status).toBe("ready");
    expect(list.ok && list.value.find(i => i.id === second.value.id)?.consumers).toEqual(["A"]);
  });
  it("acknowledges only recovered instances with free declared ports and never signals old PIDs", async () => {
    const { manager, definition } = await setup(); await manager.save({ ...definition("auth"), ports: [45678] });
    const first = await manager.acquire({ definitionId: "auth", consumerId: "A" }); if (!first.ok) throw new Error(first.error);
    let available = false; let signals = 0; const unpinned: string[] = [];
    const restored = await setup({
      store: { load: () => ({ definitions: [{ ...definition("auth"), ports: [45678] }], records: [{ instance: first.value, leases: { A: [first.value.id] } }] }), save() {} },
      async portAvailable() { return available; }, async terminate() { signals++; },
      coordinator: { async begin() { return "token"; }, async finish() {}, async pinCheckout() {}, unpinCheckout(_path, id) { unpinned.push(id); } },
    });
    expect(await restored.manager.acknowledge({ instanceId: first.value.id })).toMatchObject({ ok: false, code: "port-conflict" });
    expect(unpinned).toEqual([]);
    available = true;
    expect((await restored.manager.acknowledge({ instanceId: first.value.id })).ok).toBe(true);
    expect(unpinned).toEqual([first.value.id]); expect(signals).toBe(0);
    expect((await restored.manager.acquire({ definitionId: "auth", consumerId: "B" })).ok).toBe(true);
  });
});

describe("pinned service process exit", () => {
  it("releases the pinned dependency graph after an unexpected application exit", async () => {
    let application: ManagedServiceProcess | undefined;
    const { manager, definition } = await setup({ async spawn(def) {
      const child = Object.assign(new EventEmitter(), { pid: 99999, output: new EventEmitter() }) as ManagedServiceProcess;
      if (def.id === "app") application = child;
      return child;
    } });
    await manager.save(definition("auth")); await manager.save({ ...definition("app", ["auth"]), keepAlive: true });
    const app = await manager.acquire({ definitionId: "app", consumerId: "A" }); if (!app.ok) throw new Error(app.error);
    await manager.release({ instanceId: app.value.id, consumerId: "A" });
    application!.emit("exit", 1);
    const list = await manager.list({ workspaceId: "workspace" });
    expect(list.ok && list.value.find(i => i.definitionId === "app")?.status).toBe("failed");
    expect(list.ok && list.value.find(i => i.definitionId === "auth")?.status).toBe("exited");
  });
});

describe("bounded application shutdown", () => {
  it("terminates all owned groups in one batch and then releases claims and pins", async () => {
    const batches: number[][] = []; const finished: string[] = []; const unpinned: string[] = [];
    const { manager, definition } = await setup({
      async terminate(pids) { batches.push([...pids]); },
      coordinator: { async begin(request) { return request.ownerId; }, async finish(token) { finished.push(token); }, async pinCheckout() {}, unpinCheckout(_path, id) { unpinned.push(id); } },
    });
    for (let index = 0; index < 12; index++) {
      const id = `service-${index}`; await manager.save({ ...definition(id), sourcePolicy: "codegen", keepAlive: true });
      expect((await manager.acquire({ definitionId: id, consumerId: "A" })).ok).toBe(true);
    }
    expect((await manager.shutdown()).ok).toBe(true);
    expect(batches).toHaveLength(1); expect(new Set(batches[0]).size).toBe(12);
    expect(finished).toHaveLength(12); expect(unpinned).toHaveLength(12);
    const list = await manager.list({ workspaceId: "workspace" });
    expect(list.ok && list.value.every(instance => instance.status === "exited" && !instance.consumers.length)).toBe(true);
  });
  it("retains every affected reservation and claim when batch cleanup cannot be verified", async () => {
    const batches: number[][] = []; const unpinned: string[] = [];
    const { manager, definition } = await setup({
      async terminate(pids) { batches.push([...pids]); throw new Error("process snapshot unavailable"); },
      coordinator: { async begin() { return "writer"; }, async finish() {}, async pinCheckout() {}, unpinCheckout(_path, id) { unpinned.push(id); } },
    });
    await manager.save(definition("a")); await manager.save(definition("b"));
    await manager.acquire({ definitionId: "a", consumerId: "A" }); await manager.acquire({ definitionId: "b", consumerId: "B" });
    expect(await manager.shutdown()).toMatchObject({ ok: false, code: "cleanup-unconfirmed" });
    expect(batches).toHaveLength(1); expect(batches[0]).toHaveLength(2); expect(unpinned).toEqual([]);
    const list = await manager.list({ workspaceId: "workspace" });
    expect(list.ok && list.value.every(instance => instance.status === "cleanup-unconfirmed" && instance.consumers.length === 1)).toBe(true);
  });
  it("interrupts a startup health wait when shutdown is requested", async () => {
    let notifyProbe!: () => void;
    const probing = new Promise<void>(resolve => { notifyProbe = resolve; });
    const { manager, definition } = await setup({ async probe() { notifyProbe(); await new Promise(resolve => setTimeout(resolve, 30)); return false; } });
    await manager.save({ ...definition("slow"), health: { type: "tcp", port: 34567, timeoutMs: 1500, intervalMs: 1000 } });
    const starting = manager.acquire({ definitionId: "slow", consumerId: "A" }); await probing;
    const start = Date.now(); const shutdown = manager.shutdown();
    expect((await starting).ok).toBe(false); expect((await shutdown).ok).toBe(true);
    expect(Date.now() - start).toBeLessThan(500);
  });
});

describe("listening process ownership", () => {
  it("rechecks a transient socket inventory timeout without respawning or accepting a foreign owner", async () => {
    let attempts = 0;
    const { manager, definition, starts } = await setup({ async verifyPortOwnership() {
      if (++attempts % 2) throw Object.assign(new Error("Command failed: lsof"), { killed: true });
      return attempts === 2;
    } });
    await manager.save({ ...definition("auth"), ports: [45678] });
    const first = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!first.ok) throw new Error(first.error);
    expect(starts()).toBe(1);
    expect(attempts).toBe(2);
    expect(await manager.restart({ instanceId: first.value.id, sessionId: "A" })).toMatchObject({ ok: false, code: "port-conflict" });
    expect(attempts).toBe(4);
    expect(starts()).toBe(2);
  });
  it("rejects a foreign listener even when TCP health succeeds", async () => {
    const { manager, definition } = await setup({ async verifyPortOwnership() { return false; } });
    await manager.save({ ...definition("auth"), ports: [45678] });
    expect(await manager.acquire({ definitionId: "auth", consumerId: "A" })).toMatchObject({ ok: false, code: "port-conflict" });
    const list = await manager.list({ workspaceId: "workspace" });
    expect(list.ok && list.value[0]?.status).toBe("failed");
  });
  it("fails closed when listener process ownership cannot be inspected", async () => {
    const { manager, definition } = await setup({ async verifyPortOwnership() { throw new Error("listener probe unavailable"); } });
    await manager.save({ ...definition("auth"), ports: [45678] });
    expect(await manager.acquire({ definitionId: "auth", consumerId: "A" })).toMatchObject({ ok: false, error: "listener probe unavailable" });
  });
  it("rechecks ownership before reusing a previously healthy service", async () => {
    let owned = true;
    const { manager, definition } = await setup({ async verifyPortOwnership() { return owned; } });
    await manager.save({ ...definition("auth"), ports: [45678] });
    expect((await manager.acquire({ definitionId: "auth", consumerId: "A" })).ok).toBe(true);
    owned = false;
    expect(await manager.acquire({ definitionId: "auth", consumerId: "B" })).toMatchObject({ ok: false, code: "port-conflict" });
  });
});

describe("transparent command reuse", () => {
  it("matches a trusted exact saved command in its canonical cwd and retains it after sessions release", async () => {
    const { manager, definition, root, starts, stops } = await setup();
    await manager.save(definition("auth"));
    const request = { command: "node server.js", cwd: join(root, "."), consumerId: "A", sessionId: "A", workspaceId: "workspace" };
    const first = await manager.tryAcquireCommand(request); if (!first?.ok) throw new Error(JSON.stringify(first));
    await manager.releaseConsumer("A");
    const second = await manager.tryAcquireCommand({ ...request, consumerId: "B", sessionId: "B" });
    expect(second?.ok && second.value.id).toBe(first.value.id);
    expect(starts()).toBe(1); expect(stops()).toBe(0);
    expect(await manager.tryAcquireCommand({ ...request, command: "node server.js --other" })).toBeNull();
    expect(await manager.tryAcquireCommand({ ...request, workspaceId: "foreign" })).toBeNull();
    await manager.stop({ instanceId: first.value.id }); expect(stops()).toBe(1);
  });
});

describe("manual service restart", () => {
  it.each(["spawn", "probe"])("cleans up sole-consumer dependencies when replacement %s fails", async (failure) => {
    let restarting = false; let pid = 98700;
    const unpinCheckout = vi.fn();
    const { manager, definition } = await setup({
      coordinator: { async begin() { return "token"; }, async finish() {}, async pinCheckout() {}, unpinCheckout },
      async spawn(def) {
        if (restarting && def.id === "app" && failure === "spawn") throw new Error("replacement spawn failed");
        return Object.assign(new EventEmitter(), { pid: ++pid, output: new EventEmitter() }) as ManagedServiceProcess;
      },
      async probe(def) { return !(restarting && def.id === "app" && failure === "probe"); },
    });
    await manager.save(definition("db"));
    await manager.save({ ...definition("app", ["db"]), health: { type: "http", url: "http://localhost:54321", timeoutMs: 50, intervalMs: 10 } });
    const app = await manager.acquire({ definitionId: "app", consumerId: "A" });
    if (!app.ok) throw new Error(app.error);
    await manager.protect({ instanceId: app.value.id, sessionId: "A" });
    restarting = true;
    expect(await manager.restart({ instanceId: app.value.id, sessionId: "A" })).toMatchObject({ ok: false, code: failure === "spawn" ? "startup-failed" : "health-timeout" });
    const listed = await manager.list({ workspaceId: "workspace" });
    if (!listed.ok) throw new Error(listed.error);
    const db = listed.value.find(instance => instance.definitionId === "db");
    expect(db).toMatchObject({ status: "exited", consumers: [], pids: [] });
    expect(db?.validation).toBeUndefined();
    expect(unpinCheckout).toHaveBeenCalledWith(db?.repositoryPath, db?.id);
  });
  it("preserves independent consumers, keep-alive leases and validation guards when replacement startup fails", async () => {
    let restarting = false; let pid = 98700;
    const { manager, definition } = await setup({ async spawn(def) {
      if (restarting && def.id === "app") throw new Error("replacement spawn failed");
      return Object.assign(new EventEmitter(), { pid: ++pid, output: new EventEmitter() }) as ManagedServiceProcess;
    } });
    for (const def of [definition("shared"), { ...definition("keep"), keepAlive: true }, definition("guarded"), definition("unrelated"), definition("app", ["shared", "keep", "guarded"])]) await manager.save(def);
    await manager.acquire({ definitionId: "shared", consumerId: "B" });
    const app = await manager.acquire({ definitionId: "app", consumerId: "A" });
    if (!app.ok) throw new Error(app.error);
    const listed = await manager.list({ workspaceId: "workspace" });
    if (!listed.ok) throw new Error(listed.error);
    const guarded = listed.value.find(instance => instance.definitionId === "guarded")!;
    await manager.protect({ instanceId: guarded.id, sessionId: "A", scope: "session" });
    await manager.acquire({ definitionId: "unrelated", consumerId: "C" });
    restarting = true;
    expect(await manager.restart({ instanceId: app.value.id, sessionId: "A" })).toMatchObject({ ok: false, code: "startup-failed" });
    const after = await manager.list({ workspaceId: "workspace" });
    if (!after.ok) throw new Error(after.error);
    for (const id of ["shared", "keep", "guarded", "unrelated"]) expect(after.value.find(instance => instance.definitionId === id)?.status).toBe("ready");
    expect(after.value.find(instance => instance.definitionId === "shared")?.consumers).toEqual(["B"]);
    expect(after.value.find(instance => instance.definitionId === "guarded")?.validation?.ownerSessionId).toBe("A");
  });
  it("cleans dependencies newly created during a failed restart of an unhealthy application", async () => {
    let restarting = false; let pid = 98700;
    const { manager, definition, stops } = await setup({ async spawn(def) {
      if (restarting && def.id === "app") throw new Error("replacement spawn failed");
      return Object.assign(new EventEmitter(), { pid: ++pid, output: new EventEmitter() }) as ManagedServiceProcess;
    } });
    await manager.save(definition("db")); await manager.save(definition("app", ["db"]));
    const app = await manager.acquire({ definitionId: "app", consumerId: "A" });
    if (!app.ok) throw new Error(app.error);
    const before = await manager.list({ workspaceId: "workspace" });
    if (!before.ok) throw new Error(before.error);
    const db = before.value.find(instance => instance.definitionId === "db")!;
    await manager.stop({ instanceId: db.id });
    restarting = true;
    expect(await manager.restart({ instanceId: app.value.id })).toMatchObject({ ok: false, code: "startup-failed" });
    const after = await manager.list({ workspaceId: "workspace" });
    if (!after.ok) throw new Error(after.error);
    const replacementDb = after.value.find(instance => instance.definitionId === "db" && instance.id !== db.id);
    expect(replacementDb).toMatchObject({ status: "exited", consumers: [], pids: [] });
    expect(stops()).toBe(3);
  });
  it("propagates replacement application leases to newly recreated dependencies and releases them with the application", async () => {
    const { manager, definition } = await setup();
    await manager.save(definition("db")); await manager.save(definition("app", ["db"]));
    const app = await manager.acquire({ definitionId: "app", consumerId: "A" });
    if (!app.ok) throw new Error(app.error);
    await manager.acquire({ definitionId: "app", consumerId: "B" });
    const before = await manager.list({ workspaceId: "workspace" });
    if (!before.ok) throw new Error(before.error);
    const oldDb = before.value.find(instance => instance.definitionId === "db")!;
    await manager.stop({ instanceId: oldDb.id });
    const restarted = await manager.restart({ instanceId: app.value.id });
    if (!restarted.ok) throw new Error(restarted.error);
    const listed = await manager.list({ workspaceId: "workspace" });
    if (!listed.ok) throw new Error(listed.error);
    const db = listed.value.find(instance => instance.definitionId === "db" && instance.id !== oldDb.id);
    expect(db).toMatchObject({ status: "ready", consumers: ["A", "B"] });
    await manager.release({ instanceId: restarted.value.id, consumerId: "A" });
    const shared = await manager.list({ workspaceId: "workspace" });
    if (!shared.ok) throw new Error(shared.error);
    expect(shared.value.find(instance => instance.id === db?.id)).toMatchObject({ status: "ready", consumers: ["B"] });
    await manager.release({ instanceId: restarted.value.id, consumerId: "B" });
    const released = await manager.list({ workspaceId: "workspace" });
    if (!released.ok) throw new Error(released.error);
    expect(released.value.find(instance => instance.id === db?.id)).toMatchObject({ status: "exited", consumers: [] });
  });
  it("restores a recreated dependency's configured keep-alive lease independently of application consumers", async () => {
    const { manager, definition } = await setup();
    await manager.save({ ...definition("db"), keepAlive: true }); await manager.save(definition("app", ["db"]));
    const app = await manager.acquire({ definitionId: "app", consumerId: "A" });
    if (!app.ok) throw new Error(app.error);
    const before = await manager.list({ workspaceId: "workspace" });
    if (!before.ok) throw new Error(before.error);
    const oldDb = before.value.find(instance => instance.definitionId === "db")!;
    await manager.stop({ instanceId: oldDb.id });
    const restarted = await manager.restart({ instanceId: app.value.id });
    if (!restarted.ok) throw new Error(restarted.error);
    await manager.release({ instanceId: restarted.value.id, consumerId: "A" });
    const listed = await manager.list({ workspaceId: "workspace" });
    if (!listed.ok) throw new Error(listed.error);
    const db = listed.value.find(instance => instance.definitionId === "db" && instance.id !== oldDb.id)!;
    expect(db).toMatchObject({ status: "ready", consumers: [`keepalive:${db.id}`] });
  });
  it("restarts only the selected auth instance while preserving both applications and their leases", async () => {
    const { manager, definition, starts, stops } = await setup();
    await manager.save(definition("auth"));
    await manager.save(definition("console", ["auth"]));
    await manager.save(definition("conductor", ["auth"]));
    const consoleApp = await manager.acquire({ definitionId: "console", consumerId: "A" });
    const conductorApp = await manager.acquire({ definitionId: "conductor", consumerId: "B" });
    const before = await manager.list({ workspaceId: "workspace" });
    if (!before.ok || !consoleApp.ok || !conductorApp.ok) throw new Error("start failed");
    const auth = before.value.find(instance => instance.definitionId === "auth")!;
    const restarted = await manager.restart({ instanceId: auth.id });
    if (!restarted.ok) throw new Error(restarted.error);
    expect(restarted.value.id).not.toBe(auth.id);
    expect(restarted.value.consumers).toEqual(["A", "B"]);
    expect(starts()).toBe(4); expect(stops()).toBe(1);
    await manager.release({ instanceId: consoleApp.value.id, consumerId: "A" });
    const afterRelease = await manager.list({ workspaceId: "workspace" });
    expect(afterRelease.ok && afterRelease.value.find(instance => instance.id === restarted.value.id)?.consumers).toEqual(["B"]);
    expect(afterRelease.ok && afterRelease.value.find(instance => instance.id === restarted.value.id)?.status).toBe("ready");
  });
});

it("restores an application's dependency leases when the application itself is restarted", async () => {
  const { manager, definition, starts, stops } = await setup();
  await manager.save(definition("auth")); await manager.save(definition("app", ["auth"]));
  const first = await manager.acquire({ definitionId: "app", consumerId: "A" }); if (!first.ok) throw new Error(first.error);
  const restarted = await manager.restart({ instanceId: first.value.id }); if (!restarted.ok) throw new Error(restarted.error);
  expect(starts()).toBe(3); expect(stops()).toBe(1);
  const listed = await manager.list({ workspaceId: "workspace" });
  expect(listed.ok && listed.value.find(instance => instance.definitionId === "auth")?.consumers).toEqual(["A"]);
  await manager.release({ instanceId: first.value.id, consumerId: "A" });
  expect(stops()).toBe(1);
  await manager.release({ instanceId: restarted.value.id, consumerId: "A" });
  expect(stops()).toBe(3);
});

it("refuses to spawn a restart replacement until termination is verified", async () => {
  const { manager, definition, starts } = await setup({ async terminate() { throw new Error("identity unavailable"); } });
  await manager.save(definition("auth"));
  const first = await manager.acquire({ definitionId: "auth", consumerId: "A" }); if (!first.ok) throw new Error(first.error);
  expect(await manager.restart({ instanceId: first.value.id })).toMatchObject({ ok: false, code: "cleanup-unconfirmed" });
  expect(starts()).toBe(1);
});

it("rechecks application health when an explicitly stopped dependency is restarted", async () => {
  const { manager, definition } = await setup();
  await manager.save(definition("auth")); await manager.save(definition("app", ["auth"]));
  await manager.acquire({ definitionId: "app", consumerId: "A" });
  const before = await manager.list({ workspaceId: "workspace" }); if (!before.ok) throw new Error(before.error);
  const auth = before.value.find(instance => instance.definitionId === "auth")!;
  await manager.stop({ instanceId: auth.id });
  const stopped = await manager.list({ workspaceId: "workspace" });
  expect(stopped.ok && stopped.value.find(instance => instance.definitionId === "app")?.status).toBe("unhealthy");
  expect((await manager.restart({ instanceId: auth.id })).ok).toBe(true);
  const restarted = await manager.list({ workspaceId: "workspace" });
  expect(restarted.ok && restarted.value.find(instance => instance.definitionId === "app")?.status).toBe("ready");
  expect(restarted.ok && restarted.value.find(instance => instance.definitionId === "auth" && instance.status === "ready")?.consumers).toEqual(["A"]);
});

describe("observed external services", () => {
  it("shares trusted running auth between A/B without spawn or termination and rejects manual lifecycle actions", async () => {
    const observed = { pids: [12345], identity: "same-start-and-source" };
    const { manager, definition, starts, stops } = await setup({ async portAvailable() { return false; }, async observeExisting() { return observed; } });
    await manager.save({ ...definition("auth"), ports: [54321] });
    const a = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!a.ok) throw new Error(a.error);
    const b = await manager.acquire({ definitionId: "auth", consumerId: "B" });
    expect(b).toMatchObject({ ok: true, value: { id: a.value.id, ownership: "external", pids: [12345], consumers: ["A", "B"] } });
    expect(await manager.stop({ instanceId: a.value.id })).toMatchObject({ ok: false, code: "conflict" });
    expect(await manager.restart({ instanceId: a.value.id })).toMatchObject({ ok: false, code: "conflict" });
    await manager.release({ instanceId: a.value.id, consumerId: "A" });
    await manager.shutdown();
    expect(starts()).toBe(0); expect(stops()).toBe(0);
  });
  it("does not borrow health from an unrelated listener or adopt non-runtime recipes", async () => {
    let observations = 0;
    const { manager, definition, starts, stops } = await setup({ async portAvailable() { return false; }, async observeExisting() { observations++; return null; } });
    await manager.save({ ...definition("foreign"), ports: [54321] });
    expect(await manager.acquire({ definitionId: "foreign", consumerId: "A" })).toMatchObject({ ok: false, code: "port-conflict" });
    await manager.save({ ...definition("codegen"), sourcePolicy: "codegen", ports: [54322] });
    expect(await manager.acquire({ definitionId: "codegen", consumerId: "A" })).toMatchObject({ ok: false, code: "port-conflict" });
    expect(observations).toBe(1); expect(starts()).toBe(0); expect(stops()).toBe(0);
  });
  it("rejects reuse when observed process/source identity changes and detaches safely on final release", async () => {
    let identity: string | null = "original";
    const { manager, definition, stops } = await setup({ async portAvailable() { return false; }, async observeExisting() { return identity ? { pids: [12345], identity } : null; } });
    await manager.save({ ...definition("auth"), ports: [54321] });
    const a = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!a.ok) throw new Error(a.error);
    identity = null;
    expect(await manager.acquire({ definitionId: "auth", consumerId: "B" })).toMatchObject({ ok: false, code: "port-conflict" });
    expect((await manager.release({ instanceId: a.value.id, consumerId: "A" })).ok).toBe(true);
    expect(stops()).toBe(0);
  });
});

it.skipIf(process.platform === "win32")("observes a real external listener by cwd, shares A/B auth and leaves its PID alive after release/shutdown", async () => {
  const { manager, root, definition, starts, stops } = await setup({ portAvailable: managedServicePortAvailable, probe: probeManagedService, observeExisting: observeExistingManagedService });
  await writeFile(join(root, "server.js"), "const s=require('node:net').createServer(c=>c.end());s.listen(0,'127.0.0.1',()=>console.log(s.address().port))");
  const server = spawn(process.execPath, [join(root, "server.js")], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const data = await once(server.stdout, "data"); const port = Number(String(data[0]).trim());
    expect(Number.isInteger(port) && port > 0).toBe(true);
    await manager.save({ ...definition("auth"), ports: [port] });
    const a = await manager.acquire({ definitionId: "auth", consumerId: "A" });
    if (!a.ok) throw new Error(a.error);
    expect(a.value).toMatchObject({ ownership: "external", pids: [server.pid] });
    await writeFile(join(root, "wrong-server.js"), "// Different script, same canonical directory.");
    expect(await observeExistingManagedService({ ...definition("wrong"), command: "node wrong-server.js", ports: [port] })).toBeNull();
    const b = await manager.acquire({ definitionId: "auth", consumerId: "B" });
    expect(b).toMatchObject({ ok: true, value: { id: a.value.id, consumers: ["A", "B"] } });
    // A valid listener from another cwd still cannot be borrowed by a recipe.
    const foreign = { ...definition("foreign"), repositoryPath: process.cwd(), cwd: process.cwd(), ports: [port] };
    expect(await observeExistingManagedService(foreign)).toBeNull();
    await manager.release({ instanceId: a.value.id, consumerId: "A" });
    await manager.release({ instanceId: a.value.id, consumerId: "B" });
    expect(await probeManagedService({ ...definition("auth"), ports: [port] }, 300)).toBe(true);
    const again = await manager.acquire({ definitionId: "auth", consumerId: "B" });
    expect(again).toMatchObject({ ok: true, value: { ownership: "external", pids: [server.pid] } });
    await manager.shutdown();
    process.kill(server.pid!, 0);
    expect(server.exitCode).toBeNull(); expect(starts()).toBe(0); expect(stops()).toBe(0);
  } finally {
    const exited = once(server, "exit"); server.kill(); await exited;
  }
}, 10000);

it("revalidates persisted external observations on application recovery without claiming PID ownership", async () => {
  const { manager, definition } = await setup({ async portAvailable() { return false; }, async observeExisting() { return { pids: [12345], identity: "original" }; } });
  await manager.save({ ...definition("auth"), ports: [54321] });
  const a = await manager.acquire({ definitionId: "auth", consumerId: "A" }); if (!a.ok) throw new Error(a.error);
  const savedDefinitions = await manager.definitions({ workspaceId: "workspace" }); if (!savedDefinitions.ok) throw new Error(savedDefinitions.error);
  const restored = await setup({
    store: { load: () => ({ definitions: savedDefinitions.value, records: [{ instance: a.value, leases: { A: [a.value.id] } }] }), save() {} },
    async portAvailable() { return false; }, async observeExisting() { return { pids: [12345], identity: "revalidated-current-birth-and-source" }; },
  });
  expect(await restored.manager.acquire({ definitionId: "auth", consumerId: "B" })).toMatchObject({ ok: true, value: { id: a.value.id, ownership: "external", consumers: ["A", "B"] } });
  await restored.manager.shutdown(); expect(restored.stops()).toBe(0); expect(restored.starts()).toBe(0);
});

it("keeps a missing external checkout unverified without blocking unrelated service launches", async () => {
  const initial = await setup({
    async portAvailable() { return false; }, async observeExisting() { return { pids: [12345], identity: "original" }; },
  });
  await initial.manager.save({ ...initial.definition("external"), ports: [54321] });
  const first = await initial.manager.acquire({ definitionId: "external", consumerId: "A" });
  const definitions = await initial.manager.definitions({ workspaceId: "workspace" });
  if (!first.ok || !definitions.ok) throw new Error("fixture failed");
  const missing = { ...definitions.value[0]!, cwd: join(initial.root, "no-longer-present") };
  const restored = await setup({
    store: { load: () => ({ definitions: [missing], records: [{ instance: first.value, leases: {} }] }), save() {} },
  });
  await restored.manager.save(restored.definition("other"));
  expect(await restored.manager.acquire({ definitionId: "other", consumerId: "B" })).toMatchObject({ ok: true });
  expect(await restored.manager.list({ workspaceId: "workspace" })).toMatchObject({
    value: [{ status: "unknown", controllable: false }, { status: "ready" }],
  });
});

it("monitors external source identity without signaling a changed listener", async () => {
  vi.useFakeTimers();
  try {
    let identity: string | null = "original";
    const { manager, definition, stops } = await setup({ async portAvailable() { return false; }, async observeExisting() { return identity ? { pids: [12345], identity } : null; } });
    await manager.save({ ...definition("auth"), ports: [54321] });
    expect((await manager.acquire({ definitionId: "auth", consumerId: "A" })).ok).toBe(true);
    identity = null;
    await vi.advanceTimersByTimeAsync(5000);
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ ok: true, value: [{ ownership: "external", status: "unhealthy" }] });
    await manager.shutdown(); expect(stops()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("re-observes unhealthy external listeners and keeps leases when a verified replacement appears", async () => {
  let current: { pids: number[]; identity: string } | null = { pids: [12345], identity: "original" };
  const { manager, definition, starts, stops } = await setup({ async portAvailable() { return false; }, async observeExisting() { return current; } });
  await manager.save({ ...definition("auth"), ports: [54321], keepAlive: true });
  const a = await manager.acquire({ definitionId: "auth", consumerId: "A" }); if (!a.ok) throw new Error(a.error);
  current = null;
  expect((await manager.acquire({ definitionId: "auth", consumerId: "B" })).ok).toBe(false);
  current = { pids: [23456], identity: "verified-replacement" };
  expect(await manager.acquire({ definitionId: "auth", consumerId: "B" })).toMatchObject({ ok: true, value: { id: a.value.id, pids: [23456], status: "ready" } });
  expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ ok: true, value: [{ consumers: expect.arrayContaining(["A", "B"]) }] });
  expect(starts()).toBe(0); expect(stops()).toBe(0);
});

it("recovers a transient external inspection failure in the health monitor", async () => {
  vi.useFakeTimers();
  try {
    let visible = true;
    const { manager, definition, stops } = await setup({ async portAvailable() { return false; }, async observeExisting() { return visible ? { pids: [12345], identity: "original" } : null; } });
    await manager.save({ ...definition("auth"), ports: [54321], keepAlive: true });
    await manager.acquire({ definitionId: "auth", consumerId: "A" });
    visible = false; await vi.advanceTimersByTimeAsync(5000);
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ ok: true, value: [{ status: "unhealthy" }] });
    visible = true; await vi.advanceTimersByTimeAsync(5000);
    expect(await manager.list({ workspaceId: "workspace" })).toMatchObject({ ok: true, value: [{ status: "ready" }] });
    expect(stops()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("starts recovery monitoring before a transient startup inspection failure and monitors later replacement PIDs", async () => {
  const { manager, definition } = await setup({ async portAvailable() { return false; }, async observeExisting() { return { pids: [12345], identity: "original" }; } });
  await manager.save({ ...definition("auth"), ports: [54321] });
  const a = await manager.acquire({ definitionId: "auth", consumerId: "A" }); if (!a.ok) throw new Error(a.error);
  const definitions = await manager.definitions({ workspaceId: "workspace" }); if (!definitions.ok) throw new Error(definitions.error);
  vi.useFakeTimers();
  try {
    let observed: { pids: number[]; identity: string } | null = null;
    const restored = await setup({ store: { load: () => ({ definitions: definitions.value, records: [{ instance: a.value, leases: { A: [a.value.id] } }] }), save() {} }, async observeExisting() { return observed; } });
    expect(await restored.manager.list({ workspaceId: "workspace" })).toMatchObject({ ok: true, value: [{ status: "unknown" }] });
    observed = { pids: [12345], identity: "original" };
    expect(await restored.manager.acquire({ definitionId: "auth", consumerId: "B" })).toMatchObject({ ok: true, value: { id: a.value.id, status: "ready" } });
    observed = { pids: [23456], identity: "verified-replacement" };
    await vi.advanceTimersByTimeAsync(5000);
    expect(await restored.manager.list({ workspaceId: "workspace" })).toMatchObject({ ok: true, value: [{ pids: [23456], status: "ready" }] });
    expect(restored.starts()).toBe(0); expect(restored.stops()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("reactivates one persisted external record after graceful shutdown with stable ID and fresh source validation", async () => {
  const observed = { pids: [12345], identity: "verified-application" };
  const { manager, definition } = await setup({ async portAvailable() { return false; }, async observeExisting() { return observed; } });
  await manager.save({ ...definition("auth"), ports: [54321] });
  const first = await manager.acquire({ definitionId: "auth", consumerId: "A" }); if (!first.ok) throw new Error(first.error);
  await manager.shutdown();
  const definitions = await manager.definitions({ workspaceId: "workspace" }); if (!definitions.ok) throw new Error(definitions.error);
  const records = await manager.list({ workspaceId: "workspace" }); if (!records.ok) throw new Error(records.error);
  let matches = true;
  const restored = await setup({
    store: { load: () => ({ definitions: definitions.value, records: records.value.map(instance => ({ instance, leases: {} })) }), save() {} },
    async portAvailable() { return false; }, async observeExisting() { return matches ? observed : null; },
  });
  matches = false;
  expect(await restored.manager.acquire({ definitionId: "auth", consumerId: "A" })).toMatchObject({ ok: false, code: "port-conflict" });
  matches = true;
  const a = await restored.manager.acquire({ definitionId: "auth", consumerId: "A" });
  const b = await restored.manager.acquire({ definitionId: "auth", consumerId: "B" });
  expect(a).toMatchObject({ ok: true, value: { id: first.value.id, status: "ready", pids: [12345] } });
  expect(b).toMatchObject({ ok: true, value: { id: first.value.id, consumers: ["A", "B"] } });
  expect(await restored.manager.list({ workspaceId: "workspace" })).toMatchObject({ ok: true, value: [expect.objectContaining({ id: first.value.id })] });
  expect(restored.starts()).toBe(0); expect(restored.stops()).toBe(0);
});

it("starts an owned new generation when a detached external service's declared ports are free", async () => {
  const { manager, definition } = await setup({ async portAvailable() { return false; }, async observeExisting() { return { pids: [12345], identity: "original" }; } });
  await manager.save({ ...definition("auth"), ports: [54321] });
  const external = await manager.acquire({ definitionId: "auth", consumerId: "A" }); if (!external.ok) throw new Error(external.error);
  await manager.shutdown();
  const definitions = await manager.definitions({ workspaceId: "workspace" }); if (!definitions.ok) throw new Error(definitions.error);
  const records = await manager.list({ workspaceId: "workspace" }); if (!records.ok) throw new Error(records.error);
  let observations = 0;
  const restored = await setup({ store: { load: () => ({ definitions: definitions.value, records: records.value.map(instance => ({ instance, leases: {} })) }), save() {} }, async observeExisting() { observations++; return null; } });
  const owned = await restored.manager.acquire({ definitionId: "auth", consumerId: "B" }); if (!owned.ok) throw new Error(owned.error);
  expect(owned.value.id).not.toBe(external.value.id); expect(owned.value.ownership).not.toBe("external");
  expect(restored.starts()).toBe(1); expect(observations).toBe(0);
});

it.skipIf(process.platform === "win32")("keeps a real external listener's single record and ID across graceful shutdown and a new manager", async () => {
  const { manager, root, definition, starts, stops } = await setup({ portAvailable: managedServicePortAvailable, probe: probeManagedService, observeExisting: observeExistingManagedService });
  await writeFile(join(root, "server.js"), "const s=require('node:net').createServer(c=>c.end());s.listen(0,'127.0.0.1',()=>console.log(s.address().port))");
  const server = spawn(process.execPath, [join(root, "server.js")], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const data = await once(server.stdout, "data"); const port = Number(String(data[0]).trim());
    await manager.save({ ...definition("auth"), ports: [port] });
    const original = await manager.acquire({ definitionId: "auth", consumerId: "A" }); if (!original.ok) throw new Error(original.error);
    await manager.shutdown();
    const definitions = await manager.definitions({ workspaceId: "workspace" }); if (!definitions.ok) throw new Error(definitions.error);
    const records = await manager.list({ workspaceId: "workspace" }); if (!records.ok) throw new Error(records.error);
    const restored = await setup({
      store: { load: () => ({ definitions: definitions.value, records: records.value.map(instance => ({ instance, leases: {} })) }), save() {} },
      portAvailable: managedServicePortAvailable, probe: probeManagedService, observeExisting: observeExistingManagedService,
    });
    for (const consumerId of ["A", "B"]) {
      expect(await restored.manager.acquire({ definitionId: "auth", consumerId })).toMatchObject({ ok: true, value: { id: original.value.id, ownership: "external", pids: [server.pid], status: "ready" } });
    }
    const listed = await restored.manager.list({ workspaceId: "workspace" });
    expect(listed).toMatchObject({ ok: true, value: [{ id: original.value.id, consumers: ["A", "B"] }] });
    if (!listed.ok) throw new Error(listed.error);
    expect(listed.value[0]).not.toHaveProperty("stoppedAt");
    await restored.manager.shutdown(); process.kill(server.pid!, 0);
    expect(server.exitCode).toBeNull(); expect(starts()).toBe(0); expect(stops()).toBe(0); expect(restored.starts()).toBe(0); expect(restored.stops()).toBe(0);
  } finally { const exited = once(server, "exit"); server.kill(); await exited; }
}, 10000);
describe("parallel startup reservations", () => {
  it("keeps scripts usable while a peer awaits input, preserving ports and sharing a ready dependency", async () => {
    const ready = new Set(["db", "web"]);
    const { manager, definition, starts, stops } = await setup({ probe: async def => ready.has(def.id) });
    const panel = "workspace:workspace";
    const launch = (definitionId: string) => manager.acquire({ definitionId, consumerId: panel }, "workspace");
    const list = async () => {
      const result = await manager.list({ workspaceId: "workspace" });
      if (!result.ok) throw new Error(result.error);
      return result.value;
    };
    await manager.save(definition("db"));
    await manager.save({ ...definition("menu", ["db"]), ports: [9801] });
    const slow = launch("menu");
    await vi.waitFor(async () => expect((await list()).find(i => i.definitionId === "menu")?.status).toBe("starting"));
    const menu = (await list()).find(i => i.definitionId === "menu")!;
    await manager.save({ ...definition("conflict"), ports: [9801] });
    expect(await launch("conflict")).toMatchObject({ ok: false, code: "port-conflict" });
    await manager.save({ ...definition("web", ["db"]), ports: [9802] });
    const web = await launch("web");
    if (!web.ok) throw new Error(web.error);
    expect(starts()).toBe(3);
    expect((await list()).find(i => i.id === menu.id)?.status).toBe("starting");
    expect(await manager.stop({ instanceId: menu.id, sessionId: panel, cancelStartupOnly: true })).toMatchObject({ ok: true });
    expect(await slow).toMatchObject({ ok: false, code: "cancelled" });
    expect(stops()).toBe(1);
    expect((await list()).filter(i => i.status === "ready").map(i => i.definitionId)).toEqual(["db", "web"]);
    await manager.stop({ instanceId: web.value.id, sessionId: panel });
    expect(stops()).toBe(3);
  });

  it("cancels a warming replacement by ID while another launch awaits input and a third service starts", async () => {
    const ready = new Set(["one", "three"]);
    const { manager, definition, stops } = await setup({ probe: async def => ready.has(def.id) });
    const launch = (definitionId: string) => manager.acquire({ definitionId, consumerId: "A" });
    for (const id of ["one", "two", "three"]) await manager.save(definition(id));
    const first = await launch("one");
    if (!first.ok) throw new Error(first.error);
    ready.delete("one");
    const replacement = manager.restart({ instanceId: first.value.id, sessionId: "A" });
    const second = launch("two");
    const starting = async () => {
      const listed = await manager.list({ workspaceId: "workspace" });
      return listed.ok ? listed.value.filter(i => i.status === "starting") : [];
    };
    await vi.waitFor(async () => expect(await starting()).toHaveLength(2));
    const warming = await starting();
    const one = warming.find(i => i.definitionId === "one")!;
    const two = warming.find(i => i.definitionId === "two")!;
    expect(await launch("three")).toMatchObject({ ok: true });
    expect(await manager.stop({ instanceId: one.id, sessionId: "A", cancelStartupOnly: true })).toMatchObject({ ok: true });
    expect(await replacement).toMatchObject({ ok: false, code: "cancelled" });
    expect((await starting()).map(i => i.id)).toEqual([two.id]);
    expect(stops()).toBe(2);
    ready.add("two");
    expect(await second).toMatchObject({ ok: true, value: { id: two.id, status: "ready" } });
  });

  it("joins overlapping dependencies one node at a time even when requested in reverse order", async () => {
    const ready = new Set(["a", "b"]);
    const { manager, definition, starts } = await setup({ probe: async def => ready.has(def.id) });
    for (const def of [definition("x"), definition("y"), definition("a", ["x", "y"]), definition("b", ["y", "x"])]) await manager.save(def);
    const a = manager.acquire({ definitionId: "a", consumerId: "A" });
    const b = manager.acquire({ definitionId: "b", consumerId: "B" });
    await vi.waitFor(() => expect(starts()).toBe(2));
    ready.add("x");
    await vi.waitFor(async () => {
      const state = await manager.list({ workspaceId: "workspace" });
      expect(state.ok && state.value.find(i => i.definitionId === "x")?.status).toBe("ready");
    });
    ready.add("y");
    expect(await Promise.all([a, b])).toMatchObject([{ ok: true }, { ok: true }]);
    expect(starts()).toBe(4);
    await manager.releaseConsumer("A");
    const list = await manager.list({ workspaceId: "workspace" });
    expect(list.ok && list.value.filter(i => i.status === "ready").map(i => i.definitionId).sort()).toEqual(["b", "x", "y"]);
  });

  it("does not overwrite new dependency leases when a replacement finishes warming", async () => {
    let waiting = false;
    const { manager, definition, starts } = await setup({ probe: async def => def.id !== "menu" || !waiting });
    for (const def of [definition("db"), definition("menu", ["db"]), definition("web", ["db"])]) await manager.save(def);
    const first = await manager.acquire({ definitionId: "menu", consumerId: "A" });
    if (!first.ok) throw new Error(first.error);
    waiting = true;
    const restarted = manager.restart({ instanceId: first.value.id, sessionId: "A" });
    await vi.waitFor(() => expect(starts()).toBe(3));
    expect(await manager.acquire({ definitionId: "web", consumerId: "B" })).toMatchObject({ ok: true });
    waiting = false;
    expect(await restarted).toMatchObject({ ok: true });
    await manager.releaseConsumer("A");
    const list = await manager.list({ workspaceId: "workspace" });
    expect(list.ok && list.value.find(i => i.definitionId === "db")).toMatchObject({ status: "ready", consumers: ["B"] });
  });
});
