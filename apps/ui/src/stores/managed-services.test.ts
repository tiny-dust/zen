import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useManagedServicesStore } from "./managed-services";

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => vi.unstubAllGlobals());
const instance = (workspaceId: string, consumers = ["one", "two"]) => ({ id: workspaceId, workspaceId, definitionId: "auth", name: "Auth", command: "node auth.js", repositoryPath: "/auth", cwd: "/auth", status: "ready" as const, ports: [3000], pids: [42], creatorSessionId: "one", consumers, output: "Listening", startedAt: 1, configurationKey: "v1" });
const ok = <T>(value: T) => ({ ok: true as const, value });

it("refreshes a restarted instance while preserving all shared consumers", async () => {
  let restarted = false;
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ok([]),
    list: async () => ok([{ ...instance("workspace"), pids: restarted ? [99] : [42] }]),
    restart: async ({ instanceId }: { instanceId: string }) => {
      if (instanceId !== "workspace") throw new Error("Wrong instance");
      restarted = true;
      return ok({ ...instance("workspace"), pids: [99] });
    },
  } });
  const store = useManagedServicesStore();
  await store.load("workspace");
  expect(await store.restart("workspace")).toBe(true);
  expect(store.instances[0]?.pids).toEqual([99]);
  expect(store.instances[0]?.consumers).toEqual(["one", "two"]);
});

it("keeps another workspace and late snapshots out of the selected service list", async () => {
  let resolve!: (value: ReturnType<typeof ok<ReturnType<typeof instance>[]>>) => void;
  const late = new Promise<ReturnType<typeof ok<ReturnType<typeof instance>[]>>>((done) => { resolve = done; });
  vi.stubGlobal("vela", { managedServices: { definitions: async () => ok([]), list: ({ workspaceId }: { workspaceId: string }) => workspaceId === "old" ? late : Promise.resolve(ok([instance("new"), instance("foreign")])) } });
  const store = useManagedServicesStore();
  const first = store.load("old");
  await store.load("new");
  resolve(ok([instance("old")]));
  await first;
  expect(store.instances.map((item) => item.workspaceId)).toEqual(["new"]);
});

it("shows shared consumers and keeps the other consumer after releasing the current one", async () => {
  let consumers = ["one", "two"];
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ok([]), list: async () => ok([instance("workspace", consumers)]),
    release: async ({ consumerId }: { consumerId: string }) => { consumers = consumers.filter((id) => id !== consumerId); return ok(undefined); },
  } });
  const store = useManagedServicesStore();
  await store.load("workspace");
  expect(store.instances[0]?.consumers).toEqual(["one", "two"]);
  await store.release("workspace", "one");
  expect(store.instances[0]?.consumers).toEqual(["two"]);
  expect(store.instances[0]?.output).toBe("Listening");
});

it("surfaces startup/cleanup failures without hiding the instance", async () => {
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ok([]), list: async () => ok([instance("workspace")]),
    acquire: async () => ({ ok: false, code: "cleanup-unconfirmed", error: "Process cleanup unconfirmed" }),
  } });
  const store = useManagedServicesStore();
  await store.load("workspace");
  expect(await store.acquire("auth", "one")).toBe(false);
  expect(store.error).toBe("Process cleanup unconfirmed");
  expect(store.instances).toHaveLength(1);
});

it("does not publish an old action failure after its refresh crosses workspace scopes", async () => {
  let resolve!: (value: ReturnType<typeof ok<ReturnType<typeof instance>[]>>) => void;
  const refresh = new Promise<ReturnType<typeof ok<ReturnType<typeof instance>[]>>>((done) => { resolve = done; });
  let oldLoads = 0;
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ok([]),
    list: ({ workspaceId }: { workspaceId: string }) => workspaceId === "old" && ++oldLoads > 1 ? refresh : Promise.resolve(ok([instance(workspaceId)])),
    acquire: async () => ({ ok: false, code: "startup-failed", error: "Old startup error" }),
  } });
  const store = useManagedServicesStore();
  await store.load("old");
  const action = store.acquire("auth", "one");
  await Promise.resolve();
  await store.load("new");
  resolve(ok([instance("old")]));
  await action;
  expect(store.workspaceId).toBe("new");
  expect(store.error).toBe("");
  expect(store.instances.map((item) => item.workspaceId)).toEqual(["new"]);
});

it("keeps a validation refusal inline and allows a successful retry without failing the workspace", async () => {
  const restart = vi.fn().mockResolvedValueOnce({ ok: false, code: "validation-protected", error: "Second chat is validating until 12:15" }).mockResolvedValueOnce(ok(instance("workspace")));
  vi.stubGlobal("vela", { managedServices: { definitions: async () => ok([]), list: async () => ok([instance("workspace")]), restart } });
  const store = useManagedServicesStore(); await store.load("workspace");
  expect(await store.restart("workspace", "one")).toBe(false);
  expect(store.error).toBe(""); expect(store.actionErrors.workspace).toContain("Second chat");
  expect(await store.restart("workspace", "one")).toBe(true);
  expect(store.actionErrors.workspace).toBe("");
  expect(restart).toHaveBeenLastCalledWith({ instanceId: "workspace", sessionId: "one" });
});

it("retains independent workspace snapshots and replaces every cached workspace on a global event", async () => {
  let publish!: (items: ReturnType<typeof instance>[]) => void;
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ok([]), list: async ({ workspaceId }: { workspaceId: string }) => ok([instance(workspaceId)]),
    onChange: (callback: typeof publish) => { publish = callback; return () => {}; },
  } });
  const store = useManagedServicesStore(); store.bindEvents();
  await store.load("chat-workspace"); await store.load("board-workspace");
  expect(store.instancesForWorkspace("chat-workspace").map((item) => item.id)).toEqual(["chat-workspace"]);
  expect(store.instancesForWorkspace("board-workspace").map((item) => item.id)).toEqual(["board-workspace"]);
  publish([{ ...instance("chat-workspace"), output: "Updated chat service" }, instance("board-workspace")]);
  expect(store.instancesForWorkspace("chat-workspace")[0]?.output).toBe("Updated chat service");
  publish([instance("board-workspace")]);
  expect(store.instancesForWorkspace("chat-workspace")).toEqual([]);
  store.dispose();
});

it("refreshes the acted-on workspace without changing the board target", async () => {
  const list = vi.fn(async ({ workspaceId }: { workspaceId: string }) => ok([instance(workspaceId)]));
  vi.stubGlobal("vela", { managedServices: { definitions: async () => ok([]), list, restart: async () => ok(instance("chat")) } });
  const store = useManagedServicesStore(); await store.load("chat"); await store.load("board");
  expect(await store.restart("chat", "one")).toBe(true);
  expect(store.workspaceId).toBe("board");
  expect(store.instances.map((item) => item.id)).toEqual(["board"]);
  expect(list).toHaveBeenLastCalledWith({ workspaceId: "chat" });
  expect(store.instancesForWorkspace("chat")).toHaveLength(1);
});

it("caches a late chat snapshot without replacing the board's selected workspace", async () => {
  let resolve!: (value: ReturnType<typeof ok<ReturnType<typeof instance>[]>>) => void;
  const chatSnapshot = new Promise<ReturnType<typeof ok<ReturnType<typeof instance>[]>>>((done) => { resolve = done; });
  vi.stubGlobal("vela", { managedServices: { definitions: async () => ok([]), list: ({ workspaceId }: { workspaceId: string }) => workspaceId === "chat" ? chatSnapshot : Promise.resolve(ok([instance("board")])) } });
  const store = useManagedServicesStore(); const chat = store.load("chat"); await store.load("board");
  resolve(ok([instance("chat")])); await chat;
  expect(store.instancesForWorkspace("chat")).toHaveLength(1);
  expect(store.instances.map((item) => item.id)).toEqual(["board"]);
  expect(store.workspaceId).toBe("board");
});

it("blocks duplicate launches and preserves the selected board when a project launch finishes elsewhere", async () => {
  let complete!: (value: unknown) => void;
  const launchProjectCommand = vi.fn(() => new Promise(resolve => { complete = resolve; }));
  const list = vi.fn(async ({ workspaceId }: { workspaceId: string }) => ok([instance(workspaceId)]));
  const stop = vi.fn();
  vi.stubGlobal("vela", { workspaceManagement: { launchProjectCommand }, managedServices: { definitions: async () => ok([]), list, stop } });
  const store = useManagedServicesStore();
  await store.load("old");
  const request = { workspaceId: "old", sessionId: "one", projectPath: "/auth", command: "node auth.js" };
  const launching = store.launchProject(request);
  expect(store.pending).toBe(true);
  expect((await store.launchProject(request)).ok).toBe(false);
  expect(launchProjectCommand).toHaveBeenCalledTimes(1);
  expect(await store.stop("old", "one")).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  await store.load("new");
  complete({ ok: false, code: "conflict", error: "Old failure" });
  await launching;
  expect(store.workspaceId).toBe("new");
  expect(store.error).toBe("");
  expect(store.pending).toBe(false);
  expect(list).toHaveBeenLastCalledWith({ workspaceId: "new" });
});

it("refreshes a failed project launch so its last process output remains available", async () => {
  const launchProjectCommand = vi.fn(async () => ({ ok: false, code: "conflict", error: "Process failed", instanceId: "old" }));
  const list = vi.fn(async () => ok([{ ...instance("old"), status: "failed", error: "Process failed" }]));
  vi.stubGlobal("vela", { workspaceManagement: { launchProjectCommand }, managedServices: { definitions: async () => ok([]), list } });
  const store = useManagedServicesStore();
  await store.launchProject({ workspaceId: "old", sessionId: "one", projectPath: "/auth", command: "node auth.js" });
  expect(store.instancesForWorkspace("old")[0]).toMatchObject({ status: "failed", output: "Listening" });
});

it("does not show a background workspace's refresh failure on the active board", async () => {
  vi.stubGlobal("vela", { managedServices: {
    definitions: async () => ok([]),
    list: async ({ workspaceId }: { workspaceId: string }) => {
      if (workspaceId === "background") throw new Error("background failed");
      return ok([instance(workspaceId)]);
    },
  } });
  const store = useManagedServicesStore();
  await store.load("active");
  await store.load("background", { select: false });
  expect(store.error).toBe("");
  expect(store.loading).toBe(false);
  expect(store.instances.map(item => item.id)).toEqual(["active"]);
});

it("启动按实际工作树去重，互不占用其他目录的命令或运行实例", async () => {
  let finish!: () => void;
  const launchProjectCommand = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: false, code: "cancelled" }); }))
    .mockResolvedValue({ ok: true, reused: false, instanceId: "copy", ports: [3001] });
  const stop = vi.fn(async () => ok(undefined));
  vi.stubGlobal("vela", {
    workspaceManagement: { launchProjectCommand },
    managedServices: { definitions: async () => ok([]), list: async () => ok([instance("ws")]), stop },
  });
  const store = useManagedServicesStore();
  await store.load("ws");
  const base = { workspaceId: "ws", projectPath: "/web", command: "pnpm run dev" };
  const first = store.launchProject(base);
  expect((await store.launchProject({ ...base, portOverride: 3100 })).ok).toBe(false);
  expect((await store.launchProject({ ...base, checkoutPath: "/copy/web" })).ok).toBe(true);
  expect((await store.launchProject({ ...base, projectPath: "/other" })).ok).toBe(true);
  expect(launchProjectCommand).toHaveBeenCalledTimes(3);
  expect(store.isLaunching("ws", "/web", base.command)).toBe(true);
  expect(store.isLaunching("ws", "/copy/web", base.command)).toBe(false);
  expect(await store.stop("ws", "one")).toBe(true);
  expect(stop).toHaveBeenCalledTimes(1);
  finish();
  await first;
  expect(store.pending).toBe(false);
});

it("手动服务的启动和取消均按目标去重，不会拦截另一实例", async () => {
  let finish!: () => void;
  let cancelled!: () => void;
  const acquire = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(ok(instance("ws"))); }))
    .mockResolvedValue(ok(instance("ws")));
  const stop = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { cancelled = () => resolve(ok(undefined)); }))
    .mockResolvedValue(ok(undefined));
  vi.stubGlobal("vela", { managedServices: { definitions: async () => ok([]), list: async () => ok([]), acquire, stop } });
  const store = useManagedServicesStore();
  await store.load("ws");
  const first = store.acquire("web", "one");
  expect(await store.acquire("web", "one")).toBe(false);
  expect(await store.acquire("api", "one")).toBe(true);
  expect(acquire).toHaveBeenCalledTimes(2);
  const starting = { ...instance("ws"), id: "web-1", status: "starting" as const };
  const pending = store.cancelStartup(starting);
  await store.cancelStartup(starting);
  await store.cancelStartup({ ...starting, id: "api-1" });
  expect(stop.mock.calls.map(args => args[0].instanceId)).toEqual(["web-1", "api-1"]);
  expect(store.cancelling.has("web-1")).toBe(true);
  cancelled();
  finish();
  await Promise.all([first, pending]);
  expect(store.cancelling.size).toBe(0);
  expect(store.pending).toBe(false);
});
