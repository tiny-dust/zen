import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

import WindowControls from "@/components/topbar/WindowControls.vue";
import AppTitlebar from "@/components/topbar/AppTitlebar.vue";
import { i18n } from "@/locales";
import { NAV_RAIL_W, useLayoutStore } from "@/stores/layout";
import { useRightPanelStore } from "@/stores/right-panel";
import { useWorkbenchPageStore } from "@/stores/workbench-page";

vi.mock("@/stores/chat", () => ({ useChatStore: () => ({ newTask: vi.fn() }) }));
vi.mock("@/stores/terminal", () => ({ useTerminalStore: () => ({ ensureForWorkspace: vi.fn() }) }));

function mountBar(attachTo?: HTMLElement) {
  return mount(AppTitlebar, {
    attachTo,
    props: { isWide: true },
    global: {
      plugins: [i18n],
      stubs: {
        Button: { template: "<button v-bind=\"$attrs\"><slot /></button>" },
        SessionSwitcher: true,
        SystemInfoButton: true,
        OpenWithButton: true,
        RightPanelTabs: true,
        WindowControls: true,
      },
    },
  });
}

describe("AppTitlebar 三段与下方分栏对齐", () => {
  it("折叠会话后焦点随按钮移至中区，恢复时回到左区", async () => {
    const wrapper = mountBar(document.body);
    try {
      for (const zone of ["center", "left"]) {
        const trigger = wrapper.get("[data-toggle-sessions]");
        (trigger.element as HTMLElement).focus();
        await trigger.trigger("click");
        await wrapper.vm.$nextTick();
        const moved = wrapper.get(`[data-zone="${zone}"] [data-toggle-sessions]`);
        expect(document.activeElement).toBe(moved.element);
        expect(moved.attributes("aria-expanded")).toBe(String(zone === "left"));
      }
    } finally {
      wrapper.unmount();
    }
  });

  it("Windows 使用可用标题栏外的宽度预留窗口按钮，几何变化后更新", () => {
    const overlay = new EventTarget();
    let trail = 138;
    Object.assign(overlay, { visible: true, getTitlebarAreaRect: () => ({ width: window.innerWidth - trail }) });
    vi.stubGlobal("vela", { window: { getPlatform: () => "win32" } });
    vi.stubGlobal("navigator", { windowControlsOverlay: overlay });
    const controls = mount(WindowControls);
    const style = document.documentElement.style;
    try {
      expect(style.getPropertyValue("--titlebar-trail")).toBe("138px");
      trail = 116;
      overlay.dispatchEvent(new Event("geometrychange"));
      expect(style.getPropertyValue("--titlebar-trail")).toBe("116px");
    } finally {
      controls.unmount();
      vi.unstubAllGlobals();
    }
  });

  it("工作集成显示标题，异常入口回到会话并展开唯一的异常标签", async () => {
    const pages = useWorkbenchPageStore();
    const layout = useLayoutStore();
    const panel = useRightPanelStore();
    layout.toggleRight();
    pages.open("workIntegration");
    const wrapper = mountBar();
    expect(wrapper.get('[data-zone="center-left"]').text()).toBe(i18n.global.t("workIntegration.title"));
    await wrapper.get("[data-show-errors]").trigger("click");
    expect(pages.page).toBe("chat");
    expect(layout.rightCollapsed).toBe(false);
    expect(panel.activeTab?.kind).toBe("errors");
    await wrapper.get("[data-show-errors]").trigger("click");
    expect(panel.tabs.filter(tab => tab.kind === "errors")).toHaveLength(1);
    wrapper.unmount();
  });

  it("环境信息按宽度切换停靠列或弹出层", async () => {
    const layout = useLayoutStore();
    const wrapper = mountBar();
    const info = wrapper.get("[data-session-info-trigger]");
    await info.trigger("click");
    expect(layout.sessionOpen).toBe(false);
    await wrapper.setProps({ isWide: false });
    await info.trigger("click");
    expect(layout.infoOpen).toBe(true);
    expect(info.attributes("aria-expanded")).toBe("true");
    wrapper.unmount();
  });

  it("左段宽度 = 轨道 + 会话面板，右段宽度 = 右栏宽度", () => {
    const layout = useLayoutStore();
    const wrapper = mountBar();

    const left = wrapper.get('[data-zone="left"]');
    const right = wrapper.get('[data-zone="right"]');
    expect(left.attributes("style")).toContain(`width: ${NAV_RAIL_W + layout.panelWidth}px`);
    expect(right.attributes("style")).toContain(`width: ${layout.rightWidth}px`);

    wrapper.unmount();
  });

  it("右栏收起时不留右段，只留原生窗口按钮占位", () => {
    const layout = useLayoutStore();
    layout.toggleRight();
    const wrapper = mountBar();

    expect(wrapper.find('[data-zone="right"]').exists()).toBe(false);
    expect(wrapper.find('[data-zone="left"]').exists()).toBe(true);
    expect(wrapper.find('[data-zone="center"]').exists()).toBe(true);

    wrapper.unmount();
  });

  it("会话面板收起时左段只剩轨道宽度", () => {
    const layout = useLayoutStore();
    layout.toggleLeft();
    const wrapper = mountBar();

    expect(wrapper.get('[data-zone="left"]').attributes("style")).toContain(`width: ${NAV_RAIL_W}px`);

    wrapper.unmount();
  });

  it("整页模式下不渲染右栏标签段", () => {
    useWorkbenchPageStore().open("skills");
    const wrapper = mountBar();

    expect(wrapper.find('[data-zone="right"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("中段两端对齐：标题在左组，会话操作在右组", () => {
    const wrapper = mountBar();
    const t = i18n.global.t;

    const center = wrapper.get('[data-zone="center"]');
    expect(center.classes()).toContain("justify-between");

    const left = wrapper.get('[data-zone="center-left"]');
    const actions = wrapper.get('[data-zone="center-actions"]');
    // 左组贴内容区左边界：会话名可下拉
    expect(left.find("session-switcher-stub").exists()).toBe(true);
    // 右组贴内容区右边界：新建/会话信息/在 App 打开/终端
    expect(actions.find(`button[aria-label="${t("shell.newChat")}"]`).exists()).toBe(true);
    expect(actions.find(`button[aria-label="${t("shell.terminal")}"]`).exists()).toBe(true);

    // 顺序：左组在前、操作组在后，中间没有别的同级节点
    expect(center.element.firstElementChild).toBe(left.element);
    expect(center.element.lastElementChild).toBe(actions.element);

    wrapper.unmount();
  });

  it("窄窗口不重叠：标题缩略、操作组不收缩", () => {
    const wrapper = mountBar();

    expect(wrapper.get('[data-zone="center-left"]').classes()).toContain("min-w-0");
    expect(wrapper.get('[data-zone="center-actions"]').classes()).toContain("flex-none");

    wrapper.unmount();
  });

  it("整页模式同样左对齐，右侧没有操作组", () => {
    useWorkbenchPageStore().open("skills");
    const wrapper = mountBar();

    const center = wrapper.get('[data-zone="center"]');
    expect(center.classes()).toContain("justify-between");
    expect(wrapper.get('[data-zone="center-left"]').text()).toBe(i18n.global.t("sidebar.skills"));
    expect(wrapper.find('[data-zone="center-actions"]').exists()).toBe(false);

    wrapper.unmount();
  });
});
