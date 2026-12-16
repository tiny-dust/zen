import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  scans: [] as string[],
  scanGate: undefined as Promise<void> | undefined,
  calls: [] as Array<{ command: string; args: string[] }>,
}));

vi.mock("node:child_process", async () => ({
  ...(await vi.importActual<typeof import("node:child_process")>("node:child_process")),
  execFile: Object.assign(() => {}, {
    [Symbol.for("nodejs.util.promisify.custom")]: async (command: string, args: string[]) => {
      state.calls.push({ command, args });
      await state.scanGate;
      return { stdout: command === "taskkill" ? "" : state.scans.shift() ?? "[]", stderr: "" };
    },
  }),
}));

import { AgentServicesRegistry, parseGroupPids, parseWindowsDescendantPids } from "./agent-services";

const birth = Date.UTC(2026, 1, 1);
const snapshot = (...processes: Array<[number, number, number?]>) =>
  JSON.stringify(processes.map(([ProcessId, ParentProcessId, CreatedMs = birth]) => ({ ProcessId, ParentProcessId, CreatedMs })));
const posix = (rows: string, created = birth) => rows.split("\n").map(row => `${row} ${new Date(created).toUTCString()}`).join("\n");
const taskkills = () => state.calls.filter(({ command }) => command === "taskkill").map(({ args }) => args);

function track(registry: AgentServicesRegistry, pid = 100, sessionId = "session", toolCallId = "tool") {
  registry.track({ sessionId, toolCallId, command: "pnpm dev", cwd: ".", pid });
}

beforeEach(() => {
  vi.useFakeTimers({ now: birth });
  vi.spyOn(process, "kill").mockReturnValue(true);
});

afterEach(() => {
  state.scans.length = 0;
  state.scanGate = undefined;
  state.calls.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Windows service descendants", () => {
  beforeEach(() => { vi.spyOn(process, "platform", "get").mockReturnValue("win32"); });

  it("退出时一次清理全部服务，只做共享的前后CIM快照", async () => {
    const registry = new AgentServicesRegistry();
    const roots = Array.from({ length: 20 }, (_, index) => 1000 + index * 10);
    for (const pid of roots) registry.track({ sessionId: "many", command: "fixture", cwd: ".", pid });
    const processes: Array<[number, number]> = roots.flatMap<[number, number]>((pid) => [[pid, 1], [pid + 1, pid]]);
    state.scans.push(snapshot(...processes), snapshot([99999, 1]));
    await registry.shutdown();
    expect(state.calls.filter(({ command }) => command === "powershell.exe")).toHaveLength(2);
    expect(taskkills()).toEqual([processes.flatMap(([pid]) => ["/PID", String(pid)])]);
    expect(await registry.list()).toEqual([]);
  });

  it("退出清理保留已登记的孤儿后代PID，不依赖原shell仍存活", async () => {
    const registry = new AgentServicesRegistry();
    track(registry);
    state.scans.push(snapshot([200, 100]));
    await registry.settle(100);
    state.calls.length = 0;
    state.scans.push(snapshot([200, 999]), snapshot([99999, 1]));
    await registry.shutdown();
    expect(taskkills()).toEqual([["/PID", "200"]]);
  });
  it("桥返回真实的settle Promise，存活扫描完成前不能报告交接完成", async () => {
    let release: () => void = () => undefined;
    state.scanGate = new Promise<void>((resolve) => { release = resolve; });
    const registry = new AgentServicesRegistry();
    track(registry);
    state.scans.push(snapshot([100, 1]));
    let finished = false;
    const pending = Promise.resolve(registry.bridge().settle(100)).then(() => { finished = true; });
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(finished).toBe(false);
    } finally {
      release();
      await pending;
    }
  });
  it("follows parent PID links after shell exit, ignores unrelated processes and validates CIM output", () => {
    expect(parseWindowsDescendantPids(`\uFEFF${snapshot([0, 0], [200, 100], [300, 200], [400, 999])}`, 100))
      .toEqual([200, 300]);
    expect(parseWindowsDescendantPids(snapshot([300, 200], [400, 999]), 100, [200, 300]))
      .toEqual([300]);
    expect(parseWindowsDescendantPids(snapshot([400, 999]), 100, [200, 300])).toEqual([]);
    expect(() => parseWindowsDescendantPids('{"ProcessId":200}', 100)).toThrow("Invalid CIM process list");
    expect(() => parseWindowsDescendantPids('[{"ProcessId":200,"ParentProcessId":"100"}]', 100))
      .toThrow("Invalid CIM process entry");
  });

  it("does not register an idle shell without descendants", async () => {
    const registry = new AgentServicesRegistry();
    track(registry);
    state.scans.push(snapshot([100, 1], [400, 999]));
    await registry.settle(100);
    expect(await registry.list()).toEqual([]);
    await registry.shutdown();
  });

  it("registers a surviving service, keeps it across refreshes, and removes it after exit", async () => {
    const registry = new AgentServicesRegistry();
    const broadcast = vi.fn();
    registry.setBroadcast(broadcast);
    track(registry);
    state.scans.push(
      snapshot([200, 100], [300, 200], [400, 999]),
      snapshot([200, 100], [300, 200], [400, 999]),
      snapshot([300, 200], [400, 999]),
      snapshot([400, 999]),
    );
    await registry.settle(100);
    const first = await registry.list();
    expect(first).toHaveLength(1);
    expect(first[0]?.pids).toEqual([200, 300]);
    expect((await registry.list())[0]?.pids).toEqual([300]);
    expect(await registry.list()).toEqual([]);
    expect(broadcast).toHaveBeenLastCalledWith("services:changed", []);
    expect(state.calls.every(({ command }) => command === "powershell.exe")).toBe(true);
    expect(state.calls[0]?.args.join(" ")).toContain("Get-CimInstance Win32_Process");
    await registry.shutdown();
  });

  it("kills only living descendants rather than the already-exited shell, including at shutdown", async () => {
    const registry = new AgentServicesRegistry();
    track(registry);
    state.scans.push(snapshot([200, 100], [300, 200]), snapshot([200, 100], [300, 200]));
    await registry.settle(100);
    const id = (await registry.list())[0]?.id;
    if (!id) throw new Error("expected registered service");
    state.scans.push(snapshot([200, 100], [300, 200]), snapshot([999, 1]));
    expect(await registry.kill(id)).toEqual({ ok: true });
    expect(taskkills()).toEqual([["/PID", "200", "/PID", "300"]]);

    track(registry);
    state.scans.push(snapshot([500, 100]), snapshot([500, 100]), snapshot([999, 1]));
    await registry.settle(100);
    await registry.shutdown();
    expect(taskkills().at(-1)).toEqual(["/PID", "500"]);
  });

  it("never targets a recycled child, even on a confirmed force retry", async () => {
    const registry = new AgentServicesRegistry();
    track(registry);
    state.scans.push(...Array(12).fill(snapshot([200, 100])));
    const pending = registry.killProcess("session", "tool");
    await vi.advanceTimersByTimeAsync(2200);
    expect(await pending).toMatchObject({ ok: false, error: expect.stringContaining("[stop-timeout]") });
    state.scans.push(snapshot([200, 100, birth + 1000]));
    expect((await registry.killProcess("session", "tool", true)).ok).toBe(false);
    expect(taskkills()).toEqual([["/PID", "200"]]);
  });
});

describe("POSIX service process groups", () => {
  it("continues filtering zombies and tracking the detached process group after a failed scan", async () => {
    expect(parseGroupPids("100 100 Z\n200 100 S\n300 999 S\n", 100)).toEqual([200]);
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const registry = new AgentServicesRegistry();
    track(registry);
    state.scans.push("", posix("100 100 Z\n200 100 S"), "", "bad", posix("999 999 S"));
    await registry.settle(100);
    const [service] = await registry.list();
    expect(service).toMatchObject({ pids: [200], toolCallId: "tool" });
    expect((await registry.kill(service!.id)).ok).toBe(false);
    expect(await registry.list()).toEqual([service]);
    expect(process.kill).not.toHaveBeenCalled();
    expect(await registry.list()).toEqual([]);
    expect(state.calls.every(({ command }) => command === "ps")).toBe(true);
    await registry.shutdown();
  });

  it.each(["linux", "darwin"] as const)("%s: look up running shell by exact call, not matching command or other session", async platform => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const registry = new AgentServicesRegistry();
    track(registry);
    track(registry, 500, "other");
    expect((await registry.killProcess("session", "missing")).ok).toBe(false);
    expect((await registry.killProcess("session", "tool", true)).ok).toBe(false);
    expect(state.calls).toEqual([]);
    state.scans.push(posix("100 100 R\n200 100 S\n300 100 Z\n500 500 R"), posix("500 500 R"));
    expect(await registry.killProcess("session", "tool")).toEqual({ ok: true });
    expect(vi.mocked(process.kill).mock.calls).toEqual([[100, "SIGTERM"], [200, "SIGTERM"]]);
  });

  it("rejects a reused group leader and an ambiguous call binding without signalling", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const registry = new AgentServicesRegistry();
    track(registry);
    state.scans.push(posix("100 100 S", birth + 10000));
    expect((await registry.killProcess("session", "tool")).ok).toBe(false);
    track(registry, 300);
    expect((await registry.killProcess("session", "tool")).ok).toBe(false);
    expect(state.calls).toHaveLength(1);
    expect(process.kill).not.toHaveBeenCalled();
  });
});

it.each(["linux", "darwin", "win32"] as const)("%s: graceful timeout retains the service until a separate confirmed retry verifies exit", async platform => {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  const registry = new AgentServicesRegistry();
  track(registry);
  const alive = platform === "win32" ? snapshot([200, 100]) : posix("200 100 S");
  const gone = platform === "win32" ? snapshot([999, 1]) : posix("999 999 S");
  state.scans.push(alive, alive, ...Array(12).fill(alive));
  await registry.settle(100);
  const [service] = await registry.list();
  const pending = registry.kill(service!.id);
  expect((await registry.kill(service!.id, true)).ok).toBe(false);
  await vi.advanceTimersByTimeAsync(2200);
  expect(await pending).toMatchObject({ ok: false, error: expect.stringContaining("[stop-timeout]") });
  if (platform === "win32") expect(taskkills()).toEqual([["/PID", "200"]]);
  else expect(vi.mocked(process.kill).mock.calls).toEqual([[200, "SIGTERM"]]);
  state.scans.push(alive, alive, gone);
  expect(await registry.list()).toEqual([service]);
  expect(await registry.kill(service!.id, true)).toEqual({ ok: true });
  if (platform === "win32") expect(taskkills().at(-1)).toEqual(["/PID", "200", "/F"]);
  else expect(process.kill).toHaveBeenLastCalledWith(200, "SIGKILL");
  expect(await registry.list()).toEqual([]);
});
