import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagedServiceDefinition } from "@vela/shared";

const state = vi.hoisted(() => ({
  definitions: [] as ManagedServiceDefinition[], roots: [] as string[], calls: 0, databaseOpens: 0,
  handlers: new Map<string, (...args: any[]) => any>(),
  automatic: [] as { sessionId: string; target: string }[], automaticReads: 0, signals: 0,
}));
vi.mock("electron", () => ({ ipcMain: { handle: (channel: string, handler: (...args: any[]) => any) => state.handlers.set(channel, handler) } }));
vi.mock("./workspace-db", () => ({ getSessionRecord: (id: string) => ["session-A", "session-B"].includes(id) ? { workspaceId: "workspace-A" } : undefined }));
vi.mock("./model-db-connection", () => ({ getDb: () => { state.databaseOpens++; return { prepare: () => ({ get: () => ({ path: state.roots[0] }) }) }; } }));
vi.mock("./workspace-auto-isolation", () => ({ getAutomaticWorkspaceStates: () => { state.automaticReads++; return state.automatic; } }));
vi.mock("./workspace-workcopies", () => ({ workspaceExecutionRoots: async () => state.roots }));
vi.mock("./workspace-control", () => ({ getWorkspaceCoordinator: () => ({ async begin() { return "token"; }, async finish() {}, async pinCheckout() {}, unpinCheckout() {} }) }));
vi.mock("./managed-services-store", () => ({ SqliteManagedServicesStore: class {
  load() { return { definitions: state.definitions, records: [] }; }
  save() {}
} }));
vi.mock("./managed-services-process", () => ({
  async observeExistingManagedService() { return null; },
  async verifyManagedServicePortOwnership() { return true; },
  async managedServiceRepositoryVersion() { return {}; }, async managedServicePortAvailable() { return true; }, async probeManagedService() { return true; }, async terminateManagedService() { state.signals++; },
  async spawnManagedService() { state.calls++; return Object.assign(new EventEmitter(), { pid: 99000, output: new EventEmitter() }); },
}));
let root: string;
beforeEach(async () => {
  vi.resetModules(); state.automatic = []; state.automaticReads = 0; state.signals = 0; state.calls = 0; state.databaseOpens = 0; state.handlers.clear(); state.definitions = [];
  root = await realpath(await mkdtemp(join(tmpdir(), "zen-service-ipc-")));
  await mkdir(join(root, "source")); await mkdir(join(root, "copy"));
  state.roots = [join(root, "source"), join(root, "copy")];
});
afterEach(async () => {
  const { shutdownManagedServices } = await import("./managed-services-ipc"); await shutdownManagedServices();
  await rm(root, { recursive: true, force: true });
});
function recipe(id: string, workspaceId = "workspace-A"): ManagedServiceDefinition {
  return { id, workspaceId, workspaceRoot: state.roots[0]!, repositoryPath: state.roots[0]!, name: id, command: "unused", ports: [], dependencies: [], trusted: true, sourcePolicy: "runtime" };
}
describe("managed service host scope", () => {
  it("lazily lists this session's recipes and rejects cross-workspace acquisition", async () => {
    state.definitions = [recipe("local"), recipe("foreign", "workspace-B")];
    const { createManagedServiceBridge } = await import("./managed-services-ipc");
    const bridge = createManagedServiceBridge("session-A"); expect(state.databaseOpens).toBe(0);
    const listed = await bridge.list(); expect(listed.ok && listed.value.map(def => def.id)).toEqual(["local"]);
    expect(await bridge.acquire("foreign")).toMatchObject({ ok: false, code: "not-found" }); expect(state.calls).toBe(0);
    expect((await bridge.acquire("local")).ok).toBe(true); expect(state.calls).toBe(1);
    expect(await createManagedServiceBridge("missing").list()).toMatchObject({ ok: false, code: "not-found" });
  });
  it("scopes manual launches to the selected session and its own workspace", async () => {
    state.definitions = [recipe("local"), recipe("foreign", "workspace-B")];
    const { registerManagedServicesIpc } = await import("./managed-services-ipc");
    registerManagedServicesIpc(() => undefined);
    const acquire = state.handlers.get("managed-services:acquire")!;
    const request = { definitionId: "local", sessionId: "session-A", consumerId: "session-A" };
    expect(await acquire(undefined, { ...request, definitionId: "foreign" })).toMatchObject({ ok: false });
    expect(await acquire(undefined, { ...request, consumerId: "session-B" })).toMatchObject({ ok: false });
    expect(await acquire(undefined, { ...request, sessionId: "missing", consumerId: "missing" })).toMatchObject({ ok: false });
    expect(state.calls).toBe(0);
    expect(await acquire(undefined, request)).toMatchObject({ ok: true, value: { status: "ready" } });
    expect(state.calls).toBe(1);
  });
  it("permits registered aggregate roots and rejects arbitrary service roots", async () => {
    const { registerManagedServicesIpc } = await import("./managed-services-ipc"); registerManagedServicesIpc(() => undefined);
    const save = state.handlers.get("managed-services:save")!;
    expect((await save(undefined, { ...recipe("copy"), workspaceRoot: state.roots[1], repositoryPath: state.roots[1] })).ok).toBe(true);
    expect(await save(undefined, { ...recipe("outside"), workspaceRoot: root, repositoryPath: root })).toMatchObject({ ok: false, code: "invalid-definition" });
  });
});


describe("ordinary dev command service handoff", () => {
  it("reuses a workspace launch from an Agent until its project fingerprint changes", async () => {
    const cwd = state.roots[0]!;
    await mkdir(join(cwd, ".git"));
    const manifest = join(cwd, "package.json");
    await writeFile(manifest, JSON.stringify({ name: "web", scripts: { dev: "vite --port 5173" }, devDependencies: { vite: "7" } }));
    const { scanWorkspaceProjects } = await import("./workspace-project-plugins");
    const [project] = await scanWorkspaceProjects(cwd, cwd);
    const id = "project-service:demo";
    const command = "npm run dev";
    state.definitions = [{ ...recipe(id), cwd, command, autoDetected: true, ports: [5173], configurationVersion: project!.fingerprint }];
    const { getManagedServicesManager, createManagedServiceBridge } = await import("./managed-services-ipc");
    const launched = await getManagedServicesManager().acquire({ definitionId: id, consumerId: "session-A" }, "workspace-A");
    if (!launched.ok) throw new Error(launched.error);
    const bridge = createManagedServiceBridge("session-B");
    expect(await bridge.tryAcquireCommand({ command, cwd })).toMatchObject({ ok: true, value: { id: launched.value.id } });
    await writeFile(manifest, JSON.stringify({ name: "web", scripts: { dev: "vite --port 5174" }, devDependencies: { vite: "7" } }));
    expect(await bridge.tryAcquireCommand({ command, cwd })).toMatchObject({ ok: false, code: "conflict" });
    expect(state.calls).toBe(1);
  });

  it("registers one bounded dev script and reuses it across sessions without stopping on release", async () => {
    await mkdir(join(state.roots[0]!, ".git"));
    await writeFile(join(state.roots[0]!, "package.json"), JSON.stringify({ name: "auth", scripts: { dev: "vite --port 4177" } }));
    const { createManagedServiceBridge } = await import("./managed-services-ipc");
    const firstBridge = createManagedServiceBridge("consumer-A", "session-A");
    const first = await firstBridge.tryAcquireCommand({ command: "pnpm dev", cwd: state.roots[0]! });
    if (!first?.ok) throw new Error(JSON.stringify(first));
    expect(first.value.ports).toEqual([4177]);
    await firstBridge.release(first.value.id);
    const next = await createManagedServiceBridge("consumer-B", "session-A").tryAcquireCommand({ command: "pnpm dev", cwd: join(state.roots[0]!, ".") });
    expect(next?.ok && next.value.id).toBe(first.value.id);
    expect(state.calls).toBe(1);
    expect(await firstBridge.tryAcquireCommand({ command: "pnpm dev && echo changed", cwd: state.roots[0]! })).toBeNull();
    expect(await firstBridge.tryAcquireCommand({ command: "pnpm dev", cwd: root })).toBeNull();
  });
});

it.each([
  { dev: "node arbitrary.js" },
  { dev: "vite && node mutate.js" },
  { dev: "vite", predev: "node mutate.js" },
  { dev: "vite", postdev: "node mutate.js" },
  { dev: "vite --config arbitrary.ts" },
])("keeps unrecognized or composable startup scripts on the normal terminal path: %j", async scripts => {
  await mkdir(join(state.roots[0]!, ".git"));
  await writeFile(join(state.roots[0]!, "package.json"), JSON.stringify({ scripts }));
  const { createManagedServiceBridge } = await import("./managed-services-ipc");
  expect(await createManagedServiceBridge("session-A").tryAcquireCommand({ command: "pnpm dev", cwd: state.roots[0]! })).toBeNull();
  expect(state.calls).toBe(0);
});

it("fails closed when an automatically registered package script changes", async () => {
  await mkdir(join(state.roots[0]!, ".git"));
  const file = join(state.roots[0]!, "package.json");
  await writeFile(file, JSON.stringify({ scripts: { dev: "vite --port 4177" } }));
  const { createManagedServiceBridge } = await import("./managed-services-ipc");
  const bridge = createManagedServiceBridge("session-A");
  const first = await bridge.tryAcquireCommand({ command: "pnpm dev", cwd: state.roots[0]! });
  expect(first?.ok).toBe(true);
  await writeFile(file, JSON.stringify({ scripts: { dev: "node arbitrary.js" } }));
  expect(await bridge.tryAcquireCommand({ command: "pnpm dev", cwd: state.roots[0]! })).toMatchObject({ ok: false, code: "conflict" });
  expect(state.calls).toBe(1);
});

it("matches manually saved services without auto-trusting unrecognized scripts", async () => {
  state.definitions = [{ ...recipe("auth"), command: "node auth-server.js" }];
  const { createManagedServiceBridge } = await import("./managed-services-ipc");
  const bridge = createManagedServiceBridge("session-A");
  expect((await bridge.tryAcquireCommand({ command: "node auth-server.js", cwd: state.roots[0]! }))?.ok).toBe(true);
  expect(await bridge.tryAcquireCommand({ command: "node auth-server.js --other", cwd: state.roots[0]! })).toBeNull();
  expect(state.calls).toBe(1);
});


it("registers an auth TypeScript watch script on first use and shares it with a second session", async () => {
  const cwd = state.roots[0]!;
  await mkdir(join(cwd, ".git")); await mkdir(join(cwd, "src"));
  await writeFile(join(cwd, "src/index.ts"), "console.log('auth fixture');");
  await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "auth", scripts: { dev: "tsx watch src/index.ts" } }));
  const { createManagedServiceBridge } = await import("./managed-services-ipc");
  const firstBridge = createManagedServiceBridge("session-A");
  const first = await firstBridge.tryAcquireCommand({ command: "pnpm dev", cwd });
  if (!first?.ok) throw new Error(JSON.stringify(first));
  await firstBridge.release(first.value.id);
  const second = await createManagedServiceBridge("session-B").tryAcquireCommand({ command: "pnpm dev", cwd });
  expect(second?.ok && second.value.id).toBe(first.value.id);
  expect(second?.ok && second.value.consumers).toContain("session-B");
  expect(second?.ok && second.value.name).toBe("auth (dev)");
  expect(state.calls).toBe(1);
});

it.each([
  ["npm start", "node server.cjs", "server.cjs"],
  ["pnpm dev", "ts-node --transpile-only src/server.ts", "src/server.ts"],
  ["pnpm dev", "ts-node-dev --respawn --transpile-only src/server.ts", "src/server.ts"],
  ["pnpm dev", "nodemon --watch src --exec ts-node src/server.ts", "src/server.ts"],
])("shares ordinary backend script %s → %s", async (command, script, entry) => {
  const cwd = state.roots[0]!;
  await mkdir(join(cwd, ".git")); await mkdir(join(cwd, "src"));
  await writeFile(join(cwd, entry), "console.log('fixture');");
  await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "auth", scripts: { dev: script, start: script } }));
  const { createManagedServiceBridge } = await import("./managed-services-ipc");
  const first = await createManagedServiceBridge("session-A").tryAcquireCommand({ command, cwd });
  const second = await createManagedServiceBridge("session-B").tryAcquireCommand({ command, cwd });
  expect(first?.ok).toBe(true);
  expect(second?.ok && second.value.id).toBe(first?.ok && first.value.id);
  expect(state.calls).toBe(1);
});

it("keeps frontend and backend commands in the same repository separate and names their package directories", async () => {
  const repository = state.roots[0]!;
  await mkdir(join(repository, ".git"));
  const frontend = join(repository, "FE"); const backend = join(repository, "BE");
  await mkdir(frontend); await mkdir(backend);
  await writeFile(join(frontend, "package.json"), JSON.stringify({ name: "auth", scripts: { dev: "vite" } }));
  await writeFile(join(backend, "package.json"), JSON.stringify({ name: "auth", scripts: { dev: "node server.cjs" } }));
  await writeFile(join(backend, "server.cjs"), "console.log('fixture');");
  const { createManagedServiceBridge } = await import("./managed-services-ipc");
  const bridge = createManagedServiceBridge("session-A");
  const fe = await bridge.tryAcquireCommand({ command: "pnpm dev", cwd: frontend });
  const be = await bridge.tryAcquireCommand({ command: "pnpm dev", cwd: backend });
  expect(fe?.ok && fe.value.name).toBe("FE (dev)");
  expect(be?.ok && be.value.name).toBe("BE (dev)");
  expect(fe?.ok && be?.ok && fe.value.id !== be.value.id).toBe(true);
  expect(state.calls).toBe(2);
});


it("admits only this session's private checkout and never kills the source service on a port conflict", async () => {
  const source = state.roots[0]!; const own = join(root, "private-A"); const foreign = join(root, "private-B");
  await mkdir(own); await mkdir(foreign);
  for (const [cwd, port] of [[source, 4177], [own, 4177], [foreign, 4178]] as const) {
    await mkdir(join(cwd, ".git"));
    await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "auth", scripts: { dev: `vite --port ${port}` } }));
  }
  state.automatic = [{ sessionId: "session-A", target: own }, { sessionId: "session-B", target: foreign }];
  const { createManagedServiceBridge } = await import("./managed-services-ipc");
  const a = createManagedServiceBridge("session-A");
  expect((await a.tryAcquireCommand({ command: "pnpm dev", cwd: source }))?.ok).toBe(true);
  expect(state.automaticReads).toBe(0);
  expect(await a.tryAcquireCommand({ command: "pnpm dev", cwd: own })).toMatchObject({ ok: false, code: "port-conflict" });
  expect(state.calls).toBe(1); expect(state.signals).toBe(0);
  expect((await createManagedServiceBridge("session-B").tryAcquireCommand({ command: "pnpm dev", cwd: foreign }))?.ok).toBe(true);
  expect(await a.tryAcquireCommand({ command: "pnpm dev", cwd: foreign })).toBeNull();
  expect(state.calls).toBe(2); expect(state.signals).toBe(0);
});

it.each([
  "node --eval doBad server.cjs",
  "node -e doBad server.cjs",
  "node --require hook.cjs server.cjs",
  "tsx watch --require hook.cjs server.cjs",
  "ts-node-dev --require hook.cjs server.cjs",
  "nodemon --exec node --eval doBad server.cjs",
  "node ../outside.cjs",
])("does not auto-register unsafe backend runner options: %s", async script => {
  const cwd = state.roots[0]!;
  await mkdir(join(cwd, ".git"));
  await writeFile(join(cwd, "server.cjs"), "console.log('fixture');");
  await writeFile(join(root, "outside.cjs"), "console.log('outside');");
  await writeFile(join(cwd, "package.json"), JSON.stringify({ scripts: { start: script } }));
  const { createManagedServiceBridge } = await import("./managed-services-ipc");
  expect(await createManagedServiceBridge("session-A").tryAcquireCommand({ command: "npm start", cwd })).toBeNull();
  expect(state.calls).toBe(0);
});

describe("workspace-wide services and bounded run validation", () => {
  async function shared() {
    state.definitions = [{ ...recipe("auth"), keepAlive: true }];
    const host = await import("./managed-services-ipc");
    const a = host.createManagedServiceBridge("session-A");
    const b = host.createManagedServiceBridge("session-B");
    const started = await a.acquire("auth");
    if (!started.ok) throw new Error(started.error);
    return { ...host, a, b, instanceId: started.value.id };
  }
  it("shares all running services and blocks only other-session lifecycle actions during validation", async () => {
    const { a, b, instanceId } = await shared();
    expect(await b.instances()).toMatchObject({ ok: true, value: [{ id: instanceId }] });
    const protectedRun = await a.protect(instanceId, "HTTP checks");
    expect(protectedRun).toMatchObject({ ok: true, value: { scope: "run", ownerSessionId: "session-A" } });
    expect(await b.restart(instanceId)).toMatchObject({ ok: false, code: "validation-protected" });
    expect(await b.stop(instanceId)).toMatchObject({ ok: false, code: "validation-protected" });
    expect((await b.acquire("auth")).ok).toBe(true);
    expect(state.calls).toBe(1); expect(state.signals).toBe(0);
    await a.endRun("done");
    expect((await b.restart(instanceId)).ok).toBe(true);
    expect(state.calls).toBe(2);
  });
  it("does not let old-run completion release a new run's protection", async () => {
    const { a, b, instanceId } = await shared();
    const first = await a.protect(instanceId); if (!first.ok) throw new Error(first.error);
    await a.endRun("done"); await a.beginRun();
    const second = await a.protect(instanceId); if (!second.ok) throw new Error(second.error);
    expect(second.value.id).not.toBe(first.value.id);
    expect(await a.releaseValidation(first.value.id)).toMatchObject({ ok: false, code: "not-found" });
    expect(await b.restart(instanceId)).toMatchObject({ ok: false, code: "validation-protected" });
    await a.endRun("cancel");
    expect((await b.restart(instanceId)).ok).toBe(true);
  });
  it("releases a grant arriving during cancellation and rejects protection after the run", async () => {
    const { a, b, instanceId } = await shared();
    const grant = a.protect(instanceId);
    await a.endRun("cancel");
    expect(await grant).toMatchObject({ ok: false, code: "conflict" });
    expect(await a.protect(instanceId)).toMatchObject({ ok: false, code: "conflict" });
    expect((await b.restart(instanceId)).ok).toBe(true);
  });
  it("keeps manual protection across normal completion, releases it on failure, and scopes renderer requests", async () => {
    const { a, b, instanceId, registerManagedServicesIpc } = await shared();
    registerManagedServicesIpc(() => undefined);
    const protect = state.handlers.get("managed-services:protect")!;
    expect(await protect(undefined, { instanceId, sessionId: "missing" })).toMatchObject({ ok: false, code: "not-found" });
    const result = await protect(undefined, { instanceId, sessionId: "session-A" });
    expect(result).toMatchObject({ ok: true, value: { scope: "session" } });
    await a.endRun("done");
    expect(await b.restart(instanceId)).toMatchObject({ ok: false, code: "validation-protected" });
    await a.endRun("failure");
    expect((await b.restart(instanceId)).ok).toBe(true);
    expect(await state.handlers.get("managed-services:stop")!(undefined, { instanceId, sessionId: "missing" })).toMatchObject({ ok: false, code: "not-found" });
  });
});

it("renews run protection only while actually running and stops renewal after completion", async () => {
  state.definitions = [{ ...recipe("auth"), keepAlive: true }];
  const { createManagedServiceBridge } = await import("./managed-services-ipc");
  let running = true;
  const a = createManagedServiceBridge("session-A", "session-A", { isRunActive: () => running });
  const acquired = await a.acquire("auth"); if (!acquired.ok) throw new Error(acquired.error);
  vi.useFakeTimers();
  try {
    const protection = await a.protect(acquired.value.id); if (!protection.ok) throw new Error(protection.error);
    await vi.advanceTimersByTimeAsync(60_000);
    let listed = await a.instances();
    if (!listed.ok) throw new Error(listed.error);
    const renewedExpiry = listed.value[0]!.validation!.expiresAt;
    expect(renewedExpiry).toBeGreaterThan(protection.value.expiresAt);
    running = false;
    await vi.advanceTimersByTimeAsync(60_000);
    listed = await a.instances();
    expect(listed.ok && listed.value[0]!.validation!.expiresAt).toBe(renewedExpiry);
    await a.endRun("pause");
    await vi.advanceTimersByTimeAsync(60_000);
    listed = await a.instances(); expect(listed.ok && listed.value[0]!.validation).toBeUndefined();
  } finally { await a.endRun("dispose"); vi.useRealTimers(); }
});

it("ends every workflow step bridge before releasing that run without dropping other run protection", async () => {
  state.definitions = [{ ...recipe("auth"), keepAlive: true }, { ...recipe("console"), keepAlive: true }];
  const { createManagedServiceBridge, releaseManagedRunServices } = await import("./managed-services-ipc");
  const workflow = createManagedServiceBridge("run:workflow", "session-A");
  const other = createManagedServiceBridge("run:other", "session-B");
  const auth = await workflow.acquire("auth"); const console = await other.acquire("console");
  if (!auth.ok || !console.ok) throw new Error("fixture acquisition failed");
  expect((await workflow.protect(auth.value.id)).ok).toBe(true);
  expect((await other.protect(console.value.id)).ok).toBe(true);
  await releaseManagedRunServices("workflow");
  const listed = await other.instances(); if (!listed.ok) throw new Error(listed.error);
  expect(listed.value.find(item => item.id === auth.value.id)?.validation).toBeUndefined();
  expect(listed.value.find(item => item.id === console.value.id)?.validation?.ownerSessionId).toBe("session-B");
  expect(await workflow.protect(auth.value.id)).toMatchObject({ ok: false, code: "conflict" });
  await releaseManagedRunServices("other");
});
