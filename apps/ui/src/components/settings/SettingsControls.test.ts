import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
