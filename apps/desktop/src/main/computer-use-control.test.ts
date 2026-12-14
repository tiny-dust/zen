import { describe, expect, it, vi } from "vitest";
import type { CuaAppAction, CuaAppState } from "@vela/shared";
import { ComputerUseController } from "./computer-use-control";

const app = { id: "com.example.notes", name: "Notes", pid: 10 };
const snapshot = (id = "snapshot-1"): CuaAppState => ({ ok: true, app, snapshotId: id,
  window: { id: "42", title: "Document", bounds: { x: 10, y: 20, width: 600, height: 400 } },
  text: "0 text field", elements: [{ id: 0, role: "text field", label: "Document", actions: ["setValue"], editable: true }],
  capabilities: { semantic: true, background: true } });
function fixture() {
  const backend = { listApps: vi.fn(async () => ({ ok: true, apps: [app] })), selectApp: vi.fn(async () => snapshot()),
    observe: vi.fn(async () => snapshot("snapshot-2")), act: vi.fn(async (_id: string, _action: CuaAppAction, _signal?: AbortSignal): Promise<CuaAppState> => snapshot("snapshot-3")) };
  const controller = new ComputerUseController({ backend }); controller.setEnabled(true);
  const stop = vi.fn(async () => undefined);
  const scope = controller.createScope({ sessionId: "A", runId: "run-A", title: "Check notes", onStop: stop });
  return { backend, controller, scope, stop };
}

describe("run-scoped computer use", () => {
  it("publishes the selected application, verifies every action, and clears state on completion", async () => {
    const { backend, controller, scope } = fixture();
    await scope.beginRun();
    expect(controller.state().sessions).toEqual([]);
    await scope.selectApp(app.id);
    expect(controller.state().sessions[0]).toMatchObject({ sessionId: "A", app, phase: "waiting" });
    const next = await scope.act({ type: "type", snapshotId: "snapshot-1", elementId: 0, text: "中文草稿" });
    expect(backend.act).toHaveBeenCalledTimes(1);
    expect(next.snapshotId).toBe("snapshot-3");
    await scope.endRun();
    expect(controller.state().sessions).toEqual([]);
  });

  it("rejects stale snapshots and competing owners without touching either app", async () => {
    const { backend, controller, scope } = fixture();
    await scope.beginRun(); await scope.selectApp(app.id);
    expect((await scope.act({ type: "click", snapshotId: "stale", elementId: 0 })).ok).toBe(false);
    expect(backend.act).not.toHaveBeenCalled();
    const other = controller.createScope({ sessionId: "B", runId: "run-B", title: "Other task" });
    await other.beginRun();
    expect((await other.selectApp(app.id)).ok).toBe(false);
    expect(controller.state().sessions[0]?.sessionId).toBe("A");
  });

  it("stops the real in-flight native operation and blocks queued or subsequent actions", async () => {
    const { backend, controller, scope, stop } = fixture();
    await scope.beginRun(); await scope.selectApp(app.id);
    let aborted = false;
    backend.act.mockImplementation((_id, _action, signal) => new Promise(resolve => {
      signal?.addEventListener("abort", () => { aborted = true; resolve({ ok: false, error: "cancelled" }); }, { once: true });
    }));
    const running = scope.act({ type: "click", snapshotId: "snapshot-1", elementId: 0 });
    await vi.waitFor(() => expect(backend.act).toHaveBeenCalledTimes(1));
    const queued = scope.act({ type: "click", snapshotId: "snapshot-1", elementId: 0 });
    await controller.stop(controller.state().sessions[0]!.id);
    expect(aborted).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
    expect((await running).ok).toBe(false); expect((await queued).ok).toBe(false);
    expect(backend.act).toHaveBeenCalledOnce();
    expect(controller.state().sessions).toEqual([]);
    expect((await scope.selectApp(app.id)).ok).toBe(false);
    expect(controller.state().lastError).toBeUndefined();
  });

  it("cannot stop a newer run with an old menu id and disabling settings revokes active use", async () => {
    const { controller, scope, stop } = fixture();
    await scope.beginRun(); await scope.selectApp(app.id);
    const old = controller.state().sessions[0]!.id;
    await scope.endRun(); await scope.beginRun(); await scope.selectApp(app.id);
    expect((await controller.stop(old)).ok).toBe(false);
    expect(controller.state().sessions).toHaveLength(1);
    controller.setEnabled(false);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    expect(controller.state().sessions).toEqual([]);
    expect((await scope.observe()).ok).toBe(false);
  });

  it("serializes native input across apps and stop-all revokes queued selections", async () => {
    const { backend, controller, scope } = fixture();
    scope.beginRun(); await scope.selectApp(app.id);
    backend.act.mockImplementation((_id, _action, signal) => new Promise(resolve => {
      signal?.addEventListener("abort", () => resolve({ ok: false, error: "cancelled" }), { once: true });
    }));
    const running = scope.act({ type: "click", snapshotId: "snapshot-1", elementId: 0 });
    await vi.waitFor(() => expect(backend.act).toHaveBeenCalledOnce());
    const cancelled = vi.fn();
    const other = controller.createScope({ sessionId: "B", runId: "B", title: "Other", onStop: cancelled });
    other.beginRun();
    const selecting = other.selectApp("com.example.other");
    await controller.stop();
    expect((await running).ok).toBe(false);
    expect((await selecting).ok).toBe(false);
    expect(backend.selectApp).toHaveBeenCalledOnce();
    expect(cancelled).toHaveBeenCalledOnce();
    expect(controller.state().sessions).toEqual([]);
  });

  it("does not resurrect an ended run when delayed app enumeration completes", async () => {
    const { backend, controller, scope } = fixture();
    let finish!: (value: { ok: boolean; apps: typeof app[] }) => void;
    backend.listApps.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    scope.beginRun();
    const selecting = scope.selectApp(app.id);
    await vi.waitFor(() => expect(backend.listApps).toHaveBeenCalledOnce());
    scope.endRun(); scope.beginRun();
    finish({ ok: true, apps: [app] });
    expect((await selecting).ok).toBe(false);
    expect(controller.state().sessions).toEqual([]);
    expect(backend.selectApp).not.toHaveBeenCalled();
  });

  it("acknowledges worker stop before waiting for owner cancellation to finish", async () => {
    const { controller } = fixture();
    let finish!: () => void;
    const scope = controller.createScope({ sessionId: "B", runId: "B", title: "RPC stop", onStop: () => new Promise<void>(resolve => { finish = resolve; }) });
    scope.beginRun(); await scope.selectApp(app.id);
    expect(await scope.stop()).toEqual({ ok: true });
    expect(controller.state().sessions).toEqual([]);
    expect((await scope.observe()).ok).toBe(false);
    finish();
  });

  it("bounds unresponsive native work, revokes the owner and rejects the queued action", async () => {
    vi.useFakeTimers();
    try {
      const { backend } = fixture();
      backend.act.mockImplementation(() => new Promise(() => undefined));
      const stop = vi.fn();
      const controller = new ComputerUseController({ backend, operationMs: 25 }); controller.setEnabled(true);
      const scope = controller.createScope({ sessionId: "slow", runId: "slow", title: "Unresponsive app", onStop: stop });
      scope.beginRun(); await scope.selectApp(app.id);
      const running = scope.act({ type: "click", snapshotId: "snapshot-1", elementId: 0 });
      const queued = scope.act({ type: "click", snapshotId: "snapshot-1", elementId: 0 });
      await vi.advanceTimersByTimeAsync(30);
      expect(controller.state().sessions).toEqual([]);
      expect(stop).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(2000);
      expect(await running).toMatchObject({ ok: false, error: expect.stringContaining("超时") });
      expect((await queued).ok).toBe(false);
      expect(backend.act).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});
