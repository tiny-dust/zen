import { flushPromises, mount, shallowMount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

import BrowserPanel from "@/components/right/BrowserPanel.vue";
import { emptyStatus } from "@/stores/browser-utils";
import { useBrowserStore } from "@/stores/browser";

import type { BrowserStatus } from "@vela/shared";

describe("BrowserPanel", () => {
  it("有最近标注时不显示底部卡片，仍保留标注入口", () => {
    const browser = useBrowserStore();
    browser.lastPicked = {
      selector: "#submit",
      selectorCandidates: [],
      tag: "button",
      id: "submit",
      className: "",
      text: "提交",
      name: "",
      type: "",
      placeholder: "",
      ariaLabel: "",
      role: "",
      href: "",
      rect: { x: 0, y: 0, width: 80, height: 30 },
      pageUrl: "https://example.com",
      pageTitle: "Example",
    };

    const wrapper = shallowMount(BrowserPanel, {
      global: { stubs: { Button: false, Primitive: false } },
    });

    expect(browser.lastPicked?.selector).toBe("#submit");
    expect(wrapper.text()).not.toContain("最近标注");
    expect(wrapper.html()).not.toContain("#submit");
    expect(wrapper.find('[aria-label="标注"]').exists()).toBe(true);
    wrapper.unmount();
  });
});

function diagStatus(overrides: Partial<BrowserStatus> = {}): BrowserStatus {
  return { ...emptyStatus(), state: "running", url: "https://example.test/", ...overrides };
}

/** 挂载面板并把主进程模拟状态装进 store（诊断字段由参数决定，模拟新/旧主进程） */
async function mountWithStatus(status: BrowserStatus) {
  const setVisible = vi.fn(async () => status);
  const reload = vi.fn(async () => ({ ok: true }));
  (window as unknown as { vela: unknown }).vela = {
    browser: {
      status: async () => status,
      ensureRunning: async () => status,
      setBounds: async () => status,
      setVisible,
      reload,
      focusHost: vi.fn(async () => ({ ok: true })),
      getSettings: async () => ({ userAgent: "", zoomPercent: 100 }),
      onStatus: () => () => undefined,
      onElementPicked: () => () => undefined,
    },
  };
  const wrapper = mount(BrowserPanel, { attachTo: document.body });
  await flushPromises();
  const store = useBrowserStore();
  store.showHome = false;
  store.status = status;
  await flushPromises();
  return { wrapper, store, setVisible, reload };
}

describe("BrowserPanel 页面可见性提示", () => {
  it("窄栏给导航结果留出宽度，同时可查看完整内核版本", async () => {
    const { wrapper, store } = await mountWithStatus(diagStatus({ electronVersion: "44.3.0", chromeVersion: "152.0.0.0" }));
    store.panelNote = "已打开本地页面";
    await flushPromises();
    const status = wrapper.get('[role="status"][title="已打开本地页面"]');
    expect(status.text()).toBe("已打开本地页面");
    const kernel = wrapper.get('[title^="Electron 44"]');
    expect(kernel.classes()).toContain("max-w-[42%]");
    store.panelNote = "";
    await flushPromises();
    expect(kernel.classes()).not.toContain("max-w-[42%]");
    wrapper.unmount();
  });

  it.each(["detached", "hidden", "no-window", "crashed", "pip-moved"] as const)(
    "hiddenReason=%s 时按原因显示提示条",
    async (reason) => {
      const { wrapper } = await mountWithStatus(
        diagStatus({ pageAlive: true, attached: false, hiddenReason: reason }),
      );

      const banner = wrapper.find("[data-browser-visibility-banner]");
      expect(banner.exists()).toBe(true);
      expect(banner.attributes("data-reason")).toBe(reason);
      expect(banner.text().trim()).not.toBe("");
      wrapper.unmount();
    },
  );

  it("主进程确认已挂载可见时不显示提示条", async () => {
    const { wrapper } = await mountWithStatus(
      diagStatus({ pageAlive: true, attached: true, hiddenReason: null }),
    );

    expect(wrapper.find("[data-browser-visibility-banner]").exists()).toBe(false);
    wrapper.unmount();
  });

  it("activeScope 与渲染层工作区不同时按 other-workspace 处理（即使 attached 为 true）", async () => {
    const { wrapper, store } = await mountWithStatus(
      diagStatus({ pageAlive: true, attached: true, hiddenReason: null }),
    );
    store.bindWorkspaceScope("ws-a");
    await flushPromises();
    // 切工作区会把面板状态还原成新工作区的桶（新标签页），这里继续展示页面
    store.showHome = false;
    store.status = diagStatus({ pageAlive: true, attached: true, hiddenReason: null, activeScope: "ws-b" });
    await flushPromises();

    const banner = wrapper.find("[data-browser-visibility-banner]");
    expect(banner.attributes("data-reason")).toBe("other-workspace");
    // 切工作区不是这个提示条的按钮：交给用户切回或重新打开
    expect(banner.attributes("data-action")).toBe("none");
    wrapper.unmount();
  });

  it("视图被隐藏时点「重新显示」走现有 setVisible(true)", async () => {
    const { wrapper, setVisible } = await mountWithStatus(
      diagStatus({ pageAlive: true, attached: false, hiddenReason: "detached" }),
    );

    await wrapper.get('[data-browser-visibility-action="show"]').trigger("click");
    await flushPromises();

    expect(setVisible).toHaveBeenCalledWith(true);
    wrapper.unmount();
  });

  it("页面崩溃时按原因重新打开（走 reload）", async () => {
    const { wrapper, reload } = await mountWithStatus(
      diagStatus({ pageAlive: false, attached: false, hiddenReason: "crashed" }),
    );

    const banner = wrapper.find("[data-browser-visibility-banner]");
    expect(banner.attributes("data-action")).toBe("reopen");
    await wrapper.get('[data-browser-visibility-action="reopen"]').trigger("click");
    await flushPromises();

    expect(reload).toHaveBeenCalled();
    wrapper.unmount();
  });

  it("旧主进程没有诊断字段时按 unknown 提示，不谎报已打开", async () => {
    const { wrapper } = await mountWithStatus(diagStatus());

    const banner = wrapper.find("[data-browser-visibility-banner]");
    expect(banner.attributes("data-reason")).toBe("unknown");
    expect(banner.attributes("data-action")).toBe("none");
    expect(banner.text()).not.toContain("已打开");
    wrapper.unmount();
  });
});
