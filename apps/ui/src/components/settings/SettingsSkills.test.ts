import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import SettingsSkills from "./SettingsSkills.vue";

let pinia: ReturnType<typeof createPinia>;
const pickDirectory = vi.fn();
const setSettings = vi.fn();
beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  pickDirectory.mockReset().mockResolvedValue(null);
  setSettings.mockReset().mockImplementation(async (partial) => ({ skillExtraPaths: [], ...partial }));
  vi.stubGlobal("vela", { agent: { listSkills: async () => [], pickDirectory, setSettings } });
});
afterEach(() => { disposePinia(pinia); vi.unstubAllGlobals(); });

describe("设置中添加 Skills 扫描目录", () => {
  it("扫描目录标签把图标与完整路径放在独立对齐区域", async () => {
    const wrapper = mount(SettingsSkills, { global: { plugins: [pinia] } });
    await flushPromises();
    const tags = wrapper.findAll('[data-slot="tag"]');
    expect(tags.length).toBeGreaterThan(0);
    for (const tag of tags) {
      expect(tag.find(".zen-tag__icon svg").exists()).toBe(true);
      expect(tag.find(".zen-tag__label").text()).toBeTruthy();
      expect(tag.find("button").exists()).toBe(false);
    }
    wrapper.unmount();
  });

  it("输入目录按 Enter 直接保存，失败留在表单并可重试", async () => {
    setSettings.mockRejectedValueOnce(new Error("配置暂时不可写"));
    const wrapper = mount(SettingsSkills, { global: { plugins: [pinia] } });
    await flushPromises();
    await wrapper.find("input").setValue("~/my-skills");
    await wrapper.find("input").trigger("keydown.enter");
    await flushPromises();
    expect(pickDirectory).not.toHaveBeenCalled();
    expect(wrapper.find('[role="alert"]').text()).toContain("配置暂时不可写");
    expect(wrapper.find("input").element.value).toBe("~/my-skills");
    await wrapper.find("input").trigger("keydown.enter");
    await flushPromises();
    expect(setSettings).toHaveBeenLastCalledWith({ skillExtraPaths: ["~/my-skills"] });
    expect(wrapper.find("input").element.value).toBe("");
    wrapper.unmount();
  });
});
