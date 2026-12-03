import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import FeatureIcon from "./FeatureIcon.vue";

describe("FeatureIcon", () => {
  it("按 name 渲染对应形状", () => {
    const chat = mount(FeatureIcon, { props: { name: "chat" } });
    expect(chat.find("path.fi-body").exists()).toBe(true);
    expect(chat.findAll("circle.fi-dot")).toHaveLength(2);

    const git = mount(FeatureIcon, { props: { name: "git" } });
    expect(git.findAll("circle.fi-pin")).toHaveLength(2);
    expect(git.findAll("circle.fi-dot")).toHaveLength(1);
    expect(git.find("path.fi-ink").exists()).toBe(false);

    const tool = mount(FeatureIcon, { props: { name: "tool" } });
    expect(tool.find("path.fi-ink").exists()).toBe(true);
  });

  it("尺寸三档与数字", () => {
    expect(mount(FeatureIcon, { props: { name: "chat", size: "nav" } }).find("svg").attributes("width")).toBe("18");
    expect(mount(FeatureIcon, { props: { name: "chat", size: "empty" } }).find("svg").attributes("width")).toBe("22");
    expect(mount(FeatureIcon, { props: { name: "chat", size: 24 } }).find("svg").attributes("width")).toBe("24");
    expect(mount(FeatureIcon, { props: { name: "chat" } }).find("svg").attributes("width")).toBe("16");
  });

  it("active / muted 切换类，muted 时主色降到次要文字色", () => {
    const plain = mount(FeatureIcon, { props: { name: "chat" } });
    expect(plain.classes()).not.toContain("is-active");
    expect(plain.classes()).not.toContain("is-muted");
    expect(plain.attributes("style")).toContain("--fi-tone: var(--color-accent)");

    const active = mount(FeatureIcon, { props: { name: "chat", active: true } });
    expect(active.classes()).toContain("is-active");

    const muted = mount(FeatureIcon, { props: { name: "chat", muted: true } });
    expect(muted.classes()).toContain("is-muted");
    expect(muted.attributes("style")).toContain("--fi-tone: var(--color-mut)");
  });

  it("未知 name 不抛错，退化成中性形状", () => {
    const unknown = mount(FeatureIcon, { props: { name: "no-such-icon" } });
    expect(unknown.find("svg").exists()).toBe(true);
    expect(unknown.find("path.fi-body").exists()).toBe(true);
  });

  it("装饰性隐藏；给 label 时作为图片朗读", () => {
    const plain = mount(FeatureIcon, { props: { name: "agent" } });
    expect(plain.attributes("aria-hidden")).toBe("true");
    expect(plain.attributes("aria-label")).toBeUndefined();

    const labeled = mount(FeatureIcon, { props: { name: "agent", label: "专家" } });
    expect(labeled.attributes("aria-label")).toBe("专家");
    expect(labeled.attributes("role")).toBe("img");
    expect(labeled.attributes("aria-hidden")).toBeUndefined();
  });
});
