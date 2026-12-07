import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WorkIntegrationStatus } from "@zen/shared";

import WorkIntegrationPage from "./WorkIntegrationPage.vue";

type WorkApi = NonNullable<Window["zen"]>["workIntegration"];

function statusOf(available: boolean, dayPolicyNote: string | null = null): WorkIntegrationStatus {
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
    dayPolicyNote,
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

async function openSettingsTab(wrapper: Awaited<ReturnType<typeof mount>>) {
  const settingsTab = wrapper.findAll("button").find((entry) => entry.text() === "设置");
  await settingsTab?.trigger("click");
  await flushPromises();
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

  it("收集记录逐条列出各来源的结局：成功 / 跳过 / 无权 / 读取失败", async () => {
    installApi(true, {
      listRuns: vi.fn(async () => [
        {
          id: "run-1",
          trigger: "manual" as const,
          startedAt: Date.now(),
          finishedAt: Date.now(),
          ok: true,
          windowStart: Date.now() - 3_600_000,
          windowEnd: Date.now(),
          chatCount: 0,
          minutesCount: 0,
          messagesScanned: 0,
          itemsNew: 0,
          itemsMerged: 0,
          // 来源级跳过不占这个字段：跳过数只在各来源行里显示
          itemsSkipped: 0,
          error: null,
          sources: [
            { id: "group_mention" as const, status: "ok" as const, count: 2, reason: null },
            { id: "dm" as const, status: "denied" as const, count: 0, reason: "lark_permission_denied" },
            { id: "meeting_minutes" as const, status: "failed" as const, count: 0, reason: "lark_timeout" },
            { id: "feishu_project" as const, status: "skipped" as const, count: 0, reason: "scope_unverified" },
          ],
        },
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    const runsTab = wrapper.findAll("button").find((entry) => entry.text() === "收集记录");
    await runsTab?.trigger("click");
    await flushPromises();

    const text = wrapper.text();
    expect(text).toContain("群聊 @ 我");
    expect(text).toContain("已查询 2 条");
    expect(text).toContain("无权读取");
    expect(text).toContain("读取失败");
    expect(text).toContain("读取飞书超时");
    expect(text).toContain("已跳过");
    expect(text).toContain("该来源所需的权限尚未核实");
    // 0 条任务的来源级跳过不再冒出一行「跳过 n」
    expect(text).not.toContain("跳过 0");
    expect(wrapper.findAll("[data-source]")).toHaveLength(4);

    wrapper.unmount();
  });

  it("缺 scope 的来源显示缺哪个权限，不露出原始 i18n 键", async () => {
    installApi(true, {
      listRuns: vi.fn(async () => [
        {
          id: "run-2",
          trigger: "manual" as const,
          startedAt: Date.now(),
          finishedAt: Date.now(),
          ok: true,
          windowStart: Date.now() - 3_600_000,
          windowEnd: Date.now(),
          chatCount: 0,
          minutesCount: 0,
          messagesScanned: 0,
          itemsNew: 0,
          itemsMerged: 0,
          itemsSkipped: 0,
          error: null,
          sources: [
            {
              id: "group_mention" as const,
              status: "skipped" as const,
              count: 0,
              reason: "scope_not_granted:search:message",
            },
          ],
        },
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    const runsTab = wrapper.findAll("button").find((entry) => entry.text() === "收集记录");
    await runsTab?.trigger("click");
    await flushPromises();

    const text = wrapper.text();
    expect(text).toContain("缺少 search:message");
    expect(text).not.toContain("workIntegration.");

    wrapper.unmount();
  });

  it("未登录时「立即收集」禁用", async () => {
    installApi(false);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    expect(runButton(wrapper).attributes("disabled")).toBeDefined();

    wrapper.unmount();
  });

  it("多个缺失 scope 时逐个列全（scope 名本身带冒号也不能解析错）", async () => {
    installApi(true, {
      listRuns: vi.fn(async () => [
        {
          id: "run-3",
          trigger: "manual" as const,
          startedAt: Date.now(),
          finishedAt: Date.now(),
          ok: true,
          windowStart: Date.now() - 3_600_000,
          windowEnd: Date.now(),
          chatCount: 0,
          minutesCount: 0,
          messagesScanned: 0,
          itemsNew: 0,
          itemsMerged: 0,
          itemsSkipped: 0,
          error: null,
          sources: [
            {
              id: "dm" as const,
              status: "skipped" as const,
              count: 0,
              reason: "scope_not_granted:search:message,im:message.p2p_msg:get_as_user",
            },
            {
              id: "meeting_minutes" as const,
              status: "skipped" as const,
              count: 0,
              reason: "scope_not_granted:minutes:minutes.artifacts:read",
            },
          ],
        },
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    const runsTab = wrapper.findAll("button").find((entry) => entry.text() === "收集记录");
    await runsTab?.trigger("click");
    await flushPromises();

    const text = wrapper.text();
    // scope 名本身带冒号：整串要原样保留，不能被截成 `im:message.p2p_msg`
    expect(text).toContain("缺少 search:message, im:message.p2p_msg:get_as_user");
    expect(text).toContain("缺少 minutes:minutes.artifacts:read");
    // 一个来源缺失的 scope 列表正好两项，不能多也不能少
    const dmLine = wrapper.findAll("[data-source]")[0]?.text() ?? "";
    expect(dmLine.split(",")).toHaveLength(2);

    wrapper.unmount();
  });

  it("来源原因为 lark_unexpected_response 时显示可读文案，不露出原始码", async () => {
    installApi(true, {
      listRuns: vi.fn(async () => [
        {
          id: "run-4",
          trigger: "manual" as const,
          startedAt: Date.now(),
          finishedAt: Date.now(),
          ok: true,
          windowStart: Date.now() - 3_600_000,
          windowEnd: Date.now(),
          chatCount: 0,
          minutesCount: 0,
          messagesScanned: 0,
          itemsNew: 0,
          itemsMerged: 0,
          itemsSkipped: 0,
          error: null,
          sources: [
            {
              id: "meeting_minutes" as const,
              status: "failed" as const,
              count: 0,
              reason: "lark_unexpected_response",
            },
          ],
        },
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    const runsTab = wrapper.findAll("button").find((entry) => entry.text() === "收集记录");
    await runsTab?.trigger("click");
    await flushPromises();

    const text = wrapper.text();
    expect(text).toContain("飞书返回了无法识别的数据格式");
    expect(text).not.toContain("lark_unexpected_response");
    expect(text).not.toContain("workIntegration.");

    wrapper.unmount();
  });

  it("四档来源结局各自一种颜色：无权≠读取失败≠跳过≠成功", async () => {
    installApi(true, {
      listRuns: vi.fn(async () => [
        {
          id: "run-tone",
          trigger: "manual" as const,
          startedAt: Date.now(),
          finishedAt: Date.now(),
          ok: true,
          windowStart: Date.now() - 3_600_000,
          windowEnd: Date.now(),
          chatCount: 0,
          minutesCount: 0,
          messagesScanned: 0,
          itemsNew: 0,
          itemsMerged: 0,
          itemsSkipped: 0,
          error: null,
          sources: [
            { id: "group_mention" as const, status: "ok" as const, count: 1, reason: null },
            { id: "dm" as const, status: "denied" as const, count: 0, reason: "lark_permission_denied" },
            { id: "meeting_minutes" as const, status: "failed" as const, count: 0, reason: "lark_timeout" },
            { id: "feishu_project" as const, status: "skipped" as const, count: 0, reason: "scope_unverified" },
          ],
        },
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    const runsTab = wrapper.findAll("button").find((entry) => entry.text() === "收集记录");
    await runsTab?.trigger("click");
    await flushPromises();

    const rows = wrapper.findAll("[data-source]");
    expect(rows).toHaveLength(4);
    /** 状态文字那个 span 的配色 token */
    const toneOf = (index: number) =>
      rows[index]?.findAll("span")[1]?.classes().join(" ") ?? "";
    expect(toneOf(0)).toContain("--color-ok");
    expect(toneOf(1)).toContain("--color-del");
    expect(toneOf(2)).toContain("--color-accent-2");
    expect(toneOf(3)).toContain("--color-mut");
    // 四档互不相同，避免「读取失败」被渲染成「无权读取」同一种颜色
    expect(new Set([toneOf(0), toneOf(1), toneOf(2), toneOf(3)]).size).toBe(4);

    wrapper.unmount();
  });

  it("设置页可切换查询日期，选「法定工作日」会带 accessDayPolicy 调更新接口", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openSettingsTab(wrapper);

    const select = wrapper.find('[data-setting="access-day-policy"]');
    expect(select.exists()).toBe(true);
    // 默认「每天」，与引入该配置前行为一致
    expect((select.element as HTMLSelectElement).value).toBe("all");
    expect(select.findAll("option").map((option) => option.text())).toEqual([
      "每天",
      "法定工作日",
      "法定休息日",
    ]);
    // 原生 select 旁的文字不是 label 关联，补可访问名称
    expect(select.attributes("aria-label")).toBe("查询日期");

    await select.setValue("workday");
    await flushPromises();

    expect(api.setSettings).toHaveBeenCalledWith({ accessDayPolicy: "workday" });
    expect((select.element as HTMLSelectElement).value).toBe("workday");

    wrapper.unmount();
  });

  it("dayPolicyNote 有值时显示为受限提示，无值不渲染", async () => {
    const note = "2027 年法定日期数据未覆盖，自动收集已暂停";
    installApi(true, { status: vi.fn(async () => statusOf(true, note)) });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openSettingsTab(wrapper);

    const hint = wrapper.find("[data-day-policy-note]");
    expect(hint.text()).toBe(note);
    // 受限提示不是报错：不用红色
    expect(hint.classes().join(" ")).not.toContain("--color-del");
    wrapper.unmount();

    installApi(true);
    const plain = mount(WorkIntegrationPage);
    await flushPromises();
    await openSettingsTab(plain);
    expect(plain.find("[data-day-policy-note]").exists()).toBe(false);
    plain.unmount();
  });
});
