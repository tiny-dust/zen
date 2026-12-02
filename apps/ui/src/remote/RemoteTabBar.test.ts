import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import RemoteTabBar from "./RemoteTabBar.vue";

const items = [
  { id: "common", label: "公共区" },
  { id: "workspaces", label: "工作区" },
  { id: "asks", label: "问询", badge: 3 },
  { id: "settings", label: "设置", badge: 120 },
];

function mountBar(active = "workspaces") {
  return mount(RemoteTabBar, { props: { items, active } });
}

describe("RemoteTabBar", () => {
  it("渲染全部入口，仅当前项带 aria-current", () => {
    const wrapper = mountBar();
    expect(wrapper.findAll(".remote-tab-label").map((item) => item.text())).toEqual(["公共区", "工作区", "问询", "设置"]);
    const current = wrapper.findAll(".remote-tab").filter((tab) => tab.attributes("aria-current") === "page");
    expect(current).toHaveLength(1);
    expect(current[0].text()).toContain("工作区");
  });

  it("badge>0 显示角标并封顶 99+，为 0 或缺失时不渲染", () => {
    const wrapper = mountBar();
    const badges = wrapper.findAll(".remote-tab-badge").map((badge) => badge.text());
    expect(badges).toEqual(["3", "99+"]);

    const noBadge = mount(RemoteTabBar, {
      props: { items: [{ id: "asks", label: "问询", badge: 0 }], active: "asks" },
    });
    expect(noBadge.find(".remote-tab-badge").exists()).toBe(false);
  });

  it("点击发出 select，按钮可键盘聚焦", async () => {
    const wrapper = mountBar();
    const tabs = wrapper.findAll(".remote-tab");
    expect(tabs.every((tab) => tab.element.tagName === "BUTTON")).toBe(true);
    expect(tabs.every((tab) => tab.attributes("disabled") === undefined)).toBe(true);
    await tabs[2].trigger("click");
    expect(wrapper.emitted("select")).toEqual([["asks"]]);
  });
});
