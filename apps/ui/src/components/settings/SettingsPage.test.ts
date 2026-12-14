import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";

import ProviderModelList from "@/components/settings/ProviderModelList.vue";
import SettingsPage from "@/components/settings/SettingsPage.vue";
import SettingsShortcuts from "@/components/settings/SettingsShortcuts.vue";
import UpdateSection from "@/components/settings/sections/UpdateSection.vue";
import { searchSettings } from "@/components/settings/settings-search";
import { Select } from "@/components/ui/select";
import { i18n } from "@/locales";
import { useSettingsStore } from "@/stores/settings";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("设置工作台", () => {
  it("导航名称、分词和锚点都可检索，完整名称优先", () => {
    const find = (query: string) => searchSettings(query, (key) => i18n.global.t(key));
    expect(find("常规")[0]?.tab).toBe("general");
    expect(find("外观 语言")[0]?.sectionId).toBe("set-general-language");
    expect(find("模型与供应商")[0]?.tab).toBe("models");
    expect(find("BASE URL")[0]?.tab).toBe("models");
    expect(find("备份")[0]?.sectionId).toBe("set-profile-backup");
    expect(find("  ")).toHaveLength(0);
  });

  it("搜索支持键盘选择，输入法确认不跳转，选中后定位语言控件和深链接", async () => {
    const store = useSettingsStore();
    const wrapper = mount(SettingsPage, {
      attachTo: document.body,
      global: { stubs: { CodeThemeSection: true } },
    });
    expect(wrapper.findAll("nav button")).toHaveLength(13);
    const search = wrapper.get('input[role="combobox"]');
    await search.setValue("主题");
    await flushPromises();
    await search.trigger("keydown", { key: "ArrowDown" });
    expect(search.attributes("aria-activedescendant")).toBe("setting-match-1");
    await search.trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(wrapper.find('[role="listbox"]').exists()).toBe(false);
    await search.setValue("语言");
    await flushPromises();
    await search.trigger("keydown", { key: "Enter", isComposing: true });
    expect(store.activeTab).toBe("general");
    await search.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(store.activeTab).toBe("appearance");
    expect(window.location.hash).toBe("#settings/appearance");
    expect(document.activeElement?.id).toBe("set-general-language");
    expect(wrapper.get("#language-select").attributes("role")).toBe("combobox");
    const switchLocale = vi.spyOn(store, "setLocale").mockResolvedValue();
    wrapper.getComponent(Select).vm.$emit("update:modelValue", "en-US");
    expect(switchLocale).toHaveBeenCalledWith("en-US");
    const setTheme = vi.spyOn(store, "setTheme").mockResolvedValue();
    await wrapper.get('[data-testid="theme-preset-light"]').trigger("keydown", { key: "ArrowRight" });
    expect(setTheme).toHaveBeenCalledWith("dark");
    wrapper.unmount();
    expect(window.location.hash).toBe("");
  });

  it("快捷键筛选按命令名和中文功能名匹配，无匹配项时保留清空入口", async () => {
    const wrapper = mount(SettingsShortcuts);
    const search = wrapper.get('input[type="search"]');
    await search.setValue("命令面板");
    await flushPromises();
    expect(wrapper.text()).toContain("命令面板");
    expect(wrapper.text()).not.toContain("切换终端");
    await search.setValue("toggleTerminal");
    await flushPromises();
    expect(wrapper.text()).toContain("切换终端");
    await search.setValue("zzz-no-result");
    await flushPromises();
    expect(wrapper.get('[role="status"]').text()).toBe("没有匹配的快捷键");
    wrapper.unmount();
  });

  it("供应商模型能力标签只出现一次，启用开关独立于当前选择", () => {
    const wrapper = mount(ProviderModelList, {
      props: {
        providerId: "demo", selectionProviderId: "demo", selectionModelId: "model-1",
        models: [{ id: "model-1", name: "Test", enabled: true, capabilities: { toolCall: true, vision: true, contextWindow: 64000 } }],
      },
    });
    const row = wrapper.get("li");
    expect(row.text().match(/工具/g)).toHaveLength(1);
    expect(row.text().match(/视觉/g)).toHaveLength(1);
    expect(row.text()).toContain("64k");
    expect(row.findAll('[role="switch"]')).toHaveLength(1);
    expect(row.get('[aria-pressed="true"]').text()).toContain("Test");
    wrapper.unmount();
  });

  it("更新源失焦和点击检查共用正在写入的地址，保存失败时中止检查", async () => {
    const store = useSettingsStore();
    let reject!: (reason: Error) => void;
    const pending = new Promise<void>((_, fail) => { reject = fail; });
    const save = vi.spyOn(store, "setFeedUrl").mockReturnValueOnce(pending);
    const check = vi.fn();
    vi.stubGlobal("vela", {
      app: { info: async () => ({ version: "1.0" }) },
      updates: { onStatus: () => () => undefined, check },
    });
    const wrapper = mount(UpdateSection);
    const feed = wrapper.get("input");
    await feed.setValue("http://localhost:8898");
    await flushPromises();
    await feed.trigger("blur");
    await wrapper.get("button").trigger("click");
    expect(save).toHaveBeenCalledTimes(1);
    reject(new Error("offline"));
    await flushPromises();
    expect(check).not.toHaveBeenCalled();
    expect(wrapper.get('[role="alert"]').text()).toContain("保存失败");
    expect(wrapper.get("button").attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });
});
