import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useWorkspaceManagementStore } from "./workspace-management";
import { useWorkbenchPageStore } from "./workbench-page";
import { useWorkspaceStore } from "./workspace";
import { useRightPanelStore } from "./right-panel";
import { useChatStore } from "./chat";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => { setActivePinia(createPinia()); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("workspace management scope", () => {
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

  it("keeps the current service view during refresh, but hides it when access is lost", async () => {
    const refresh = deferred<string>();
    const directory = vi.fn().mockResolvedValueOnce("/one").mockReturnValueOnce(refresh.promise)
      .mockRejectedValueOnce(new Error("WORKSPACE_DIRECTORY_DENIED")).mockResolvedValue("/restored");
    vi.stubGlobal("vela", { workspaceManagement: { directory } });
    const store = useWorkspaceManagementStore();
    await store.load("one");
    const pending = store.load("one");
    expect(store.refreshing).toBe(true);
    expect(store.directoryReady).toBe(true);
    expect(store.directoryPath).toBe("/one");
    refresh.resolve("/one");
    await pending;
    await store.load("one");
    expect(store.directoryIssue).toBe("denied");
    expect(store.directoryReady).toBe(false);
    expect(store.error).toBe("");
    await store.load("one");
    expect(store.directoryReady).toBe(true);
    expect(store.directoryIssue).toBeUndefined();
    expect(store.directoryPath).toBe("/restored");
  });

  it("clears the previous path immediately and ignores late directory results after a switch", async () => {
    const old = deferred<string>();
    const current = deferred<string>();
    const directory = vi.fn().mockResolvedValueOnce("/one").mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise);
    vi.stubGlobal("vela", { workspaceManagement: { directory } });
    const store = useWorkspaceManagementStore();
    await store.load("one");
    const refreshing = store.load("one");
    const switching = store.load("two");
    expect(store.workspaceId).toBe("two");
    expect(store.directoryReady).toBe(false);
    expect(store.directoryPath).toBe("");
    old.resolve("/stale");
    await refreshing;
    expect(store.refreshing).toBe(true);
    expect(store.directoryPath).toBe("");
    current.resolve("/two");
    await switching;
    expect(store.directoryPath).toBe("/two");
    expect(store.refreshing).toBe(false);
  });

  it("does not show a late directory failure in a newer workspace", async () => {
    const old = deferred<string>();
    const directory = vi.fn().mockImplementationOnce(async () => {
      await old.promise;
      throw new Error("WORKSPACE_DIRECTORY_MISSING");
    }).mockResolvedValue("/new");
    vi.stubGlobal("vela", { workspaceManagement: { directory } });
    const store = useWorkspaceManagementStore();
    const first = store.load("first");
    await store.load("new");
    old.resolve("");
    await first;
    expect(store.directoryIssue).toBeUndefined();
    expect(store.directoryPath).toBe("/new");
    expect(store.directoryReady).toBe(true);
    expect(store.error).toBe("");
  });

  it("reports ordinary failures without sending the user to reconnect", async () => {
    const directory = vi.fn().mockRejectedValueOnce(new Error("Error invoking remote method 'workspace-management:directory': Error: disconnected"))
      .mockResolvedValue("/restored");
    vi.stubGlobal("vela", { workspaceManagement: { directory } });
    const store = useWorkspaceManagementStore();
    await store.load("one");
    expect(store.error).toBe("disconnected");
    expect(store.directoryIssue).toBeUndefined();
    expect(store.directoryReady).toBe(false);
    await store.load("one");
    expect(store.error).toBe("");
    expect(store.directoryReady).toBe(true);
  });

  it("ignores directory results after the page closes", async () => {
    const pending = deferred<string>();
    vi.stubGlobal("vela", { workspaceManagement: { directory: () => pending.promise } });
    const store = useWorkspaceManagementStore();
    const opening = store.load("one");
    store.dispose();
    pending.resolve("/stale");
    await opening;
    expect(store.refreshing).toBe(false);
    expect(store.directoryReady).toBe(false);
    expect(store.directoryPath).toBe("");
  });
});
