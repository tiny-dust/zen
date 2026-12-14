import { useLayoutStore } from "@/stores/layout";
import { shallowMount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

import RightPanelTabs from "@/components/topbar/RightPanelTabs.vue";
import { useRightPanelStore } from "@/stores/right-panel";

vi.mock("@/composables/useBrowserOverlayGuard", () => ({ useBrowserOverlayGuard: vi.fn() }));
vi.mock("@/stores/git", () => ({ useGitStore: () => ({ loading: false }) }));

describe("RightPanelTabs 标签条", () => {
  it("悬停底色与选中下划线分离，保留键盘切换与关闭按钮", async () => {
    const panel = useRightPanelStore();
    panel.ensureTab("errors");
    const wrapper = shallowMount(RightPanelTabs, {
      global: { stubs: { Button: false, Primitive: false } },
    });
    const tabs = wrapper.findAll('[role="tab"]');
    const inactive = tabs[0].element.parentElement;
    const active = tabs[1].element.parentElement;

    expect(inactive?.className).toContain("hover:bg-[var(--color-menu-hover)]");
    expect(active?.className).toContain("after:bg-[var(--color-accent)]");
    expect(tabs[1].classes()).toContain("hover:bg-transparent!");
    expect(tabs[1].classes()).not.toContain("bg-[var(--color-menu-active)]");

    const close = wrapper.get('[role="tablist"] > div:nth-child(2) button[aria-label]');
    expect(close.element.parentElement).toBe(active);

    await tabs[1].trigger("keydown", { key: "ArrowLeft" });
    expect(panel.activeId).toBe("files");
    await close.trigger("click");
    expect(panel.tabs.map((tab) => tab.id)).toEqual(["files"]);
    wrapper.unmount();
  });

  it("固定环境关闭浮层，切换和关闭页签不丢失当前会话", async () => {
    const panel = useRightPanelStore();
    const layout = useLayoutStore();
    layout.toggleInfo();
    panel.toggleEnvironment();
    expect(layout.infoOpen).toBe(false);
    expect(panel.activeId).toBe("environment");
    panel.toggleEnvironment();
    expect(layout.rightCollapsed).toBe(true);
    panel.toggleEnvironment();
    expect(layout.rightCollapsed).toBe(false);
    expect(panel.tabs).toHaveLength(2);
    const wrapper = shallowMount(RightPanelTabs, { global: { stubs: { Button: false, Primitive: false } } });
    await wrapper.get("#panel-tab-environment").trigger("keydown", { key: "Delete" });
    expect(panel.activeId).toBe("files");
    wrapper.unmount();
  });
});
