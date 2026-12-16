import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NAV_RAIL_W, useLayoutStore } from "@/stores/layout";
import { useRightPanelStore } from "@/stores/right-panel";

const setBounds = vi.fn(async () => undefined);

beforeEach(() => {
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("innerHeight", 900);
  setActivePinia(createPinia());
  setBounds.mockClear();
  vi.stubGlobal("vela", { browser: { setBounds } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useRightPanelStore", () => {
  it("初始只有 files tab", () => {
    const store = useRightPanelStore();
    expect(store.tabs.map((item) => item.kind)).toEqual(["files"]);
    expect(store.activeId).toBe("files");
    expect(store.activeTab?.kind).toBe("files");
    expect(store.hasKind("files")).toBe(true);
    expect(store.hasKind("browser")).toBe(false);
  });

  it("activate 只接受已有 tab id", () => {
    const store = useRightPanelStore();
    store.ensureTab("browser");
    store.activate("files");
    expect(store.activeId).toBe("files");
    store.activate("nope");
    expect(store.activeId).toBe("files");
  });

  it("ensureTab 创建新 tab，重复调用只激活不重建", () => {
    const store = useRightPanelStore();
    const created = store.ensureTab("git");
    expect(store.tabs.map((item) => item.kind)).toEqual(["files", "git"]);
    expect(store.activeId).toBe("git");
    expect(created.title).toBe("Git");

    const again = store.ensureTab("git");
    expect(store.tabs).toHaveLength(2);
    expect(again.id).toBe(created.id);
    expect(store.activeId).toBe("git");
  });

  it("ensureTab 顺带展开右栏", () => {
    const layout = useLayoutStore();
    layout.rightCollapsed = true;
    const store = useRightPanelStore();
    store.ensureTab("browser");
    expect(layout.rightCollapsed).toBe(false);
  });

  it.each(["trace", "workspace", "files", "skill"] as const)("opens %s from a narrow-window entry without squeezing the chat", (kind) => {
    vi.stubGlobal("innerWidth", 880);
    const layout = useLayoutStore();
    layout.syncViewport();
    expect(layout.rightCollapsed).toBe(true);
    useRightPanelStore().ensureTab(kind);
    expect(layout.rightCollapsed).toBe(false);
    expect(layout.leftCollapsed).toBe(true);
    expect(880 - NAV_RAIL_W - layout.rightWidth - 18).toBeGreaterThanOrEqual(420);
  });

  it("opens a side chat through the same narrow-window layout policy", () => {
    vi.stubGlobal("innerWidth", 880);
    const layout = useLayoutStore();
    layout.syncViewport();
    const panel = useRightPanelStore();
    panel.ensureSideChat({ id: "side-chat", title: "Side chat" });
    expect(panel.activeTab?.kind).toBe("side-chat");
    expect(layout.rightCollapsed).toBe(false);
    expect(layout.leftCollapsed).toBe(true);
    expect(880 - NAV_RAIL_W - layout.rightWidth - 18).toBeGreaterThanOrEqual(420);
  });

  it("closeTab 最后一个 tab 不可关闭", () => {
    const store = useRightPanelStore();
    store.closeTab("files");
    expect(store.tabs).toHaveLength(1);
    expect(store.activeId).toBe("files");
  });

  it("closeTab 未知 id 无操作", () => {
    const store = useRightPanelStore();
    store.ensureTab("browser");
    store.closeTab("nope");
    expect(store.tabs).toHaveLength(2);
  });

  it("关闭活动 tab 时切到邻近 tab", () => {
    const store = useRightPanelStore();
    store.ensureTab("git");
    store.ensureTab("browser");
    // tabs: files, git, browser（active=browser）
    store.closeTab("browser");
    expect(store.activeId).toBe("git");
    expect(store.tabs.map((item) => item.kind)).toEqual(["files", "git"]);
  });

  it("关闭非活动 tab 保持当前激活", () => {
    const store = useRightPanelStore();
    store.ensureTab("git");
    store.activate("files");
    store.closeTab("git");
    expect(store.activeId).toBe("files");
    expect(store.tabs.map((item) => item.kind)).toEqual(["files"]);
  });

  it("关闭浏览器 tab 立即隐藏原生视图", async () => {
    const store = useRightPanelStore();
    store.ensureTab("browser");
    store.ensureTab("files");
    store.closeTab("browser");
    await Promise.resolve();
    expect(setBounds).toHaveBeenCalledWith(null, false);
    expect(store.hasKind("browser")).toBe(false);
  });

  it("setBounds 失败被吞掉，不影响关闭", async () => {
    setBounds.mockRejectedValueOnce(new Error("ipc down"));
    const store = useRightPanelStore();
    store.ensureTab("browser");
    store.ensureTab("files");
    expect(() => store.closeTab("browser")).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(setBounds).toHaveBeenCalledWith(null, false);
  });

  it("activeId 指向缺失 tab 时 activeTab 为 null", () => {
    const store = useRightPanelStore();
    store.activeId = "ghost";
    expect(store.activeTab).toBeNull();
  });

  it("关闭非浏览器 tab 不碰原生视图", () => {
    const store = useRightPanelStore();
    store.ensureTab("git");
    store.closeTab("git");
    expect(setBounds).not.toHaveBeenCalled();
  });

  it("trace tab：标题取 trace 文案，重复打开只激活", () => {
    const store = useRightPanelStore();
    const created = store.ensureTab("trace");
    expect(created.kind).toBe("trace");
    expect(created.title).toBe("运行轨迹");
    store.activate("files");
    store.ensureTab("trace");
    expect(store.tabs).toHaveLength(2);
    expect(store.activeTab?.kind).toBe("trace");
  });

  it("revealFile 记录待定位路径并确保 files tab", () => {
    const store = useRightPanelStore();
    store.ensureTab("browser");
    store.revealFile("/a/b.ts");
    expect(store.pendingReveal).toBe("/a/b.ts");
    expect(store.activeTab?.kind).toBe("files");
  });
});

describe("useRightPanelStore 工作区分桶", () => {
  it("bindWorkspaceScope：切走暂存 Tab 布局，切回恢复（同工作区会话共享）", () => {
    const store = useRightPanelStore();
    store.bindWorkspaceScope("s1");
    store.ensureTab("browser");
    store.ensureTab("git");
    expect(store.tabs.map((item) => item.kind)).toEqual(["files", "browser", "git"]);

    // 切到工作区 s2：回到默认 files 布局
    store.bindWorkspaceScope("s2");
    expect(store.tabs.map((item) => item.kind)).toEqual(["files"]);
    expect(store.activeId).toBe("files");

    // 工作区 s2 自己开了 git
    store.ensureTab("git");

    // 切回 s1：恢复 browser + git，s2 的布局留在自己的桶里
    store.bindWorkspaceScope("s1");
    expect(store.tabs.map((item) => item.kind)).toEqual(["files", "browser", "git"]);
    expect(store.activeTab?.kind).toBe("git");

    store.bindWorkspaceScope("s2");
    expect(store.tabs.map((item) => item.kind)).toEqual(["files", "git"]);
  });

  it("未绑定时行为不变（默认 files）", () => {
    const store = useRightPanelStore();
    expect(store.tabs.map((item) => item.kind)).toEqual(["files"]);
  });
});

describe("workspace management in the right panel", () => {
  it("opens one management tab without taking the central chat away", async () => {
    const { useWorkbenchPageStore } = await import("@/stores/workbench-page");
    const page = useWorkbenchPageStore(); const panel = useRightPanelStore();
    useLayoutStore().rightCollapsed = true;
    page.openWorkspace("workspace-A"); page.openWorkspace("workspace-A");
    expect(page.page).toBe("chat");
    expect(panel.activeTab?.kind).toBe("workspace");
    expect(panel.tabs.filter(tab => tab.kind === "workspace")).toHaveLength(1);
    expect(panel.workspaceTargetId).toBe("workspace-A");
    expect(useLayoutStore().rightCollapsed).toBe(false);
  });
  it("does not carry a management tab, targets, layout or a late file reveal into another workspace", () => {
    const panel = useRightPanelStore();
    const layout = useLayoutStore();
    panel.bindWorkspaceScope("A", "one");
    panel.revealFile("/A/file.ts");
    panel.openSkill("A skill", "/A/skill");
    panel.openDiscussion({ sessionId: "one", discussionId: "boardA" });
    panel.openWorkspace("A");
    layout.setRightWidth(373);
    layout.toggleRight();

    panel.bindWorkspaceScope("B", "two");
    expect(panel.tabs.map(tab => tab.id)).toEqual(["files"]);
    expect(panel.workspaceTargetId).toBe("");
    expect(panel.pendingReveal).toBe("");
    expect(panel.skillPreview).toBeNull();
    expect(panel.discussionTarget).toBeNull();
    expect(layout.rightCollapsed).toBe(false);
    expect(layout.rightWidth).toBe(480);
    panel.openWorkspace("B");
    panel.ensureTab("git");

    panel.bindWorkspaceScope("A", "one");
    expect(panel.activeId).toBe("workspace");
    expect(panel.workspaceTargetId).toBe("A");
    expect(panel.pendingReveal).toBe("/A/file.ts");
    expect(panel.skillPreview).toEqual({ name: "A skill", dir: "/A/skill" });
    expect(panel.discussionTarget?.discussionId).toBe("boardA");
    expect(layout.rightCollapsed).toBe(true);
    expect(layout.rightWidth).toBe(373);
    panel.bindWorkspaceScope("B", "two");
    expect(panel.activeId).toBe("git");
    expect(panel.workspaceTargetId).toBe("B");
  });

  it("keeps temporary trace sizing and narrow info popups out of the next workspace", () => {
    const panel = useRightPanelStore();
    const layout = useLayoutStore();
    panel.bindWorkspaceScope("A");
    layout.setRightWidth(359);
    layout.enterTraceFocus();
    layout.infoOpen = true;
    expect(layout.sessionOpen).toBe(false);
    panel.bindWorkspaceScope("B");
    expect(layout.sessionOpen).toBe(true);
    expect(layout.infoOpen).toBe(false);
    layout.sessionOpen = false;
    panel.bindWorkspaceScope("A");
    expect(layout.sessionOpen).toBe(true);
    expect(layout.rightWidth).toBe(359);
    panel.bindWorkspaceScope("B");
    expect(layout.sessionOpen).toBe(false);
  });

  it("restores side conversations only for their workspace and parent session even while collapsed", () => {
    const panel = useRightPanelStore();
    panel.bindWorkspaceScope("A", "one");
    panel.ensureSideChat({ id: "a", title: "A" });
    useLayoutStore().toggleRight();
    panel.bindWorkspaceScope("B", "one");
    expect(panel.sideChatTabIds).toEqual([]);
    panel.ensureSideChat({ id: "b", title: "B" });
    panel.bindWorkspaceScope("A", "two");
    expect(panel.sideChatTabIds).toEqual([]);
    panel.bindWorkspaceScope("A", "one");
    expect(panel.sideChatTabIds).toEqual(["side-chat:a"]);
    expect(panel.activeId).toBe("side-chat:a");
    panel.bindWorkspaceScope("", "three");
    expect(panel.workspaceScope).toBe("common");
    expect(panel.sideChatTabIds).toEqual([]);
    panel.bindWorkspaceScope("B", "one");
    expect(panel.activeId).toBe("side-chat:b");
  });
});
