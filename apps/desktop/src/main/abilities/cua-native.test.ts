import { describe, expect, it, vi } from "vitest";
import { NativeCuaBackend, type NativeCuaRequest } from "./cua-native";

const observed = () => ({ ok: true, app: { id: "app.fixture", name: "Fixture", pid: 12 }, windowId: "42", title: "Document", bounds: { x: 10, y: 20, width: 800, height: 600 }, capabilities: { semantic: true, background: true }, text: "0 AXButton Save", elements: [
  { id: 0, role: "AXButton", label: "Save", enabled: true, actions: ["AXPress"], path: [0, 1], fingerprint: "save@100,100" },
] });

describe("application-scoped native computer use", () => {
  it("uses the helper's own accessibility probe instead of assuming the host grant applies", async () => {
    const denied = new NativeCuaBackend(async () => ({ ok: true, accessibility: false }));
    expect(await denied.probe()).toMatchObject({ supported: false, reason: expect.stringContaining("辅助功能") });
    const granted = new NativeCuaBackend(async () => ({ ok: true, accessibility: true }));
    expect(await granted.probe()).toMatchObject({ supported: true });
  });

  it("keeps native paths private and rejects outdated element targets before dispatch", async () => {
    const requests: NativeCuaRequest[] = [];
    const run = vi.fn(async (request: NativeCuaRequest) => { requests.push(request); return request.operation === "act" ? { ok: true } : observed(); });
    const backend = new NativeCuaBackend(run);
    const first = await backend.observe("app.fixture");
    const next = await backend.observe("app.fixture");
    expect(first.elements?.[0]).not.toHaveProperty("path");
    expect(first.elements?.[0]).not.toHaveProperty("fingerprint");
    expect(first.snapshotId).not.toBe(next.snapshotId);
    expect(await backend.act("app.fixture", { type: "click", snapshotId: first.snapshotId!, elementId: 0 })).toMatchObject({ ok: false });
    expect(requests.some(request => request.operation === "act")).toBe(false);
    const result = await backend.act("app.fixture", { type: "click", snapshotId: next.snapshotId!, elementId: 0 });
    expect(result.ok).toBe(true);
    expect(requests.find(request => request.operation === "act")).toMatchObject({ appId: "app.fixture", windowId: "42", elementPath: [0, 1], fingerprint: "save@100,100", action: { type: "press" } });
  });

  it("does not dispatch to a different application or reuse an already consumed snapshot", async () => {
    const run = vi.fn(async (request: NativeCuaRequest) => request.operation === "act" ? { ok: true } : observed());
    const backend = new NativeCuaBackend(run);
    const state = await backend.observe("app.fixture");
    expect(await backend.act("app.other", { type: "key", key: "enter", snapshotId: state.snapshotId! })).toMatchObject({ ok: false });
    const action = { type: "key" as const, key: "enter", snapshotId: state.snapshotId! };
    await backend.act("app.fixture", action);
    expect(await backend.act("app.fixture", action)).toMatchObject({ ok: false });
    expect(run.mock.calls.filter(([request]) => request.operation === "act")).toHaveLength(1);
  });

  it("rejects invalid bounds, element ids and aborted requests without invoking an action", async () => {
    const run = vi.fn(async () => observed());
    const backend = new NativeCuaBackend(run);
    const state = await backend.observe("app.fixture");
    expect(await backend.act("app.fixture", { type: "click", snapshotId: state.snapshotId!, x: 900, y: 10 })).toMatchObject({ ok: false });
    expect(await backend.act("app.fixture", { type: "click", snapshotId: state.snapshotId!, elementId: 1000 })).toMatchObject({ ok: false });
    const controller = new AbortController(); controller.abort();
    expect(await backend.observe("app.fixture", controller.signal)).toMatchObject({ ok: false });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not treat malformed native JSON as an executable snapshot", async () => {
    const backend = new NativeCuaBackend(async () => ({ ok: true, app: { id: "app.fixture", name: "Fixture" }, elements: [{ id: 1, path: "not-a-path" }] }));
    const state = await backend.observe("app.fixture");
    expect(state.ok).toBe(false);
    expect(state.snapshotId).toBeUndefined();
  });

  it("invalidates the previous observation even when the newest observation fails", async () => {
    let reads = 0;
    const run = vi.fn(async () => ++reads === 1 ? observed() : { ok: false, error: "app unavailable" });
    const backend = new NativeCuaBackend(run);
    const state = await backend.observe("app.fixture");
    await backend.observe("app.fixture");
    expect(await backend.act("app.fixture", { type: "click", snapshotId: state.snapshotId!, elementId: 0 })).toMatchObject({ ok: false });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("binds commands to the observed process and rejects observations from another app", async () => {
    const run = vi.fn(async (request: NativeCuaRequest) => request.operation === "act" ? { ok: true } : observed());
    const backend = new NativeCuaBackend(run);
    const state = await backend.observe("app.fixture");
    await backend.act("app.fixture", { type: "key", key: "enter", snapshotId: state.snapshotId! });
    expect(run.mock.calls.find(([request]) => request.operation === "act")?.[0]).toMatchObject({ expectedPid: 12 });
    expect(await backend.observe("app.other")).toMatchObject({ ok: false });
  });

  it("does not issue global input when there is no observed target window", async () => {
    const { windowId: _windowId, ...noWindow } = observed();
    const run = vi.fn(async () => noWindow);
    const backend = new NativeCuaBackend(run);
    const state = await backend.observe("app.fixture");
    expect(await backend.act("app.fixture", { type: "type", text: "中文", snapshotId: state.snapshotId! })).toMatchObject({ ok: false });
    expect(run).toHaveBeenCalledTimes(1);
  });
});
