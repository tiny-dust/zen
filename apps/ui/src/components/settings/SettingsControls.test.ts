import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import AppearanceSection from "@/components/settings/sections/AppearanceSection.vue";
import SettingsPage from "@/components/settings/SettingsPage.vue";
import { searchSettings } from "@/components/settings/settings-search";
import { i18n } from "@/locales";
import { useLayoutStore } from "@/stores/layout";
import SettingsShortcuts from "@/components/settings/SettingsShortcuts.vue";
import SettingsUsage from "@/components/settings/SettingsUsage.vue";
import { Select } from "@/components/ui/select";
import { useSettingsStore } from "@/stores/settings";

describe("设置页输入与筛选", () => {
  beforeEach(() => { setActivePinia(createPinia()); });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("键盘可以离开快捷键控件，输入法、长按和单独修饰键不改绑定", async () => {
    const store = useSettingsStore();
    const update = vi.spyOn(store, "updateShortcut").mockResolvedValue(undefined);
    const wrapper = mount(SettingsShortcuts);
    const button = wrapper.get("button");
    for (const opts of [
      { key: "Tab" }, { key: "Tab", shiftKey: true }, { key: "Escape" },
      { key: "Control" }, { key: "x", isComposing: true }, { key: "x", ctrlKey: true, repeat: true },
    ]) {
      const event = new KeyboardEvent("keydown", { ...opts, cancelable: true, bubbles: true });
      button.element.dispatchEvent(event);
      if (opts.key === "Tab") expect(event.defaultPrevented).toBe(false);
    }
    expect(update).not.toHaveBeenCalled();
    await button.trigger("keydown", { key: "i", ctrlKey: true, shiftKey: true });
    expect(update).toHaveBeenCalledWith(store.settings.shortcuts[0]!.id, "Ctrl+Shift+I");
    wrapper.unmount();
  });

  it("切换供应商后忽略较早返回的账本和报错，允许重新选择全部供应商", async () => {
    let failFirst!: (error: Error) => void;
    const first = new Promise<never>((_, reject) => { failFirst = reject; });
    const ledger = { totals: { events: 1, inputTokens: 987, outputTokens: 0, cachedInputTokens: 0 } };
    const usageLedger = vi.fn().mockReturnValueOnce(first).mockResolvedValue(ledger);
    vi.stubGlobal("vela", { models: { list: async () => [{ id: "p1", name: "One" }], usageLedger } });
    const wrapper = mount(SettingsUsage);
    await flushPromises();
    const provider = wrapper.findAllComponents(Select)[1]!;
    const all = provider.props("modelValue");
    expect(all).not.toBe("");
    provider.vm.$emit("update:modelValue", "p1");
    await flushPromises();
    expect(usageLedger).toHaveBeenLastCalledWith({ days: 30, providerId: "p1" });
    failFirst(new Error("old filter"));
    await flushPromises();
    expect(wrapper.text()).toContain("987");
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    provider.vm.$emit("update:modelValue", all);
    await flushPromises();
    expect(usageLedger).toHaveBeenLastCalledWith({ days: 30, providerId: undefined });
    wrapper.unmount();
  });
});

describe("设置分组和搜索", () => {
  it("支持导航名称、中英混排和多词组合，精确匹配优先于其他页面关键词", () => {
    const find = (q: string) => searchSettings(q, key => i18n.global.t(key));
    expect(find("常规")).toHaveLength(2);
    expect(find("Agent  记忆")[0]?.sectionId).toBe("set-agent-memory");
    expect(find("电脑鼠标")).toEqual([]);
    expect(find("权限 computer-use")[0]?.sectionId).toBe("set-agent-cua");
    expect(find("模型")[0]?.tab).toBe("models");
  });

  it("搜索支持方向键、输入法回车和 Escape，选中后从目标小节继续键盘操作", async () => {
    useLayoutStore().leftCollapsed = false;
    const wrapper = mount(SettingsPage, { attachTo: document.body, global: { stubs: {
      SettingsGeneral: true,
      SettingsPermissions: { template: '<div><section id="set-agent-cua">CUA</section></div>' },
    } } });
    const input = wrapper.get("aside input");
    await input.setValue("常规");
    await input.trigger("keydown", { key: "ArrowDown" });
    const buttons = wrapper.findAll("aside button[title]").slice(1);
    expect(document.activeElement).toBe(buttons[0]!.element);
    await buttons[0]!.trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(buttons[1]!.element);
    await buttons[1]!.trigger("keydown", { key: "Escape" });
    expect(document.activeElement).toBe(input.element);
    await input.setValue("computer-use");
    await input.trigger("keydown", { key: "Enter", isComposing: true });
    expect(useSettingsStore().activeTab).toBe("general");
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(useSettingsStore().activeTab).toBe("permissions");
    expect(document.activeElement).toBe(wrapper.get("#set-agent-cua").element);
    wrapper.unmount();
  });

  it("外观页切换四种材质与明暗模式，两个选择互不覆盖", async () => {
    vi.stubGlobal("vela", undefined);
    const wrapper = mount(AppearanceSection);
    try {
      for (const style of ["glass", "nomi", "neumorphic", "codex"]) {
        await wrapper.get(`[data-testid="theme-style-${style}"]`).trigger("click");
        for (const mode of ["dark", "light", "system"]) {
          await wrapper.get(`[data-testid="theme-preset-${mode}"]`).trigger("click");
          await flushPromises();
          expect(useSettingsStore().settings).toMatchObject({ themeStyle: style, theme: mode });
          expect(document.documentElement.dataset.themeStyle).toBe(style);
          if (mode !== "system") expect(document.documentElement.dataset.theme).toBe(mode);
        }
      }
      expect(searchSettings("液态玻璃", key => i18n.global.t(key))[0]?.sectionId).toBe("set-general-appearance");
    } finally {
      wrapper.unmount();
    }
  });

  it("外观页渲染实际的语言选择器并应用选中的语言", async () => {
    const change = vi.spyOn(useSettingsStore(), "setLocale").mockResolvedValue(undefined);
    const wrapper = mount(AppearanceSection);
    expect(wrapper.get('[role="combobox"]').attributes("aria-label")).toBe("界面语言");
    wrapper.getComponent(Select).vm.$emit("update:modelValue", "en-US");
    await flushPromises();
    expect(change).toHaveBeenCalledWith("en-US");
    wrapper.unmount();
  });

  it("收起左栏后标题提供分组菜单", async () => {
    useLayoutStore().leftCollapsed = true;
    const wrapper = mount(SettingsPage, { global: { stubs: { SettingsGeneral: true } } });
    expect(wrapper.find("aside").exists()).toBe(false);
    expect(wrapper.get("header button[aria-haspopup=menu]").text()).toBe("常规");
    wrapper.unmount();
  });
});
