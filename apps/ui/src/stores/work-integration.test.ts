import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkIntegrationStatus } from "@zen/shared";

import { useWorkIntegrationStore } from "@/stores/work-integration";

type WorkApi = NonNullable<Window["zen"]>["workIntegration"];

function statusOf(overrides: Partial<WorkIntegrationStatus> = {}): WorkIntegrationStatus {
  return {
    auth: {
      cliInstalled: true,
      available: true,
      version: "1.0.0",
      appId: "cli_test",
      brand: "feishu",
      botReady: false,
      userOpenId: "ou_me",
      userName: "张三",
      userAvatarUrl: null,
      userScopes: [],
      error: null,
    },
    settings: {
      enabled: false,
      intervalMinutes: 60,
      autoAdvance: false,
      workspacePath: null,
      maxItemsPerRun: 30,
      lookbackMinutes: 24 * 60,
      accessDayPolicy: "all",
    },
    lastRun: null,
    counts: { today: 0, week: 0, pendingConfirm: 0, todo: 0 },
    running: false,
    ...overrides,
    // Partial 展开会给可选字段带上 undefined，显式收成 null 便于断言「无提示」
    dayPolicyNote: overrides.dayPolicyNote ?? null,
  };
}

function installApi(overrides: Partial<WorkApi> = {}) {
  const api = {
    status: vi.fn(async () => statusOf()),
    setSettings: vi.fn(async (patch: Partial<WorkIntegrationStatus["settings"]>) => ({
      ...statusOf().settings,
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

beforeEach(() => {
  setActivePinia(createPinia());
});

afterEach(() => {
  delete (window as unknown as { zen?: unknown }).zen;
});

describe("useWorkIntegrationStore", () => {
  it("只有默认设置（从未配过范围）也能直接收集", async () => {
    const api = installApi();
    const store = useWorkIntegrationStore();
    await store.refresh();

    expect(store.settings).toEqual(statusOf().settings);
    await store.runNow();

    expect(api.runNow).toHaveBeenCalledTimes(1);
    expect(store.error).toBe("");
  });

  it("runNow 失败时保留错误码，由页面翻译成文案", async () => {
    installApi({ runNow: vi.fn(async () => ({ ok: false, error: "lark_permission_denied" })) });
    const store = useWorkIntegrationStore();

    await store.runNow();

    expect(store.error).toBe("lark_permission_denied");
    expect(store.collecting).toBe(false);
  });

  it("不再暴露收集范围相关的 state 与动作", () => {
    installApi();
    const legacy = useWorkIntegrationStore() as unknown as Record<string, unknown>;

    for (const key of ["chats", "chatsError", "hasScope", "loadChats"]) {
      expect(legacy[key], `不应再暴露 ${key}`).toBeUndefined();
    }
  });

  it("日期策略与受限提示从 status 原样透传", async () => {
    const note = "2027 年法定日期数据未覆盖，自动收集已暂停";
    installApi({
      status: vi.fn(async () =>
        statusOf({
          settings: { ...statusOf().settings, accessDayPolicy: "workday" },
          dayPolicyNote: note,
        }),
      ),
    });
    const store = useWorkIntegrationStore();

    await store.refresh();

    expect(store.settings?.accessDayPolicy).toBe("workday");
    expect(store.status?.dayPolicyNote).toBe(note);
  });

  it("setSettings 传 accessDayPolicy 后局部替换 settings，其它字段不变", async () => {
    const api = installApi();
    const store = useWorkIntegrationStore();
    await store.refresh();

    await store.setSettings({ accessDayPolicy: "restday" });

    expect(api.setSettings).toHaveBeenCalledWith({ accessDayPolicy: "restday" });
    expect(store.settings).toEqual({ ...statusOf().settings, accessDayPolicy: "restday" });
  });
});
