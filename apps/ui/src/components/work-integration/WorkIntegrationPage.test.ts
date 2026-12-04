import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WorkIntegrationStatus } from "@zen/shared";

import WorkIntegrationPage from "./WorkIntegrationPage.vue";

type WorkApi = NonNullable<Window["zen"]>["workIntegration"];

function statusOf(available: boolean): WorkIntegrationStatus {
  return {
    auth: {
      cliInstalled: true,
      available,
      version: "1.0.0",
      appId: "cli_test",
      brand: "feishu",
      botReady: false,
      userOpenId: available ? "ou_me" : null,
      userName: available ? "张三" : null,
      userAvatarUrl: null,
      error: null,
    },
    settings: {
      enabled: false,
      intervalMinutes: 60,
      autoAdvance: false,
      workspacePath: null,
      maxItemsPerRun: 30,
      lookbackMinutes: 24 * 60,
    },
    lastRun: null,
    counts: { today: 0, week: 0, pendingConfirm: 0, todo: 0 },
    running: false,
  };
}

function installApi(available: boolean, overrides: Partial<WorkApi> = {}) {
  const api = {
    status: vi.fn(async () => statusOf(available)),
    setSettings: vi.fn(async (patch: Partial<WorkIntegrationStatus["settings"]>) => ({
      ...statusOf(available).settings,
      ...patch,
    })),
    runNow: vi.fn(async () => ({ ok: true })),
    listRuns: vi.fn(async () => []),
    listItems: vi.fn(async () => []),
    setItemStatus: vi.fn(async () => null),
    assignWorkspace: vi.fn(async () => null),
    advance: vi.fn(async () => ({ ok: true })),
    onChanged: vi.fn(() => () => {}),
    onItemsChanged: vi.fn(() => () => {}),
    onRunEvent: vi.fn(() => () => {}),
    ...overrides,
  };
  (window as unknown as { zen: unknown }).zen = { workIntegration: api };
  return api;
}

function runButton(wrapper: Awaited<ReturnType<typeof mount>>) {
  const button = wrapper.findAll("button").find((entry) => entry.text() === "立即收集");
  if (!button) {
    throw new Error("找不到「立即收集」按钮");
  }
  return button;
}

afterEach(() => {
  delete (window as unknown as { zen?: unknown }).zen;
});

describe("WorkIntegrationPage", () => {
  it("已登录且从未配置过范围时「立即收集」可用，点击即调用 runNow", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    const button = runButton(wrapper);
    expect(button.attributes("disabled")).toBeUndefined();

    await button.trigger("click");
    await flushPromises();
    expect(api.runNow).toHaveBeenCalledTimes(1);

    wrapper.unmount();
  });

  it("设置页不再出现收集范围区块、加载群聊按钮与群勾选", async () => {
    installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    const settingsTab = wrapper.findAll("button").find((entry) => entry.text() === "设置");
    await settingsTab?.trigger("click");
    await flushPromises();

    expect(wrapper.text()).not.toContain("收集范围");
    expect(wrapper.text()).not.toContain("加载群聊");
    expect(wrapper.find('[id^="wi-chat-"]').exists()).toBe(false);
    // 只剩「定时收集」「自动推进」两个开关
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(2);

    wrapper.unmount();
  });

  it("runNow 返回 lark_permission_denied 时显示可读提示而非错误码", async () => {
    installApi(true, { runNow: vi.fn(async () => ({ ok: false, error: "lark_permission_denied" })) });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    await runButton(wrapper).trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("飞书应用缺少读取消息或妙记的权限");
    expect(wrapper.text()).not.toContain("lark_permission_denied");

    wrapper.unmount();
  });

  it("未登录时「立即收集」禁用", async () => {
    installApi(false);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    expect(runButton(wrapper).attributes("disabled")).toBeDefined();

    wrapper.unmount();
  });
});
