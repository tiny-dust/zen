import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CuaSection from "@/components/settings/sections/CuaSection.vue";
import { useAgentStore } from "@/stores/agent";

let pinia: ReturnType<typeof createPinia>;
const openExternal = vi.fn();
const probe = vi.fn();

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  useAgentStore().settings.cuaEnabled = true;
  probe.mockResolvedValue({ supported: true });
  vi.stubGlobal("vela", { app: { openExternal }, cua: { probe } });
  vi.stubGlobal("navigator", { userAgent: "Macintosh" });
});

afterEach(() => {
  disposePinia(pinia);
  vi.unstubAllGlobals();
  openExternal.mockReset();
});

describe("CuaSection Accessibility settings", () => {
  it("shows Accessibility and Screen Recording permissions independently", async () => {
    probe.mockResolvedValue({ supported: false, reason: "需要录屏授权", accessibility: "granted", screenRecording: "denied" });
    const wrapper = mount(CuaSection, { global: { plugins: [pinia] } });
    await flushPromises();
    const permissions = wrapper.get('[data-testid="computer-use-permissions"]');
    expect(permissions.text()).toContain("辅助功能已授权"); expect(permissions.text()).toContain("屏幕录制未授权");
    openExternal.mockResolvedValue({ ok: true });
    await wrapper.findAll("button").find(button => button.text().includes("打开系统屏幕录制授权"))?.trigger("click");
    expect(openExternal).toHaveBeenCalledWith("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture");
    wrapper.unmount();
  });
  it("displays backend availability errors and allows rechecking", async () => {
    probe.mockResolvedValue({ supported: false, reason: "请开启辅助功能后重试" });
    const wrapper = mount(CuaSection, { global: { plugins: [pinia] } });
    await flushPromises();
    expect(wrapper.text()).toContain("请开启辅助功能后重试");
    probe.mockResolvedValue({ supported: true });
    const retry = wrapper.findAll("button").find((button) => button.text().includes("重新扫描"));
    expect(retry).toBeDefined();
    await retry?.trigger("click");
    await flushPromises();
    expect(wrapper.text()).not.toContain("请开启辅助功能后重试");
    wrapper.unmount();
  });
  it("opens the macOS Accessibility pane", async () => {
    openExternal.mockResolvedValue({ ok: true });
    const wrapper = mount(CuaSection, { global: { plugins: [pinia] } });
    await wrapper.findAll("button").find((button) => button.text().includes("打开系统辅助功能授权"))!.trigger("click");
    await flushPromises();
    expect(openExternal).toHaveBeenCalledWith("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility");
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("shows a fallback when the system rejects the link", async () => {
    openExternal.mockResolvedValue({ ok: false });
    const wrapper = mount(CuaSection, { global: { plugins: [pinia] } });
    await wrapper.findAll("button").find((button) => button.text().includes("打开系统辅助功能授权"))!.trigger("click");
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toContain("系统设置");
    wrapper.unmount();
  });
});
