import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AGENT_SETTINGS, type AgentSettings } from "@vela/shared";
import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { useAgentStore } from "@/stores/agent";
import SettingsPrompts from "./SettingsPrompts.vue";

function render() {
  const store = useAgentStore();
  store.settings = { ...DEFAULT_AGENT_SETTINGS, prompt: { presetId: "zen-default", version: "zh", customText: "保留我的文本" } };
  store.presets = [{
    id: "zen-default", name: "内置预设", description: "", origin: "", text: "内置",
    versions: { zh: "中文原文", en: "English" }, defaultView: "zh",
  }];
  const save = vi.fn(async (patch: Partial<AgentSettings>) => ({
    ...store.settings, ...patch, promptOverrides: { ...store.settings.promptOverrides, ...patch.promptOverrides },
  }));
  vi.stubGlobal("vela", { agent: { setSettings: save } });
  const wrapper = mount(SettingsPrompts, { global: { stubs: { ConfirmDialog: true } } });
  const button = (name: string) => wrapper.findAll("button").find(b => b.text() === name)!;
  const click = async (name: string) => {
    await button(name).trigger("click");
    await flushPromises();
  };
  return { wrapper, store, save, button, click };
}

describe("内置预设编辑", () => {
  beforeEach(() => { setActivePinia(createPinia()); });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("保存后切换语言并返回，恢复要二次确认且自定义内容不变", async () => {
    const { wrapper, store, save, click } = render();
    await click("编辑此版本");
    expect(wrapper.get("textarea").element.value).toBe("中文原文");
    await wrapper.get("textarea").setValue("修改中文");
    await click("保存");
    expect(save).toHaveBeenCalledWith({ promptOverrides: { "zen-default:zh": "修改中文" } });
    expect(wrapper.get("pre").text()).toBe("修改中文");
    await click("英");
    expect(wrapper.get("pre").text()).toBe("English");
    await click("中");
    expect(wrapper.get("pre").text()).toBe("修改中文");
    await click("恢复内置版本");
    expect(wrapper.getComponent(ConfirmDialog).props("open")).toBe(true);
    expect(wrapper.get("pre").text()).toBe("修改中文");
    wrapper.getComponent(ConfirmDialog).vm.$emit("confirm");
    await flushPromises();
    expect(wrapper.get("pre").text()).toBe("中文原文");
    expect(store.settings.prompt.customText).toBe("保留我的文本");
    wrapper.unmount();
  });

  it("禁止空白版本，写入失败保留草稿，可重试或取消", async () => {
    const { wrapper, save, button, click } = render();
    await click("编辑此版本");
    await wrapper.get("textarea").setValue(" ");
    expect(button("保存").attributes("disabled")).toBeDefined();
    await wrapper.get("textarea").setValue("未保存");
    save.mockRejectedValueOnce(new Error("disk"));
    await click("保存");
    expect(wrapper.get('[role="status"]').text()).toContain("保存失败");
    expect(wrapper.get("textarea").element.value).toBe("未保存");
    await click("取消");
    expect(wrapper.get("pre").text()).toBe("中文原文");
    wrapper.unmount();
  });

  it("覆盖已有自定义内容前确认，快速切换不会被延迟保存切回自定义", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { wrapper, store, save, click } = render();
    await click("复制为自定义");
    expect(save).not.toHaveBeenCalled();
    wrapper.getComponent(ConfirmDialog).vm.$emit("confirm");
    await flushPromises();
    await wrapper.get("textarea").setValue("刚输入的文本");
    await wrapper.get('[aria-pressed="false"]').trigger("click");
    await flushPromises();
    await vi.advanceTimersByTimeAsync(800);
    expect(store.settings.prompt).toMatchObject({ presetId: "zen-default", customText: "刚输入的文本" });
    wrapper.unmount();
  });
});
