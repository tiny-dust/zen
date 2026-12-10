import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, ref } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionRepositoryActionResult, SessionRepositoryChange } from "@zen/shared";
import { useSessionChanges } from "./useSessionChanges";

const row = (name: string): SessionRepositoryChange => ({ repositoryId: name, repositoryPath: `/workspace/${name}`, executionPath: `/workspace/${name}`, name, branch: "main", head: "abc", files: ["own.txt"], additions: 2, deletions: 1, binaryFiles: 0 });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("keeps late overview results from leaking into a different chat", async () => {
  let resolveA!: (rows: SessionRepositoryChange[]) => void;
  const session = ref("A");
  const read = vi.fn(async (_workspace: string, id: string) => id === "A" ? new Promise<SessionRepositoryChange[]>(resolve => { resolveA = resolve; }) : [row("B")]);
  vi.stubGlobal("zen", undefined);
  Object.defineProperty(window, "zen", { configurable: true, value: { workspaceManagement: { sessionChanges: read } } });
  let state!: ReturnType<typeof useSessionChanges>;
  const wrapper = mount(defineComponent({ setup() { state = useSessionChanges("workspace", session); return () => null; } }));
  session.value = "B"; await flushPromises();
  expect(state.rows.value.map(item => item.name)).toEqual(["B"]);
  resolveA([row("A")]); await flushPromises();
  expect(state.rows.value.map(item => item.name)).toEqual(["B"]);
  wrapper.unmount();
});

it("pins an action to its chat and repository, and ignores old feedback after switching", async () => {
  let finish!: (result: SessionRepositoryActionResult) => void;
  const session = ref("A");
  const action = vi.fn(() => new Promise<SessionRepositoryActionResult>(resolve => { finish = resolve; }));
  Object.defineProperty(window, "zen", { configurable: true, value: { workspaceManagement: { sessionChanges: vi.fn(async (_id: string, sid: string) => [row(sid)]), sessionAction: action } } });
  let state!: ReturnType<typeof useSessionChanges>;
  const wrapper = mount(defineComponent({ setup() { state = useSessionChanges("workspace", session); return () => null; } }));
  await flushPromises();
  const pending = state.act(state.rows.value[0]!, "commit");
  expect(action).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "A", repositoryPath: "/workspace/A", executionPath: "/workspace/A", action: "commit", expectedBranch: "main", expectedHead: "abc" }));
  session.value = "B"; await flushPromises();
  expect(state.busy.value).toBe(false);
  finish({ ok: true, message: "A finished" }); await pending; await flushPromises();
  expect(state.feedback.value).toBe("");
  expect(state.rows.value[0]?.name).toBe("B");
  wrapper.unmount();
});

it("disposes polling and displays IPC failures without erasing current rows", async () => {
  vi.useFakeTimers();
  const read = vi.fn().mockResolvedValueOnce([row("A")]).mockRejectedValue(new Error("offline"));
  Object.defineProperty(window, "zen", { configurable: true, value: { workspaceManagement: { sessionChanges: read } } });
  let state!: ReturnType<typeof useSessionChanges>;
  const wrapper = mount(defineComponent({ setup() { state = useSessionChanges("workspace", "A"); return () => null; } }));
  await flushPromises();
  await vi.advanceTimersByTimeAsync(5000); await flushPromises();
  expect(state.error.value).toBe("offline"); expect(state.rows.value).toHaveLength(1);
  wrapper.unmount(); const count = read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(15000); expect(read).toHaveBeenCalledTimes(count);
});
