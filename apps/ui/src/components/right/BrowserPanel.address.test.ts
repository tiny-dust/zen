import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

import BrowserPanel from "@/components/right/BrowserPanel.vue";
import PanelHome from "@/components/right/PanelHome.vue";
import RightPanelTabs from "@/components/topbar/RightPanelTabs.vue";
import { useRightPanelStore } from "@/stores/right-panel";
import { i18n } from "@/locales";
import { useBrowserStore } from "@/stores/browser";

import type { BrowserStatus } from "@vela/shared";

const runningStatus: BrowserStatus = {
  state: "running",
  chromeVersion: "0",
  electronVersion: "0",
  kernelSource: "",
  pageId: 1,
  url: "",
  title: "",
  picking: false,
  visible: false,
  pip: false,
  pipHidden: false,
  canGoBack: false,
  canGoForward: false,
};

function browserMock(overrides: Record<string, unknown> = {}) {
  return {
    status: async () => runningStatus,
    ensureRunning: async () => runningStatus,
    setBounds: async () => runningStatus,
    setVisible: async () => runningStatus,
    focusHost: vi.fn(async () => ({ ok: true })),
    getSettings: async () => ({ userAgent: "", zoomPercent: 100 }),
    open: vi.fn(async (url: string) => ({ ok: true, url, title: "" })),
    onStatus: () => () => undefined,
    onElementPicked: () => () => undefined,
    ...overrides,
  };
}

async function mountPanel(browser = browserMock()) {
  (window as unknown as { vela: unknown }).vela = { browser };
  const wrapper = mount(BrowserPanel, {
    global: { plugins: [createPinia(), i18n], stubs: { teleport: true } },
    attachTo: document.body,
  });
  await flushPromises();
  return { wrapper, browser };
}

const addressInput = (wrapper: ReturnType<typeof mount>) => wrapper.find("input[aria-label=地址栏]");

describe("BrowserPanel 地址栏焦点", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  it("新标签聚焦地址栏，方向键切回原页面，删除后只留目标标签", async () => {
    const page = { id: "one", title: "Example", url: "https://example.com/" };
    const blank = { id: "two", title: "", url: "" };
    const first = { ...runningStatus, ...page, activeTabId: page.id, tabs: [page] };
    const pair = { ...first, tabs: [page, blank] };
    const selectTab = vi.fn(async (_id: string) => pair);
    const closeTab = vi.fn(async (_id: string) => ({ ...runningStatus, activeTabId: blank.id, tabs: [blank] }));
    let state: BrowserStatus = first;
    const browser = browserMock({
      status: async () => state,
      newTab: async () => state = { ...pair, ...blank, activeTabId: blank.id },
      selectTab: async (id: string) => state = await selectTab(id),
      closeTab: async (id: string) => state = await closeTab(id),
    });
    vi.stubGlobal("vela", { browser });
    const panel = useRightPanelStore();
    panel.ensureTab("browser");
    panel.closeTab("files");
    const wrapper = mount({
      components: { BrowserPanel, PanelHome, RightPanelTabs },
      setup: () => ({ panel }),
      template: `<RightPanelTabs /><PanelHome v-if="panel.activeId === 'home'" /><BrowserPanel v-else />`,
    }, { global: { plugins: [i18n], stubs: { teleport: true } }, attachTo: document.body });
    await flushPromises();
    expect(wrapper.get('[role="tab"]').text()).toContain("Example");
    await wrapper.get('[data-add-tool]').trigger("click");
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get(".launch-bar input").element);
    await wrapper.get('[data-launch="browser"]').trigger("click");
    await flushPromises();
    expect(wrapper.findAll('[role="tab"]')).toHaveLength(2);
    expect(document.activeElement).toBe(addressInput(wrapper).element);
    const active = () => wrapper.get('[role="tab"][aria-selected="true"]');
    expect(active().text()).toContain("新标签页");
    await active().trigger("keydown", { key: "ArrowLeft" });
    await flushPromises();
    expect(selectTab).toHaveBeenCalledWith(page.id);
    expect(active().text()).toContain("Example");
    expect(document.activeElement).toBe(active().element);
    expect((addressInput(wrapper).element as HTMLInputElement).value).toBe(page.url);
    await active().trigger("keydown", { key: "Delete" });
    await flushPromises();
    expect(closeTab).toHaveBeenCalledWith(page.id);
    expect(wrapper.findAll('[role="tab"]')).toHaveLength(1);
    expect(active().text()).toContain("新标签页");
    expect(browser.open).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("点击地址栏（DOM 焦点未变、不会触发 focus）也能唤起历史建议并抢回键盘焦点", async () => {
    const { wrapper, browser } = await mountPanel();
    const store = useBrowserStore();
    store.history = [{ url: "https://example.com/", title: "Example", visitedAt: 1 }];
    await flushPromises();

    expect(wrapper.find("[data-browser-suggestions]").exists()).toBe(false);
    await addressInput(wrapper).trigger("pointerdown");
    await flushPromises();

    expect(wrapper.find("[data-browser-suggestions]").exists()).toBe(true);
    expect(browser.focusHost).toHaveBeenCalled();
    wrapper.unmount();
  });

  it("抢焦点引起的 blur 不关闭建议：焦点仍在地址栏就当我没离开", async () => {
    const { wrapper } = await mountPanel();
    const store = useBrowserStore();
    store.history = [{ url: "https://example.com/", title: "Example", visitedAt: 1 }];
    await flushPromises();

    const input = addressInput(wrapper);
    await input.trigger("focus");
    (input.element as HTMLInputElement).focus();
    await flushPromises();
    expect(wrapper.find("[data-browser-suggestions]").exists()).toBe(true);

    // focusHost 回程会让 DOM 失焦一次：blur 事件到达时 relatedTarget 为空
    await input.trigger("blur");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await flushPromises();

    expect(wrapper.find("[data-browser-suggestions]").exists()).toBe(true);
    wrapper.unmount();
  });

  it("失去真实焦点后建议关闭", async () => {
    const { wrapper } = await mountPanel();
    const store = useBrowserStore();
    store.history = [{ url: "https://example.com/", title: "Example", visitedAt: 1 }];
    await flushPromises();

    await addressInput(wrapper).trigger("focus");
    // 真实失焦：焦点去了面板里别的控件（不是掉到 body，那种会被我们抢回来）
    const settingsBtn = wrapper.find("button[aria-label=浏览器设置]");
    (settingsBtn.element as HTMLElement).focus();
    await addressInput(wrapper).trigger("blur");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await flushPromises();

    expect(wrapper.find("[data-browser-suggestions]").exists()).toBe(false);
    wrapper.unmount();
  });
});

describe("BrowserPanel 打开失败", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  it("没有可用页面时回到新标签页，并把错误留在面板上", async () => {
    const browser = browserMock({
      open: vi.fn(async () => ({ ok: false, url: "https://fail.test", title: "", error: "ERR_NAME_NOT_RESOLVED" })),
    });
    const { wrapper } = await mountPanel(browser);
    const store = useBrowserStore();
    store.showHome = true;

    await store.openUrl("https://fail.test");
    await flushPromises();

    expect(store.panelNote).toBe("ERR_NAME_NOT_RESOLVED");
    expect(store.showHome).toBe(true);
    expect(wrapper.text()).toContain("ERR_NAME_NOT_RESOLVED");
    wrapper.unmount();
  });

  it("shows the attempted address and uses it for retry and system-browser fallback", async () => {
    const previous = "https://previous.test/";
    const attempted = "http://localhost:5173?mode=dev";
    const open = vi.fn().mockResolvedValueOnce({ ok: true, url: previous, title: "Previous" })
      .mockResolvedValueOnce({ ok: false, url: attempted, title: "", error: "Connection refused" })
      .mockResolvedValueOnce({ ok: true, url: attempted, title: "Retried" });
    const openExternal = vi.fn().mockResolvedValue({ ok: true });
    const { wrapper } = await mountPanel(browserMock({ open, openExternal }));
    const store = useBrowserStore();
    await store.openUrl(previous);
    await store.openUrl(attempted);
    await addressInput(wrapper).setValue("another address being typed");

    expect(wrapper.text()).toContain(attempted);
    await wrapper.get('button[aria-label="在系统浏览器中打开"]').trigger("click");
    expect(openExternal).toHaveBeenCalledWith(attempted);
    await wrapper.get('button[aria-label="重试打开地址"]').trigger("click");
    await flushPromises();

    expect(open).toHaveBeenLastCalledWith(attempted);
    expect(store.urlInput).toBe("another address being typed");
    wrapper.unmount();
  });
});

it("浏览器设置读取最新值，保存失败保留草稿并能重试，关闭后焦点回到设置入口", async () => {
  const setSettings = vi.fn().mockRejectedValueOnce(new Error("save failed"))
    .mockResolvedValueOnce({ userAgent: "Custom", zoomPercent: 125 });
  const { wrapper } = await mountPanel(browserMock({
    getSettings: async () => ({ userAgent: "Latest", zoomPercent: 125 }), setSettings,
  }));
  const trigger = wrapper.get('button[aria-label="浏览器设置"]');
  await trigger.trigger("click");
  await flushPromises();
  const field = wrapper.get("fieldset input");
  expect((field.element as HTMLInputElement).value).toBe("Latest");
  expect(document.activeElement).toBe(field.element);
  await field.setValue("Custom");
  await field.trigger("keydown", { key: "Enter", isComposing: true });
  expect(setSettings).not.toHaveBeenCalled();
  await field.trigger("keydown", { key: "Enter" });
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain("save failed");
  expect((field.element as HTMLInputElement).value).toBe("Custom");
  await field.trigger("keydown", { key: "Enter" });
  await flushPromises();
  expect(setSettings).toHaveBeenLastCalledWith({ userAgent: "Custom", zoomPercent: 125 });
  expect(wrapper.find("fieldset").exists()).toBe(false);
  expect(document.activeElement).toBe(trigger.element);
  wrapper.unmount();
});
