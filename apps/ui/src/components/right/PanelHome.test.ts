import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import BrowserPanel from "./BrowserPanel.vue";
import PanelHome from "./PanelHome.vue";
import { useRightPanelStore } from "@/stores/right-panel";
import { useBrowserStore } from "@/stores/browser";
import { emptyStatus } from "@/stores/browser-utils";

describe("工具起始页", () => {
  beforeEach(() => {
    vi.stubGlobal("vela", {});
    useRightPanelStore().openHome();
  });

  it("展示工具，打开已有面板不重复创建，Esc 回到来源标签", async () => {
    const right = useRightPanelStore();
    const wrapper = mount(PanelHome);
    expect(wrapper.findAll("[data-launch]")).toHaveLength(12);
    await wrapper.get('[data-launch="git"]').trigger("click");
    right.activate("files");
    right.openHome();
    await wrapper.get("input").trigger("keydown", { key: "Escape" });
    expect(right.activeId).toBe("files");
    right.openHome();
    await wrapper.get('[data-launch="git"]').trigger("click");
    expect(right.tabs.map(t => t.id)).toEqual(["files", "git"]);
    expect(right.activeId).toBe("git");
    wrapper.unmount();
  });

  it("切回起始页保留地址草稿，关闭后清空", async () => {
    const right = useRightPanelStore();
    const first = mount(PanelHome);
    await first.get("input").setValue("localhost:3000");
    right.activate("files");
    first.unmount();
    right.openHome();
    const second = mount(PanelHome);
    expect(second.get("input").element.value).toBe("localhost:3000");
    second.unmount();
    right.closeTab("home");
    right.openHome();
    expect(right.activeTab?.addressDraft).toBeUndefined();
  });

  it("复用原生空白页，打开相同网址也可多开，工具和网页交错保序", async () => {
    const right = useRightPanelStore();
    const browser = useBrowserStore();
    const blank = (id: string) => ({ id, title: "", url: "" });
    const state = { ...emptyStatus(), activeTabId: "a", tabs: [blank("a")] };
    const open = vi.fn(async (url: string) => ({ url, ok: true, title: "A" }));
    const newTab = vi.fn(async () => ({ ...state, activeTabId: "b", tabs: [...state.tabs, blank("b")] }));
    vi.stubGlobal("vela", { browser: { status: async () => state, newTab, open } });
    const wrapper = mount(PanelHome);
    await wrapper.get("input").setValue("localhost:8080");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(open).toHaveBeenCalledWith("http://localhost:8080");
    expect(newTab).not.toHaveBeenCalled();
    right.ensureTab("git");
    right.openHome();
    await browser.openFromHome("localhost:8080");
    expect(newTab).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledTimes(2);
    expect(right.tabs.map(t => t.browserId ?? t.kind)).toEqual(["files", "a", "git", "b"]);
    right.syncBrowserTabs({ ...state, activeTabId: "a", tabs: [{ ...blank("a"), title: "A+" }] });
    expect(right.activeId).toBe("git");
    expect(right.tabs[1].title).toBe("A+");
    right.syncBrowserTabs({ ...state, activeTabId: "c", tabs: [blank("c")] });
    expect(right.tabs.map(t => t.kind)).toEqual(["files", "git"]);
    wrapper.unmount();
  });

  it("主进程自动补空白页不会复活已关闭的最后一个网页", () => {
    const right = useRightPanelStore();
    right.ensureTab("browser");
    right.closeTab("files");
    right.closeTab("home");
    const page = { id: "a", url: "https://example.com", title: "A" };
    right.syncBrowserTabs({ ...emptyStatus(), activeTabId: "a", tabs: [page] });
    right.syncBrowserTabs({ ...emptyStatus(), activeTabId: "b", tabs: [{ id: "b", url: "about:blank", title: "" }] });
    expect(right.tabs.map(t => t.id)).toEqual(["home"]);
    expect(right.activeId).toBe("home");
  });

  it("地址栏聚焦展示历史联想，输入过滤后回车直接打开选中项", async () => {
    const browser = useBrowserStore();
    browser.history = [
      { url: "https://github.com/vela", title: "GitHub", visitedAt: 2 },
      { url: "https://example.com/", title: "Example", visitedAt: 1 },
    ];
    const blank = { id: "a", title: "", url: "" };
    const state = { ...emptyStatus(), activeTabId: "a", tabs: [blank] };
    const open = vi.fn(async (url: string) => ({ ok: true, url, title: "GitHub" }));
    const newTab = vi.fn(async () => state);
    vi.stubGlobal("vela", { browser: { status: async () => state, newTab, open } });
    const wrapper = mount(PanelHome);

    await wrapper.get("input").trigger("focus");
    await flushPromises();
    const list = wrapper.get("[data-browser-suggestions]");
    expect(list.findAll('[role="option"]')).toHaveLength(2);

    await wrapper.get("input").setValue("github");
    await flushPromises();
    expect(wrapper.get('[role="option"][aria-selected="true"]').text()).toContain("GitHub");
    await wrapper.get("input").trigger("keydown", { key: "Enter" });
    await flushPromises();

    expect(open).toHaveBeenCalledWith("https://github.com/vela");
    wrapper.unmount();
  });

  it("起始页提交地址后直接进入加载中的页面视图，不再停留历史列表", async () => {
    const right = useRightPanelStore();
    const browser = useBrowserStore();
    browser.history = [{ url: "https://example.com/", title: "Example", visitedAt: 1 }];
    const blank = { id: "a", title: "", url: "" };
    const state = { ...emptyStatus(), activeTabId: "a", tabs: [blank] };
    let resolveOpen!: (value: unknown) => void;
    const open = vi.fn((_url: string) => new Promise((resolve) => { resolveOpen = resolve; }));
    vi.stubGlobal("vela", {
      browser: {
        status: async () => state,
        newTab: vi.fn(async () => state),
        open,
        setBounds: async () => state,
        focusHost: vi.fn(async () => ({ ok: true })),
        onStatus: () => () => undefined,
        onElementPicked: () => () => undefined,
      },
    });
    const wrapper = mount({
      components: { BrowserPanel, PanelHome },
      setup: () => ({ right }),
      template: `<PanelHome v-if="right.activeTab?.kind === 'home'" /><BrowserPanel v-else />`,
    }, { attachTo: document.body });

    await wrapper.get("input").setValue("https://loading.test");
    await wrapper.get("form").trigger("submit");
    await flushPromises();

    expect(browser.showHome).toBe(false);
    expect(wrapper.find("[data-browser-view-host]").exists()).toBe(true);
    expect(wrapper.find("[data-browser-suggestions]").exists()).toBe(false);

    resolveOpen({ ok: true, url: "https://loading.test/", title: "Loading" });
    await flushPromises();
    expect(browser.showHome).toBe(false);
    wrapper.unmount();
  });

  it("等待 IPC 时改选工具不触发迟到的导航", async () => {
    const right = useRightPanelStore();
    const open = vi.fn();
    vi.stubGlobal("vela", { browser: { status: async () => emptyStatus(), newTab: vi.fn(), open } });
    const task = useBrowserStore().openFromHome("localhost:8080");
    right.activate("files");
    expect(await task).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });
});
