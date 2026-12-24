import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import ThemeStylePicker from "./ThemeStylePicker.vue";
import ThemePalettePicker from "./ThemePalettePicker.vue";
import CustomThemeEditor from "./CustomThemeEditor.vue";
import { useSettingsStore } from "@/stores/settings";

describe("外观选择", () => {
  beforeEach(() => { setActivePinia(createPinia()); });

  it("四种风格均有可识别的选中状态，支持键盘导航", async () => {
    const wrapper = mount(ThemeStylePicker, { attachTo: document.body, props: { modelValue: "codex" } });
    try {
      const radios = wrapper.findAll('[role="radio"]');
      expect(radios).toHaveLength(4);
      expect(radios[1]!.attributes("aria-checked")).toBe("true");
      await radios[0]!.trigger("click");
      expect(wrapper.emitted("update:modelValue")?.[0]).toEqual(["glass"]);
      (radios[1]!.element as HTMLElement).focus();
      await radios[1]!.trigger("keydown", { key: "ArrowRight" });
      await flushPromises();
      expect(document.activeElement).toBe(radios[2]!.element);
    } finally {
      wrapper.unmount();
    }
  });

  it("明暗、系统与原有色板均可选择", async () => {
    const wrapper = mount(ThemePalettePicker, { props: { modelValue: "mist" } });
    const toggle = wrapper.get(".disclosure-trigger");
    expect(toggle.attributes("aria-expanded")).toBe("true");
    await toggle.trigger("click");
    expect(toggle.attributes("aria-expanded")).toBe("false");
    await toggle.trigger("click");
    expect(wrapper.findAll('[role="radio"]')).toHaveLength(8);
    for (const id of ["dark", "system", "light", "cream"]) {
      await wrapper.get(`[data-testid="theme-preset-${id}"]`).trigger("click");
      expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([id]);
    }
    wrapper.unmount();
  });

  it("编辑器保存并应用自选风格和尺寸", async () => {
    const wrapper = mount(CustomThemeEditor, { attachTo: document.body, props: { open: true, theme: null } });
    try {
      await flushPromises();
      document.querySelector<HTMLElement>('[data-testid="theme-style-glass"]')!.click();
      const slider = document.querySelector<HTMLElement>('[role="slider"]')!;
      slider.focus();
      expect(slider.getAttribute("aria-valuenow")).toBe("10");
      for (let step = 0; step < 5; step++) {
        slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
        await flushPromises();
      }
      expect(slider.getAttribute("aria-valuenow")).toBe("15");
      document.querySelector<HTMLElement>('[data-testid="custom-theme-save"]')!.click();
      await flushPromises();
      const store = useSettingsStore();
      expect(store.settings.themeStyle).toBe("glass");
      expect(store.settings.customThemes[0]).toMatchObject({ themeStyle: "glass", radius: 15 });
      expect(store.settings.theme).toBe("custom:" + store.settings.customThemes[0]?.id);
    } finally {
      wrapper.unmount();
    }
  });
});

