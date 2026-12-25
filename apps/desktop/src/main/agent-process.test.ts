import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionConfig } from "@vela/agent-core";
import type { AgentNodeState, AgentStreamEvent, CuaAgentBridge, CuaAppAction } from "@vela/shared";
import { AgentRpc } from "./agent-rpc";

vi.mock("electron", () => ({ utilityProcess: { fork: vi.fn() } }));
vi.mock("./agent-process-cleanup", () => ({ terminateAgentCommands: vi.fn(async () => undefined) }));
vi.mock("./mcp-ipc", () => ({ callMcpTool: vi.fn() }));
import { ProcessAgentSession } from "./agent-process";
import { terminateAgentCommands } from "./agent-process-cleanup";
import { callMcpTool } from "./mcp-ipc";

class Child extends EventEmitter {
  readonly rpc = new AgentRpc((message) => queueMicrotask(() => this.emit("message", message)));
  readonly kill = vi.fn(() => { this.rpc.close("child exited"); this.emit("exit", 1); return true; });
  constructor() {
    super();
    this.rpc.handle("session.init", () => undefined);
    this.rpc.handle("session.start", () => new Promise(() => undefined));
    this.rpc.handle("session.cancel", () => new Promise(() => undefined));
  }
  postMessage(message: unknown) { this.rpc.receive(message); }
  ready() { this.emit("message", { agent: 1, kind: "ready" }); }
}
const active: ProcessAgentSession[] = [];
afterEach(async () => { for (const session of active.splice(0)) session.dispose(); vi.useRealTimers(); vi.mocked(terminateAgentCommands).mockReset().mockResolvedValue(undefined); });

function setup(overrides: Partial<AgentSessionConfig> = {}, options: Omit<NonNullable<ConstructorParameters<typeof ProcessAgentSession>[1]>, "spawn"> = {}) {
  const child = new Child();
  const emit = vi.fn();
  const config: AgentSessionConfig = {
    sessionId: "s1", workspaceRoot: "/workspace", protocol: "openai-chat", baseUrl: "https://example.invalid",
    apiKey: "test", model: "test", permissionMode: "full", emit, ...overrides,
  };
  const session = new ProcessAgentSession(config, { spawn: () => child, startupMs: 30, heartbeatMs: 40, cancelMs: 20, ...options });
  active.push(session);
  return { session, child, emit };
}

function computerUseBridge() {
  const app = { id: "fixture.editor", name: "Editor" };
  const state = { ok: true, app, snapshotId: "snapshot-1", text: "0 AXButton Save" };
  return {
    status: vi.fn(async () => ({ supported: true })),
    screenSize: vi.fn(async () => ({ ok: true, width: 800, height: 600 })),
    screenshot: vi.fn(async () => state),
    mouseMove: vi.fn(async () => ({ ok: true })), mouseClick: vi.fn(async () => ({ ok: true })),
    keyboardType: vi.fn(async () => ({ ok: true })), keyboardKey: vi.fn(async () => ({ ok: true })),
    listApps: vi.fn(async () => ({ ok: true, apps: [app] })),
    selectApp: vi.fn(async (_appId: string) => state), observe: vi.fn(async () => state),
    act: vi.fn(async (_action: CuaAppAction) => ({ ...state, snapshotId: "snapshot-2" })),
    stop: vi.fn(async () => ({ ok: true })), beginRun: vi.fn(), endRun: vi.fn(),
  } satisfies CuaAgentBridge;
}

it("forwards local Super-agent identity, scope and checkpoint callbacks across the worker boundary", async () => {
  let saved: string | undefined;
  const { session, child } = setup({
    framework: "deepseek-superagent-local", frameworkRunId: "msg-1",
    taskScope: { tools: ["read"], paths: [] },
    modelHistoryStore: {
      append: vi.fn(), rewrite: vi.fn(),
      loadFrameworkState: async () => saved,
      saveFrameworkState: async (state) => { saved = state; },
    },
  }, { startupMs: 2000, heartbeatMs: 2000 });
  const initialized = vi.fn();
  child.rpc.handle("session.init", ([config]) => initialized(structuredClone(config)));
  const start = session.start("Inspect project").catch(() => undefined);
  child.ready();
  await vi.waitFor(() => expect(initialized).toHaveBeenCalledOnce());
  const config = initialized.mock.calls[0]?.[0];
  expect(config).toMatchObject({
    framework: "deepseek-superagent-local", frameworkRunId: "msg-1", taskScope: { tools: ["read"], paths: [] },
    bridges: { modelHistoryStore: expect.arrayContaining(["loadFrameworkState", "saveFrameworkState"]) },
  });
  expect(config).not.toHaveProperty("modelHistoryStore");
  await child.rpc.call("modelHistoryStore.saveFrameworkState", ["ticket"]);
  await expect(child.rpc.call("modelHistoryStore.loadFrameworkState", [])).resolves.toBe("ticket");
  session.dispose();
  await start;
});

describe("Computer Use across the Agent process boundary", () => {
  it("registers scoped app tools but keeps run lifecycle hooks inaccessible to its worker", async () => {
    const bridge = computerUseBridge();
    const { session, child } = setup({ cuaBridge: bridge }, { startupMs: 2000, heartbeatMs: 2000 });
    const initialized = vi.fn();
    child.rpc.handle("session.init", ([config]) => initialized(config));
    const start = session.start("control the editor").catch(() => undefined);
    child.ready();
    await vi.waitFor(() => expect(initialized).toHaveBeenCalledOnce());
    const config = initialized.mock.calls[0]?.[0];
    expect(config.bridges.cuaBridge).toEqual([
      "status", "screenSize", "screenshot", "mouseMove", "mouseClick", "keyboardType", "keyboardKey",
      "listApps", "selectApp", "observe", "act", "stop",
    ]);
    expect(config).not.toHaveProperty("cuaBridge");
    await expect(child.rpc.call("cuaBridge.listApps", [])).resolves.toMatchObject({ apps: [{ id: "fixture.editor" }] });
    await expect(child.rpc.call("cuaBridge.selectApp", ["fixture.editor"])).resolves.toMatchObject({ snapshotId: "snapshot-1" });
    await expect(child.rpc.call("cuaBridge.observe", [])).resolves.toMatchObject({ text: "0 AXButton Save" });
    const action: CuaAppAction = { type: "click", snapshotId: "snapshot-1", elementId: 0 };
    await expect(child.rpc.call("cuaBridge.act", [action])).resolves.toMatchObject({ snapshotId: "snapshot-2" });
    await expect(child.rpc.call("cuaBridge.stop", [])).resolves.toEqual({ ok: true });
    expect(bridge.selectApp).toHaveBeenCalledWith("fixture.editor");
    expect(bridge.act).toHaveBeenCalledWith(action);
    expect(bridge.stop).toHaveBeenCalledOnce();
    await expect(child.rpc.call("cuaBridge.beginRun", [])).rejects.toThrow("Unknown Agent RPC method");
    await expect(child.rpc.call("cuaBridge.endRun", [])).rejects.toThrow("Unknown Agent RPC method");
    expect(bridge.beginRun).toHaveBeenCalledOnce();
    expect(bridge.endRun).not.toHaveBeenCalled();
    session.dispose();
    await start;
  });

  it("revokes input before pause and completion, and renews control before resume", async () => {
    const bridge = computerUseBridge();
    const calls: string[] = [];
    bridge.beginRun.mockImplementation(() => { calls.push("host.begin"); });
    bridge.endRun.mockImplementation(() => { calls.push("host.end"); });
    const { session, child } = setup({ cuaBridge: bridge, emit: event => { if (event.type === "done") calls.push("event.done"); } }, { startupMs: 2000, heartbeatMs: 2000 });
    child.rpc.handle("session.start", () => { calls.push("worker.start"); return new Promise(() => undefined); });
    child.rpc.handle("session.pause", () => { calls.push("worker.pause"); });
    child.rpc.handle("session.resume", () => { calls.push("worker.resume"); });
    const start = session.start("work").catch(() => undefined);
    child.ready();
    await vi.waitFor(() => expect(calls).toEqual(["host.begin", "worker.start"]));
    child.emit("message", { agent: 1, kind: "event", event: { type: "done", sessionId: "child", reason: "stop" } });
    child.emit("message", { agent: 1, kind: "event", event: { type: "done", sessionId: "s1", phase: "insert", reason: "stop" } });
    expect(bridge.endRun).not.toHaveBeenCalled();
    calls.length = 0;
    await session.pause();
    expect(calls).toEqual(["host.end", "worker.pause"]);
    calls.length = 0;
    await session.resume();
    expect(calls).toEqual(["host.begin", "worker.resume"]);
    calls.length = 0;
    child.emit("message", { agent: 1, kind: "event", event: { type: "done", sessionId: "s1", reason: "stop" } });
    expect(calls).toEqual(["host.end", "event.done"]);
    expect(bridge.beginRun).toHaveBeenCalledTimes(2);
    expect(bridge.endRun).toHaveBeenCalledTimes(2);
    session.dispose();
    await start;
  });

  it.each(["cancel", "dispose", "failure"] as const)("revokes control before %s kills or reports the worker", async outcome => {
    const bridge = computerUseBridge();
    const calls: string[] = [];
    bridge.endRun.mockImplementation(() => { calls.push("host.end"); });
    const { session, child } = setup({ cuaBridge: bridge, emit: event => { if (event.type === "done" || event.type === "error") calls.push(`event.${event.type}`); } }, { startupMs: 2000, heartbeatMs: 2000 });
    const started = vi.fn();
    child.rpc.handle("session.start", () => { started(); return new Promise(() => undefined); });
    child.rpc.handle("session.cancel", () => { calls.push("worker.cancel"); });
    child.kill.mockImplementation(() => { calls.push("worker.kill"); child.rpc.close("child exited"); child.emit("exit", 1); return true; });
    const start = session.start("work").catch(() => undefined);
    child.ready();
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    if (outcome === "cancel") await session.cancel();
    else if (outcome === "dispose") session.dispose();
    else child.emit("message", { agent: 1, kind: "fatal", message: "fixture worker failure" });
    await start;
    expect(calls[0]).toBe("host.end");
    expect(calls).toContain("worker.kill");
    if (outcome === "cancel") expect(calls.indexOf("host.end")).toBeLessThan(calls.indexOf("worker.cancel"));
    if (outcome === "failure") expect(calls.indexOf("host.end")).toBeLessThan(calls.indexOf("event.error"));
  });
});

it("discussion host cleanup runs on worker exit and lifecycle hooks never cross RPC", async () => {
  const endRun = vi.fn(async () => undefined);
  const { session, child } = setup({ discussionBridge: {
    start: async () => ({ id: "owned" }), status: async () => ({ done: false, status: "running" }),
    cancel: async () => undefined, endRun,
  } }, { startupMs: 1000, heartbeatMs: 1000 });
  const initialized = vi.fn();
  child.rpc.handle("session.init", ([config]) => initialized(config));
  const start = session.start("hello").catch(() => undefined);
  child.ready();
  await vi.waitFor(() => expect(initialized).toHaveBeenCalledOnce());
  expect(initialized.mock.calls[0]?.[0].bridges.discussionBridge).toEqual(["start", "status", "cancel"]);
  child.emit("exit", 1);
  await vi.waitFor(() => expect(endRun).toHaveBeenCalled());
  await session.cancel();
  await start;
});

it("stopping a run cancels host discussions even if its worker ignores cancellation", async () => {
  const endRun = vi.fn(async () => undefined);
  const { session, child } = setup({ discussionBridge: { endRun } }, { startupMs: 1000, heartbeatMs: 1000 });
  const start = session.start("hello").catch(() => undefined);
  child.ready();
  await session.cancel();
  expect(endRun).toHaveBeenCalled();
  await start;
});

describe("isolated Agent session supervision", () => {
  it.each(["failure", "fatal-bridge", "cancel"] as const)("%s finalizes active child snapshots before the parent terminal event", async (outcome) => {
    const events: AgentStreamEvent[] = [];
    const { session, child } = setup({ emit: event => events.push(event) }, { startupMs: 2000, heartbeatMs: 2000 });
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    const node: AgentNodeState = {
      id: "sub-1", parentId: "main", name: "child", task: "work", sessionId: "s1", status: "running",
      dependsOn: [], attempts: 1, maxAttempts: 1, log: [], waitingUser: true, busyResource: "write",
    };
    child.emit("message", { agent: 1, kind: "state", state: session.getRunState(), tree: {
      sessionId: "s1", agents: [node, { ...node, id: "finished", status: "done", result: "kept" }],
      concurrency: { limit: 2, running: 1 },
    } });
    if (outcome === "fatal-bridge") {
      child.emit("message", { agent: 1, kind: "fatal", message: "命令进程登记失败，无法确认后台服务状态" });
      expect(child.kill).toHaveBeenCalledOnce();
    } else if (outcome === "failure") child.emit("exit", 1);
    else await session.cancel();
    await start;
    const treeEvent = events.find(event => event.type === "agent_tree");
    expect(treeEvent?.type).toBe("agent_tree");
    if (treeEvent?.type !== "agent_tree") return;
    expect(treeEvent.agents[0]).toMatchObject({ status: outcome === "cancel" ? "cancelled" : "error", waitingUser: false, busyResource: null });
    expect(treeEvent.agents[1]).toMatchObject({ status: "done", result: "kept" });
    expect(treeEvent.concurrency.running).toBe(0);
    const boundary = events.findIndex(event => event.type === "error" || event.type === "done");
    expect(events.indexOf(treeEvent)).toBeLessThan(boundary);
    expect(session.agentTree?.agents[0]?.status).toBe(outcome === "cancel" ? "cancelled" : "error");
  });

  it("an ordinary worker error event does not invent terminal states for still-active children", async () => {
    const { session, child, emit } = setup({}, { startupMs: 2000, heartbeatMs: 2000 });
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    const node: AgentNodeState = {
      id: "sub-1", parentId: "main", name: "child", task: "work", sessionId: "s1", status: "running",
      dependsOn: [], attempts: 1, maxAttempts: 1, log: [],
    };
    child.emit("message", { agent: 1, kind: "state", state: { ...session.getRunState(), runActive: true }, tree: {
      sessionId: "s1", agents: [node], concurrency: { limit: 2, running: 1 },
    } });
    child.emit("message", { agent: 1, kind: "event", event: { type: "error", sessionId: "s1", message: "nonterminal or insert-stage diagnostic" } });
    expect(session.agentTree?.agents[0]?.status).toBe("running");
    expect(child.kill).not.toHaveBeenCalled();
    expect(emit.mock.calls.some(([event]) => event.type === "agent_tree")).toBe(false);
    session.dispose();
    await start;
  });
  it("applies permission changes through the worker before acknowledging settings", async () => {
    const { session, child } = setup({ permissionMode: "smart" }, { startupMs: 2000, heartbeatMs: 2000 });
    const changed = vi.fn();
    const initialized = vi.fn();
    child.rpc.handle("session.init", () => initialized());
    child.rpc.handle("session.updatePermissionMode", ([mode]) => changed(mode));
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    await vi.waitFor(() => expect(initialized).toHaveBeenCalledOnce());
    await session.updatePermissionMode("full");
    expect(changed).toHaveBeenCalledWith("full");
    session.dispose();
    await start;
  });

  it("keeps a permission update received before initialization in the worker snapshot", async () => {
    const { session, child } = setup({ permissionMode: "smart" }, { startupMs: 2000, heartbeatMs: 2000 });
    const initialized = vi.fn();
    child.rpc.handle("session.init", ([config]) => initialized(config));
    await session.updatePermissionMode("full");
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    await vi.waitFor(() => expect(initialized).toHaveBeenCalledOnce());
    expect(initialized.mock.calls[0]?.[0].permissionMode).toBe("full");
    session.dispose();
    await start;
  });

  it("applies a policy received during initialization before starting the first model step", async () => {
    const { session, child } = setup({ permissionMode: "full" }, { startupMs: 2000, heartbeatMs: 2000 });
    const calls: string[] = [];
    let finishInit: () => void = () => undefined;
    const initialized = vi.fn(() => new Promise<void>((resolve) => { finishInit = resolve; }));
    child.rpc.handle("session.init", initialized);
    child.rpc.handle("session.updatePermissionMode", ([mode]) => { calls.push(String(mode)); });
    child.rpc.handle("session.start", () => { calls.push("start"); });
    const start = session.start("hello");
    child.ready();
    await vi.waitFor(() => expect(initialized).toHaveBeenCalledOnce());
    const update = session.updatePermissionMode("default");
    finishInit();
    await update;
    await start;
    expect(calls).toEqual(["default", "start"]);
  });

  it("ends validation on parent completion and pause, and starts it again on resume", async () => {
    const beginRun = vi.fn();
    const endRun = vi.fn(async () => undefined);
    const { session, child } = setup({ managedServicesBridge: { acquire: vi.fn(), release: vi.fn(), beginRun, endRun } });
    child.rpc.handle("session.pause", () => undefined);
    child.rpc.handle("session.resume", () => undefined);
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    await vi.waitFor(() => expect(beginRun).toHaveBeenCalledOnce());
    child.emit("message", { agent: 1, kind: "event", event: { type: "done", sessionId: "s1", phase: "insert", reason: "stop" } });
    expect(endRun).not.toHaveBeenCalled();
    await session.pause();
    expect(endRun).toHaveBeenCalledWith("pause");
    await session.resume();
    expect(beginRun).toHaveBeenCalledTimes(2);
    child.emit("message", { agent: 1, kind: "event", event: { type: "done", sessionId: "s1", reason: "stop" } });
    expect(endRun).toHaveBeenCalledWith("done");
    session.dispose(); await start;
    await session.cancel();
    expect(endRun).toHaveBeenCalledWith("dispose");
  });

  it("keeps validation lifecycle hooks unavailable to the worker", async () => {
    const { session, child } = setup({ managedServicesBridge: { acquire: vi.fn(), release: vi.fn(), beginRun: vi.fn(), endRun: vi.fn() } });
    const initialized = vi.fn();
    child.rpc.handle("session.init", ([config]) => initialized(config));
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    await vi.waitFor(() => expect(initialized).toHaveBeenCalledOnce());
    expect(initialized.mock.calls[0]?.[0].bridges.managedServicesBridge).toEqual(["acquire", "release"]);
    session.dispose(); await start;
  });

  it("releases validation again after late host work settles on worker failure", async () => {
    let finish: () => void = () => undefined;
    const endRun = vi.fn(async () => undefined);
    const { session, child } = setup({
      managedServicesBridge: { acquire: vi.fn(), release: vi.fn(), endRun },
      checkpointBridge: { backupFile: () => new Promise<null>((resolve) => { finish = () => resolve(null); }) },
    });
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    const operation = child.rpc.call("checkpointBridge.backupFile", ["file.ts"]).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    child.emit("exit", 9);
    expect(endRun).toHaveBeenCalledWith("failure");
    const firstCount = endRun.mock.calls.length;
    finish();
    child.rpc.close("worker exited");
    await operation; await start; await session.cancel();
    expect(endRun.mock.calls.length).toBeGreaterThan(firstCount);
    expect(endRun).toHaveBeenLastCalledWith("failure");
  });

  it("startup failure settles the caller instead of leaving a spinning chat", async () => {
    vi.useFakeTimers();
    const { session, emit } = setup();
    const start = session.start("hello").catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(31);
    expect(await start).toContain("启动");
    expect(emit.mock.calls.map(([event]) => event.type)).toEqual(["error", "done"]);
    expect(session.getRunState().runActive).toBe(false);
  });

  it("unexpected exit rejects pending start and emits one recoverable terminal", async () => {
    const { session, child, emit } = setup();
    const start = session.start("hello").catch((error: Error) => error.message);
    child.ready();
    await new Promise((resolve) => setTimeout(resolve, 0));
    child.emit("exit", 9);
    expect(await start).toContain("进程");
    child.emit("exit", 9);
    expect(emit.mock.calls.filter(([event]) => event.type === "done")).toHaveLength(1);
    expect(session.getRunState().runActive).toBe(false);
  });

  it("a hung worker is terminated and late output is ignored", async () => {
    vi.useFakeTimers();
    const { session, child, emit } = setup();
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    await vi.advanceTimersByTimeAsync(100);
    await start;
    expect(child.kill).toHaveBeenCalledOnce();
    child.emit("message", { agent: 1, kind: "event", event: { type: "delta", sessionId: "s1", text: "late" } });
    expect(emit.mock.calls.some(([event]) => event.type === "delta")).toBe(false);
  });

  it.each(["startup", "running"])("explicit cancellation during %s finishes start after cleanup without triggering a second error", async phase => {
    vi.useFakeTimers();
    const { session, child, emit } = setup();
    let release!: () => void;
    vi.mocked(terminateAgentCommands).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    child.rpc.handle("session.cancel", () => undefined);
    const settled = vi.fn();
    const start = session.start("hello").then(() => settled("resolved"), error => settled(error));
    if (phase === "running") child.ready();
    await vi.advanceTimersByTimeAsync(0);
    const cancel = session.cancel();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled();
    release();
    await Promise.all([cancel, start]);
    expect(settled).toHaveBeenCalledWith("resolved");
    expect(emit.mock.calls.map(([event]) => event)).toEqual([{ type: "done", sessionId: "s1", reason: "cancelled" }]);
    expect(emit.mock.invocationCallOrder[0]).toBeLessThan(settled.mock.invocationCallOrder[0]!);
  });

  it("does not mistake a worker error with cancellation text for a local stop", async () => {
    const { session, child } = setup();
    child.rpc.handle("session.start", () => { throw new Error("Agent session cancelled"); });
    child.ready();
    await expect(session.start("hello")).rejects.toThrow("Agent session cancelled");
  });

  it("unresponsive cancellation is bounded and settles pending work", async () => {
    vi.useFakeTimers();
    const endRun = vi.fn(async () => undefined);
    const { session, child, emit } = setup({ managedServicesBridge: { acquire: vi.fn(), release: vi.fn(), endRun } });
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    await vi.advanceTimersByTimeAsync(0);
    const cancel = session.cancel();
    await vi.advanceTimersByTimeAsync(21);
    await cancel;
    await start;
    expect(child.kill).toHaveBeenCalledOnce();
    expect(endRun).toHaveBeenCalledWith("cancel");
    expect(emit.mock.calls.filter(([event]) => event.type === "done")).toHaveLength(1);
  });

  it("host bridge methods retain their receiver", async () => {
    const memory = {
      label: "bound", appendNote: async () => ({ ok: true }),
      async readNotes() { return [{ text: this.label }]; },
    };
    const { session, child } = setup({ memoryBridge: memory });
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    expect(await child.rpc.call("memoryBridge.readNotes", ["user"])).toEqual([{ text: "bound" }]);
    session.dispose();
    await start;
  });

  it("allows a workspace service to warm up and wait for user input beyond the ordinary bridge deadline", async () => {
    vi.useFakeTimers();
    let resolveLaunch!: (value: null) => void;
    const { session, child } = setup({
      managedServicesBridge: { acquire: vi.fn(), release: vi.fn(), tryAcquireCommand: () => new Promise(resolve => { resolveLaunch = resolve; }) },
    }, { heartbeatMs: 200_000 });
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    const operation = child.rpc.call("managedServicesBridge.tryAcquireCommand", [{ command: "npm start", cwd: "/workspace", workspaceService: true }], { timeoutMs: 0 });
    await vi.advanceTimersByTimeAsync(80_000);
    expect(child.kill).not.toHaveBeenCalled();
    resolveLaunch(null);
    await expect(operation).resolves.toBeNull();
    session.dispose(); await start;
  });

  it("a host tool deadline retires the worker; late cleanup can recover on a later turn", async () => {
    vi.useFakeTimers();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let finish: (value: null) => void = () => undefined;
    const { session, child, emit } = setup({
      checkpointBridge: { backupFile: () => new Promise((resolve) => { finish = resolve; }) },
    }, { bridgeMs: 30, heartbeatMs: 20_000 });
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    const operation = child.rpc.call("checkpointBridge.backupFile", ["file.ts"], { timeoutMs: 0 }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(31);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(emit.mock.calls.some(([event]) => event.type === "done" && event.reason === "error")).toBe(true);
    const firstCleanup = session.cancel().catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await firstCleanup).toContain("清理");
    finish(null);
    await vi.advanceTimersByTimeAsync(0);
    await expect(session.cancel()).resolves.toBeUndefined();
    await start; await operation;
    warning.mockRestore();
  });

  it("binds terminal registrations to the worker session or its sub-agents only", async () => {
    const track = vi.fn();
    const settle = vi.fn();
    const { session, child } = setup({ servicesBridge: { track, settle } });
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    const request = { sessionId: "s1::agent", toolCallId: "tool", command: "fixture", cwd: "/workspace", pid: 90001 };
    await expect(child.rpc.call("servicesBridge.track", [{ ...request, sessionId: "s10::agent" }])).rejects.toThrow();
    await expect(child.rpc.call("servicesBridge.track", [{ ...request, pid: -1 }])).rejects.toThrow();
    await expect(child.rpc.call("servicesBridge.settle", [90001])).rejects.toThrow();
    expect(track).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    await child.rpc.call("servicesBridge.track", [request]);
    await child.rpc.call("servicesBridge.settle", [90001]);
    expect(track).toHaveBeenCalledWith(request);
    expect(settle).toHaveBeenCalledWith(90001);
    session.dispose(); await start;
  });

  it("interrupted terminal settle must await verified command cleanup before returning", async () => {
    let confirm: () => void = () => undefined;
    vi.mocked(terminateAgentCommands).mockImplementationOnce(() => new Promise((resolve) => { confirm = resolve; }));
    const settle = vi.fn(async () => undefined);
    const { session, child } = setup({ servicesBridge: { track: vi.fn(), settle } });
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    await child.rpc.call("servicesBridge.track", [{ sessionId: "s1", command: "fixture", cwd: "/workspace", pid: 90001 }]);
    let finished = false;
    const stop = child.rpc.call("servicesBridge.settle", [90001, { interrupted: true }]).then(() => { finished = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(terminateAgentCommands).toHaveBeenCalledWith([90001]);
    expect(finished).toBe(false);
    expect(settle).not.toHaveBeenCalled();
    confirm();
    await stop;
    expect(settle).toHaveBeenCalledOnce();
    session.dispose(); await start;
  });

  it("host event listener failure cannot crash the desktop event loop", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { session, child } = setup({ emit: () => { throw new Error("fixture persistence listener"); } });
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    expect(() => child.emit("message", { agent: 1, kind: "event", event: { type: "delta", sessionId: "s1", text: "test" } })).not.toThrow();
    expect(child.kill).toHaveBeenCalledOnce();
    await start;
    warning.mockRestore();
  });

  it("an abort may upgrade a normally handed-off command to verified cleanup", async () => {
    const settle = vi.fn(async () => undefined);
    const { session, child } = setup({ servicesBridge: { track: vi.fn(), settle } });
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    await child.rpc.call("servicesBridge.track", [{ sessionId: "s1", command: "fixture", cwd: "/workspace", pid: 90002 }]);
    await child.rpc.call("servicesBridge.settle", [90002, { interrupted: false }]);
    await expect(child.rpc.call("servicesBridge.settle", [90002, { interrupted: true }])).resolves.toBeUndefined();
    expect(terminateAgentCommands).toHaveBeenCalledWith([90002]);
    expect(settle).toHaveBeenCalledTimes(2);
    session.dispose(); await start;
  });

  it("MCP enforces its tool allowlist and bounds an unresponsive external call", async () => {
    vi.useFakeTimers();
    let finish: (value: Awaited<ReturnType<typeof callMcpTool>>) => void = () => undefined;
    vi.mocked(callMcpTool).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const { session, child, emit } = setup({
      mcpTools: [{ serverName: "fixture", name: "lookup", description: "fixture", inputSchema: { type: "object" } }],
    }, { heartbeatMs: 1_000_000 });
    const start = session.start("hello").catch(() => undefined);
    child.ready();
    await expect(child.rpc.call("mcp.call", ["fixture", "not-enabled", {}])).rejects.toThrow("not enabled");
    const pending = child.rpc.call("mcp.call", ["fixture", "lookup", {}], { timeoutMs: 0 }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(120_001);
    expect(callMcpTool).toHaveBeenCalledWith("fixture", "lookup", {}, expect.any(AbortSignal));
    expect(child.kill).toHaveBeenCalledOnce();
    expect(emit.mock.calls.some(([event]) => event.type === "done" && event.reason === "error")).toBe(true);
    finish({ ok: true, text: "fixture" });
    await vi.advanceTimersByTimeAsync(0);
    await pending; await start;
  });
});
