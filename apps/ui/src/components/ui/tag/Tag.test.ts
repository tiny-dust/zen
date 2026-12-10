import { mount } from "@vue/test-utils";
import { h } from "vue";
import { describe, expect, it, vi } from "vitest";

import { Badge } from "@/components/ui/badge";
import { Tag } from "@/components/ui/tag";

describe("Tag", () => {
  it("keeps source text exact and separates icon, label and meta", () => {
    const wrapper = mount(Tag, {
      props: { size: "compact", variant: "outline" },
      slots: {
        icon: () => h("img", { src: "/file.svg", alt: "" }),
        default: () => "中文-long-name.ts",
        meta: () => "17B",
      },
    });
    expect(wrapper.attributes("data-size")).toBe("compact");
    expect(wrapper.get(".zen-tag__label").text()).toBe("中文-long-name.ts");
    expect(wrapper.get(".zen-tag__icon").attributes("aria-hidden")).toBe("true");
    expect(wrapper.get(".zen-tag__meta").text()).toBe("17B");
    wrapper.unmount();
    const inline = mount(Tag, { slots: { default: () => "/skill:中文" } });
    expect(inline.element.textContent).toBe("/skill:中文");
    inline.unmount();
  });

  it("preview and remove use sibling buttons without double activation", async () => {
    const activate = vi.fn();
    const remove = vi.fn();
    const wrapper = mount(Tag, {
      props: { interactive: true, removable: true, removeLabel: "移除 文件.ts", onActivate: activate, onRemove: remove },
      slots: { default: "文件.ts" },
    });
    expect(wrapper.element.tagName).toBe("SPAN");
    expect(wrapper.findAll("button")).toHaveLength(2);
    expect(wrapper.find("button button").exists()).toBe(false);
    await wrapper.get(".zen-tag__content").trigger("click");
    await wrapper.get(".zen-tag__remove").trigger("click");
    expect(activate).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(wrapper.get(".zen-tag__remove").attributes("aria-label")).toBe("移除 文件.ts");
    await wrapper.setProps({ disabled: true });
    expect(wrapper.get(".zen-tag__content").attributes("disabled")).toBeDefined();
    expect(wrapper.get(".zen-tag__remove").attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });

  it("forwards native button attributes without submitting forms", async () => {
    const click = vi.fn();
    const wrapper = mount(Tag, { props: { as: "button" }, attrs: { title: "详情", onClick: click }, slots: { default: "MCP" } });
    expect(wrapper.element.tagName).toBe("BUTTON");
    expect(wrapper.attributes("type")).toBe("button");
    expect(wrapper.attributes("title")).toBe("详情");
    await wrapper.trigger("click");
    expect(click).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("keeps Badge as an alias and forwards as-child links", () => {
    expect(Badge).toBe(Tag);
    const wrapper = mount(Tag, { props: { asChild: true }, slots: { default: () => h("a", { href: "#details" }, "详情") } });
    expect(wrapper.element.tagName).toBe("A");
    expect(wrapper.attributes("href")).toBe("#details");
    expect(wrapper.attributes("data-slot")).toBe("tag");
    wrapper.unmount();
  });
});
