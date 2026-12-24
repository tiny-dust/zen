import { shallowMount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

import { i18n } from "@/locales";
import RightPanelTabs from "@/components/topbar/RightPanelTabs.vue";
import { useRightPanelStore } from "@/stores/right-panel";

vi.mock("@/composables/useBrowserOverlayGuard", () => ({ useBrowserOverlayGuard: vi.fn() }));
vi.mock("@/stores/git", () => ({ useGitStore: () => ({ loading: false }) }));

describe("RightPanelTabs 标签条", () => {
  it("滚轮仅在溢出时滚动标签区，保留缩放手势", () => {
    const wrapper = shallowMount(RightPanelTabs);
    const strip = wrapper.get('[role="tablist"]').element as HTMLElement;
    const wheel = (ctrlKey = false) => {
      const event = new WheelEvent("wheel", { cancelable: true, deltaY: 24 });
      // happy-dom 的 WheelEvent 构造器不透传修饰键。
      Object.defineProperty(event, "ctrlKey", { value: ctrlKey });
      return strip.dispatchEvent(event);
    };
    expect(wheel()).toBe(true);
    Object.defineProperties(strip, { clientWidth: { value: 120 }, scrollWidth: { value: 240 } });
    expect(wheel(true)).toBe(true);
    expect(wheel()).toBe(false);
    expect(strip.scrollLeft).toBe(24);
    wrapper.unmount();
  });

  it("标签后紧跟新增，侧边对话和折叠在末尾", () => {
    const wrapper = shallowMount(RightPanelTabs, {
      global: { stubs: {
        Button: false, Primitive: false,
        DropdownMenu: { inheritAttrs: false, template: "<slot />" },
        DropdownMenuTrigger: { inheritAttrs: false, template: "<slot />" },
      } },
    });
    const controls = wrapper.findAll('[role="tablist"], [data-add-tool], [data-testid="side-chat-menu"], [data-collapse-tools]');
    expect(controls.map(item => item.attributes("aria-label"))).toEqual([
      i18n.global.t("panels.panelAria"), i18n.global.t("panels.openPanel"),
      i18n.global.t("sideChat.newChat"), i18n.global.t("panels.collapsePanel"),
    ]);
    wrapper.unmount();
  });

  it("同一圆角容器独占 hover/选中背景，保留键盘切换与关闭按钮", async () => {
    const panel = useRightPanelStore();
    panel.ensureTab("errors");
    const wrapper = shallowMount(RightPanelTabs, {
      global: { stubs: { Button: false, Primitive: false } },
    });
    const tabs = wrapper.findAll('[role="tab"]');
    const inactive = tabs[0].element.parentElement;
    const active = tabs[1].element.parentElement;

    expect(inactive?.className).toContain("hover:bg-[var(--color-menu-hover)]");
    expect(active?.className).toContain("bg-[var(--color-menu-active)]");
    expect(tabs[1].classes()).toContain("hover:bg-transparent!");
    expect(tabs[1].classes()).not.toContain("bg-[var(--color-menu-active)]");

    const close = wrapper.get('[role="tablist"] > div:nth-child(2) button[aria-label]:not([role=tab])');
    expect(close.element.parentElement).toBe(active);

    await tabs[1].trigger("keydown", { key: "ArrowLeft" });
    expect(panel.activeId).toBe("files");
    await close.trigger("click");
    expect(panel.tabs.map((tab) => tab.id)).toEqual(["files"]);
    panel.ensureTab("errors");
    await wrapper.vm.$nextTick();
    await wrapper.get("#panel-tab-errors").trigger("keydown", { key: "Delete" });
    expect(panel.activeId).toBe("files");
    await wrapper.get("#panel-tab-files").trigger("keydown", { key: "Delete" });
    expect(panel.tabs.map((tab) => tab.id)).toEqual(["files"]);
    wrapper.unmount();
  });
});
