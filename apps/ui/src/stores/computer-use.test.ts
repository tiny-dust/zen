import { flushPromises } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { ComputerUseState } from "@vela/shared";
import { useComputerUseStore } from "./computer-use";

const active = (): ComputerUseState => ({ enabled: true, sessions: [{ id: "lease-new", sessionId: "chat-A", runId: "run-new", title: "验证界面", app: { id: "demo", name: "Demo" }, phase: "acting", startedAt: 1, updatedAt: 2 }] });
afterEach(() => vi.unstubAllGlobals());

it("does not overwrite a live host event with a late initial snapshot and shares one subscription", async () => {
  let resolve!: (state: ComputerUseState) => void;
  let changed: ((state: ComputerUseState) => void) | undefined;
  const off = vi.fn();
  const onChanged = vi.fn(handler => { changed = handler; return off; });
  vi.stubGlobal("vela", { cua: { state: () => new Promise<ComputerUseState>(done => { resolve = done; }), onChanged } });
  const store = useComputerUseStore(); const first = store.connect(); const second = store.connect();
  changed?.(active());
  resolve({ enabled: false, sessions: [] }); await flushPromises();
  expect(store.sessions[0]?.id).toBe("lease-new"); expect(onChanged).toHaveBeenCalledTimes(1);
  first(); expect(off).not.toHaveBeenCalled(); second(); expect(off).toHaveBeenCalledTimes(1);
});

it("stops the exact run lease, reports failure, and never pretends the host has stopped", async () => {
  const state = active();
  const stop = vi.fn(async () => ({ ok: false, error: "取消未确认" }));
  vi.stubGlobal("vela", { cua: { state: async () => state, stop } });
  const store = useComputerUseStore(); store.state = state;
  await store.stop("lease-new");
  expect(stop).toHaveBeenCalledWith("lease-new");
  expect(store.sessions).toHaveLength(1); expect(store.error).toBe("取消未确认"); expect(store.stoppingIds).toEqual([]);
});

it("ignores the old connection's snapshot after reconnecting", async () => {
  let resolve!: (state: ComputerUseState) => void;
  const state = vi.fn().mockImplementationOnce(() => new Promise<ComputerUseState>(done => { resolve = done; })).mockResolvedValue(active());
  vi.stubGlobal("vela", { cua: { state, onChanged: () => () => {} } });
  const store = useComputerUseStore(); const first = store.connect(); first();
  const second = store.connect(); await flushPromises(); resolve({ enabled: false, sessions: [] }); await flushPromises();
  expect(store.sessions[0]?.id).toBe("lease-new"); second();
});
