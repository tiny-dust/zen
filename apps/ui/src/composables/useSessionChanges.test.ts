import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, ref } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionRepositoryActionResult, SessionRepositoryChange } from "@vela/shared";
import SessionChangesSection from "@/components/session/SessionChangesSection.vue";
import { useChatStore } from "@/stores/chat";
import { useWorkspaceStore } from "@/stores/workspace";
import { useSessionChanges } from "./useSessionChanges";

const row = (name: string): SessionRepositoryChange => ({ repositoryId: name, repositoryPath: `/workspace/${name}`, executionPath: `/workspace/${name}`, name, branch: "main", head: "abc", files: ["own.txt"], additions: 2, deletions: 1, binaryFiles: 0 });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("waits for a saved chat in this workspace before loading and stops on a move", async () => {
  vi.useFakeTimers();
  const chat = useChatStore();
  const workspaces = useWorkspaceStore();
  chat.sessionId = "draft";
  chat.sessionWorkspaceId = "W";
  workspaces.groups = ["W", "other"].map(id => ({
    id, kind: "workspace", path: `/projects/${id}`, name: id, archived: false, pinned: false, createdAt: 1, sessions: [],
  }));
  const read = vi.fn().mockResolvedValueOnce([row("saved")]).mockResolvedValueOnce([row("moved")]);
  vi.stubGlobal("vela", { workspaceManagement: { sessionChanges: read } });
  const wrapper = mount(SessionChangesSection);
  await vi.advanceTimersByTimeAsync(10000);
  expect(read).not.toHaveBeenCalled();
  expect(wrapper.get('[aria-label="刷新改动"]').attributes("disabled")).toBeDefined();
  workspaces.appendSessionLocal("W", {
    id: "draft", workspaceId: "W", title: "saved", draft: "", pinned: false, archived: false, createdAt: 1, updatedAt: 1,
  });
  await flushPromises();
  expect(read).toHaveBeenCalledExactlyOnceWith("W", "draft");
  expect(wrapper.text()).toContain("saved");
  workspaces.moveSessionLocal("draft", "other");
  await vi.advanceTimersByTimeAsync(10000);
  expect(wrapper.text()).not.toContain("saved");
  expect(read).toHaveBeenCalledTimes(1);
  chat.sessionWorkspaceId = "other";
  await flushPromises();
  expect(read).toHaveBeenLastCalledWith("other", "draft");
  expect(wrapper.text()).toContain("moved");
  wrapper.unmount();
});

it.each(["WORKSPACE_DIRECTORY_MISSING", "WORKSPACE_DIRECTORY_DENIED", "WORKSPACE_SESSION_UNAVAILABLE"])(
  "clears stale checkout actions and pauses automatic refresh after %s until a retry or rebind",
  async code => {
    vi.useFakeTimers();
    const root = ref("/original");
    const read = vi.fn()
      .mockResolvedValueOnce([row("A")])
      .mockRejectedValue(new Error(`Error invoking remote method 'workspace-management:session-changes': Error: ${code}`));
    vi.stubGlobal("vela", { workspaceManagement: { sessionChanges: read } });
    let state!: ReturnType<typeof useSessionChanges>;
    const wrapper = mount(defineComponent({ setup() { state = useSessionChanges("workspace", "A", root); return () => null; } }));
    await flushPromises();
    const old = state.rows.value[0]!;
    await vi.advanceTimersByTimeAsync(15000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(state.error.value).toBe("");
    expect(state.notice.value).toBeTruthy();
    expect(state.notice.value).not.toMatch(/WORKSPACE_|Error invoking/);
    expect(state.rows.value).toHaveLength(0);
    expect(await state.act(old, "push")).toBe(false);
    await state.refresh();
    expect(read).toHaveBeenCalledTimes(3);
    read.mockResolvedValue([row("restored")]);
    root.value = "/rebound";
    await flushPromises();
    expect(state.notice.value).toBe("");
    expect(state.rows.value[0]?.name).toBe("restored");
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(5);
    wrapper.unmount();
  },
);

it("keeps late overview results from leaking into a different chat", async () => {
  let resolveA!: (rows: SessionRepositoryChange[]) => void;
  const session = ref("A");
  const read = vi.fn(async (_workspace: string, id: string) => id === "A" ? new Promise<SessionRepositoryChange[]>(resolve => { resolveA = resolve; }) : [row("B")]);
  vi.stubGlobal("vela", undefined);
  Object.defineProperty(window, "vela", { configurable: true, value: { workspaceManagement: { sessionChanges: read } } });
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
  Object.defineProperty(window, "vela", { configurable: true, value: { workspaceManagement: { sessionChanges: vi.fn(async (_id: string, sid: string) => [row(sid)]), sessionAction: action } } });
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
  Object.defineProperty(window, "vela", { configurable: true, value: { workspaceManagement: { sessionChanges: read } } });
  let state!: ReturnType<typeof useSessionChanges>;
  const wrapper = mount(defineComponent({ setup() { state = useSessionChanges("workspace", "A"); return () => null; } }));
  await flushPromises();
  await vi.advanceTimersByTimeAsync(5000); await flushPromises();
  expect(state.error.value).toBe("offline"); expect(state.rows.value).toHaveLength(1);
  wrapper.unmount(); const count = read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(15000); expect(read).toHaveBeenCalledTimes(count);
});
