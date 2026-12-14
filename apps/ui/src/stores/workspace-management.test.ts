import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useWorkspaceManagementStore } from "./workspace-management";
import { useWorkbenchPageStore } from "./workbench-page";
import { useWorkspaceStore } from "./workspace";
import { useRightPanelStore } from "./right-panel";
import { useChatStore } from "./chat";

const overview = (workspaceId: string) => ({ workspaceId, root: `/${workspaceId}`, repositories: [], changes: [], sessions: [] });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => { setActivePinia(createPinia()); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("workspace management scope", () => {
  it("reloads only selector metadata if the selected session was moved", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("Error invoking remote method 'workspace-management:overview': Error: WORKSPACE_SESSION_UNAVAILABLE"))
      .mockResolvedValue({ ...overview("workspace"), sessions: [{ id: "valid", title: "Remaining" }], changes: [{ sessionId: "valid" }], repositories: [{ id: "secret" }] });
    vi.stubGlobal("vela", { workspaceManagement: { overview: read } });
    const store = useWorkspaceManagementStore();
    await store.load("workspace", "moved");
    expect(read).toHaveBeenLastCalledWith("workspace");
    expect(store.error).toBe("");
    expect(store.overview).toMatchObject({ sessions: [{ id: "valid" }], repositories: [], changes: [] });
  });

  it("stops polling a disconnected directory, and resumes after a successful recheck", async () => {
    const read = vi.fn().mockResolvedValueOnce(overview("w"))
      .mockRejectedValueOnce(new Error("WORKSPACE_DIRECTORY_DENIED")).mockResolvedValue(overview("w"));
    vi.stubGlobal("vela", { workspaceManagement: { directory: async () => "/w", overview: read } });
    const store = useWorkspaceManagementStore();
    await store.load("w");
    await store.load("w", "", { silent: true });
    expect(store.directoryIssue).toBe("denied");
    expect(store.overview).toBeNull();
    expect(store.directoryReady).toBe(false);
    await store.load("w", "", { silent: true });
    expect(read).toHaveBeenCalledTimes(2);
    await store.load("w");
    expect(store.directoryIssue).toBeUndefined();
    expect(store.directoryReady).toBe(true);
    expect(store.overview?.root).toBe("/w");
  });
  it("refreshes silently without hiding current data or clearing a mutation error", async () => {
    const refresh = deferred<ReturnType<typeof overview>>();
    let loads = 0;
    vi.stubGlobal("vela", { workspaceManagement: { overview: () => ++loads === 1 ? Promise.resolve(overview("workspace")) : refresh.promise } });
    const store = useWorkspaceManagementStore();
    await store.load("workspace");
    store.error = "Checkout was refused";
    const pending = store.load("workspace", "", { silent: true });
    expect(store.loading).toBe(false);
    expect(store.overview?.root).toBe("/workspace");
    await store.load("workspace", "", { silent: true });
    expect(loads).toBe(2);
    refresh.resolve({ ...overview("workspace"), root: "/updated" });
    await pending;
    expect(store.overview?.root).toBe("/updated");
    expect(store.error).toBe("Checkout was refused");
  });

  it("opens a management target without changing the active chat workspace", () => {
    const workspace = useWorkspaceStore();
    workspace.activeId = "active-chat";
    const chat = useChatStore();
    chat.sessionId = "current-chat";
    chat.sessionWorkspaceId = "active-chat";
    const page = useWorkbenchPageStore();
    page.openWorkspace("other-workspace");
    page.openWorkspace("other-workspace");
    const panel = useRightPanelStore();
    expect(page.page).toBe("chat");
    expect(page.workspaceId).toBe("other-workspace");
    expect(panel.workspaceTargetId).toBe("other-workspace");
    expect(panel.activeTab?.kind).toBe("workspace");
    expect(panel.tabs.filter(tab => tab.kind === "workspace")).toHaveLength(1);
    expect(chat.sessionId).toBe("current-chat");
    expect(chat.sessionWorkspaceId).toBe("active-chat");
    expect(workspace.activeId).toBe("active-chat");
  });

  it("discards a late overview from the previous workspace", async () => {
    const old = deferred<ReturnType<typeof overview>>();
    vi.stubGlobal("vela", { workspaceManagement: { overview: (id: string) => id === "first" ? old.promise : Promise.resolve(overview(id)) } });
    const store = useWorkspaceManagementStore();
    const first = store.load("first");
    await store.load("second");
    old.resolve(overview("first"));
    await first;
    expect(store.overview?.workspaceId).toBe("second");
    expect(store.loading).toBe(false);
  });

  it("clears old data immediately and shows a failed load for the new scope", async () => {
    vi.stubGlobal("vela", { workspaceManagement: { overview: async (id: string) => {
      if (id === "broken") throw new Error("workspace removed");
      return overview(id);
    } } });
    const store = useWorkspaceManagementStore();
    await store.load("first");
    await store.load("broken");
    expect(store.overview).toBeNull();
    expect(store.error).toBe("workspace removed");
  });

  it("does not let an old file diff replace the newly selected file", async () => {
    const old = deferred<string>();
    vi.stubGlobal("vela", { workspaceManagement: {
      overview: async (id: string) => overview(id),
      diff: (_id: string, _repo: string, path: string) => path === "old.ts" ? old.promise : Promise.resolve("+new"),
    } });
    const store = useWorkspaceManagementStore();
    await store.load("workspace");
    const first = store.showDiff("/repo", "old.ts");
    await store.showDiff("/repo", "new.ts");
    old.resolve("+old");
    await first;
    expect(store.diff).toBe("+new");
    expect(store.diffPath).toBe("new.ts");
  });

  it("keeps backend checkout conflicts visible and clears them after a successful retry", async () => {
    let blocked = true;
    vi.stubGlobal("vela", { workspaceManagement: {
      overview: async (id: string) => overview(id),
      checkout: async () => blocked ? { ok: false, error: "writer session still active" } : { ok: true },
    } });
    const store = useWorkspaceManagementStore();
    await store.load("workspace");
    expect(await store.checkout("/repo", "main")).toBe(false);
    expect(store.error).toBe("writer session still active");
    blocked = false;
    expect(await store.checkout("/repo", "main")).toBe(true);
    expect(store.error).toBe("");
  });
});
