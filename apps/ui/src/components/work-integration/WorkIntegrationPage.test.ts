import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";

import type {
  ProviderSummary,
  WorkCollectRun,
  WorkExtractModelCheckResult,
  WorkIntegrationScheduleStatus,
  WorkIntegrationSettings,
  WorkIntegrationStatus,
  WorkItem,
  WorkSchedule,
  WorkSourceStatus,
} from "@vela/shared";

import { useModelsStore } from "@/stores/models";

import TimePicker from "@/components/scheduler/TimePicker.vue";
import WorkIntegrationPage from "./WorkIntegrationPage.vue";

vi.mock("@/lib/open-session", () => ({
  openSessionById: vi.fn(async () => true),
}));

import { openSessionById } from "@/lib/open-session";

type WorkApi = NonNullable<Window["vela"]>["workIntegration"];
type ApiMock = { [K in keyof WorkApi]: Mock };

function settingsOf(overrides: Partial<WorkIntegrationSettings> = {}): WorkIntegrationSettings {
  return {
    enabled: false,
    intervalMinutes: 60,
    autoAdvance: false,
    workspacePath: null,
    maxItemsPerRun: 30,
    lookbackMinutes: 24 * 60,
    accessDayPolicy: "all",
    // 默认 = 每天全天，与引入查询时段前的行为一致
    schedule: { frequency: "daily", startTime: "00:00", endTime: "23:59" },
    projectUrl: null,
    docSources: [],
    ...overrides,
  };
}

/** 查询时段状态夹具：默认在时段内、没有积压、没有受限说明 */
function scheduleStatusOf(overrides: Partial<WorkIntegrationScheduleStatus> = {}): WorkIntegrationScheduleStatus {
  return { inWindow: true, nextWindowAt: null, note: null, catchingUp: false, ...overrides };
}

function statusOf(available: boolean, overrides: Partial<WorkIntegrationStatus> = {}): WorkIntegrationStatus {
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
    settings: settingsOf(),
    lastRun: null,
    counts: { today: 0, week: 0, pendingConfirm: 0, todo: 0 },
    running: false,
    ...overrides,
    dayPolicyNote: overrides.dayPolicyNote ?? null,
    // Partial 展开会给可选字段带上 undefined，这里收成明确值便于断言
    schedule: overrides.schedule ?? scheduleStatusOf(),
    coveredUntil: overrides.coveredUntil ?? null,
  };
}

function itemOf(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: "item-1",
    title: "排查安波福 BI 大屏",
    goal: "goal",
    status: "pending_confirm",
    ownerName: null,
    dueAt: null,
    projectHint: null,
    workspacePath: null,
    sessionId: null,
    blockedReason: null,
    kind: null,
    confirmReason: null,
    firstSeenAt: 1,
    lastSeenAt: 2,
    sources: [],
    ...overrides,
  };
}

function installApi(available: boolean, overrides: Partial<WorkApi> = {}) {
  const api = {
    status: vi.fn(async () => statusOf(available)),
    setSettings: vi.fn(async (patch: Partial<WorkIntegrationSettings>) => ({
      ...statusOf(available).settings,
      ...patch,
    })),
    setSources: vi.fn(async (docSources: WorkIntegrationSettings["docSources"]) => ({
      ok: true,
      settings: { ...statusOf(available).settings, docSources },
    })),
    setDocSources: vi.fn(async (docSources: WorkIntegrationSettings["docSources"]) => ({
      ok: true,
      settings: { ...statusOf(available).settings, docSources },
    })),
    setSchedule: vi.fn(async (schedule: WorkSchedule, intervalMinutes?: number) => ({
      ok: true,
      settings: {
        ...statusOf(available).settings,
        schedule,
        ...(intervalMinutes === undefined ? {} : { intervalMinutes }),
      },
    })),
    listProjects: vi.fn(async () => ({
      ok: true as const,
      projects: [
        { name: "安波福 BI", key: "hex0123456789abcdef01234", simpleName: "ips_project" },
        { name: "TARS", key: "hex0123456789abcdef01235", simpleName: "tars_ai" },
      ],
    })),
    setProject: vi.fn(async (projectKey: string | null, projectName?: string | null) => ({
      ok: true,
      settings: { ...statusOf(available).settings, projectKey, projectName: projectName ?? null },
    })),
    checkExtractModel: vi.fn(async () => ({
      ok: true as const,
      provider: "tars",
      model: "gpt-6.1-sol",
    })),
    runNow: vi.fn(async () => ({ ok: true })),
    listRuns: vi.fn(async () => []),
    listItems: vi.fn(async () => []),
    setItemStatus: vi.fn(async () => null),
    setItemKind: vi.fn(async () => null),
    deleteItem: vi.fn(async () => ({ ok: true })),
    assignWorkspace: vi.fn(async () => null),
    advance: vi.fn(async () => ({ ok: true })),
    listMemory: vi.fn(async () => []),
    listRepositories: vi.fn(async () => ({
      repositories: [],
      links: [],
      scan: { state: "complete", scannedAt: null, note: null },
    })),
    refreshRepositories: vi.fn(async () => ({
      repositories: [],
      links: [],
      scan: { state: "complete", scannedAt: null, note: null },
    })),
    updateRepository: vi.fn(async () => ({ ok: true })),
    saveMemory: vi.fn(async () => ({ ok: true as const, entry: {} })),
    removeMemory: vi.fn(async () => ({ ok: true })),
    onChanged: vi.fn(() => () => {}),
    onItemsChanged: vi.fn(() => () => {}),
    onRunEvent: vi.fn(() => () => {}),
    ...overrides,
  };
  (window as unknown as { vela: unknown }).vela = { workIntegration: api };
  return api as unknown as ApiMock;
}

type Wrapper = Awaited<ReturnType<typeof mount>>;

/** 模型目录（models store）夹具：页面只列已启用模型，停用的不出现 */
function seedModels() {
  const providers: ProviderSummary[] = [
    {
      id: "tars",
      name: "tars",
      protocol: "openai-chat",
      baseUrl: "https://gw.example.com/v1",
      enabled: true,
      hasApiKey: true,
      apiKeyMask: "sk-***",
      models: [
        { id: "C3KFV3DW/claude-fable-5-2", name: "claude-fable-5-2", enabled: true },
        { id: "gpt-6.1-sol", name: "gpt-6.1-sol", enabled: true },
        { id: "off-model", name: "off-model", enabled: false },
      ],
      createdAt: 1,
      updatedAt: 2,
    },
  ];
  useModelsStore().providers = providers;
}

/** 等一个微任务，让挂载时的异步 refresh 落定 */
async function flush(): Promise<void> {
  await flushPromises();
}

/**
 * 三个 Tab 都默认折叠：断言卡片内容前先展开所有分区。
 * 折叠/记忆相关的用例单独处理，不走这个助手。
 */
async function expandSections(_wrapper: Wrapper): Promise<void> {
  // 列表已改为平铺展示，不再有折叠分区；保留助手让既有用例聚焦卡片断言
  await flushPromises();
}

function runButton(wrapper: Wrapper) {
  const button = wrapper.findAll("button").find((entry) => entry.text() === "立即收集");
  if (!button) {
    throw new Error("找不到「立即收集」按钮");
  }
  return button;
}

async function chooseOption(wrapper: Wrapper, selector: string, label: string) {
  const field = wrapper.get(selector);
  await field.trigger("keydown", { key: "ArrowDown" });
  await flushPromises();
  const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
  const labels = options.map((option) => option.textContent?.trim());
  const choice = options[labels.indexOf(label)];
  expect(choice, `Missing ${label} in ${labels.join(", ")}`).toBeDefined();
  choice!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await flushPromises();
  expect(field.attributes("aria-expanded")).toBe("false");
  return labels;
}

async function openTab(wrapper: Wrapper, tab: "items" | "memory" | "runs" | "settings") {
  await wrapper.find(`[data-tab="${tab}"]`).trigger("click");
  await flushPromises();
}

function runOf(sources: WorkSourceStatus[], overrides: Partial<WorkCollectRun> = {}): WorkCollectRun {
  return {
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
    itemsSkipped: 0,
    error: null,
    sources,
    ...overrides,
  };
}

afterEach(() => {
  delete (window as unknown as { vela?: unknown }).vela;
});

beforeEach(() => {
  // 折叠状态存在 localStorage；每个用例从干净状态开始
  localStorage.clear();
});

const EXPANDED_SECTIONS_KEY = "zen.workIntegration.expandedSections";

/** 代码 / 日常 / 待分类各一条，用来验证折叠分区的拆分与顺序 */
function sectionedItems(): WorkItem[] {
  return [
    itemOf({ id: "code-1", status: "todo", kind: "code" }),
    itemOf({ id: "daily-1", status: "todo", kind: "daily" }),
    itemOf({ id: "unknown-1", status: "todo", kind: null }),
  ];
}

function storedExpanded(): Record<string, Record<string, boolean>> {
  return JSON.parse(localStorage.getItem(EXPANDED_SECTIONS_KEY) ?? "{}") as Record<
    string,
    Record<string, boolean>
  >;
}

describe("WorkIntegrationPage", () => {
  it("已登录时「立即收集」可用，点击即调用 runNow", async () => {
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

  it("没选项目空间时任务空态给引导，点按钮切到设置", async () => {
    installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    expect(wrapper.find("[data-project-missing]").text()).toContain("还没有选择飞书项目空间");
    await wrapper.find('[data-action="go-settings"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-settings="project"]').exists()).toBe(true);

    wrapper.unmount();
  });

  it("已选项目空间时任务空态不出现项目引导", async () => {
    installApi(true, {
      status: vi.fn(async () => statusOf(true, { settings: settingsOf({ projectKey: "ips_project" }) })),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    expect(wrapper.find("[data-project-missing]").exists()).toBe(false);

    wrapper.unmount();
  });

  it("未登录时「立即收集」禁用", async () => {
    installApi(false);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    expect(runButton(wrapper).attributes("disabled")).toBeDefined();

    wrapper.unmount();
  });

  it("runNow 返回 lark_permission_denied 时显示可读提示而非错误码", async () => {
    installApi(true, { runNow: vi.fn(async () => ({ ok: false, error: "lark_permission_denied" })) });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    await runButton(wrapper).trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("飞书应用缺少读取妙记的权限");
    expect(wrapper.text()).not.toContain("lark_permission_denied");

    wrapper.unmount();
  });

  it("任务区只有「未处理 / 推进中 / 已完成」三个 Tab，默认选中未处理并按 unhandled 拉取", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    // 默认 Tab 是未处理：请求参数就是状态分组 unhandled（= 待确认 ∪ 待推进）
    expect(api.listItems).toHaveBeenLastCalledWith({ status: "unhandled" });

    const tabs = wrapper.findAll("[data-item-filter]");
    expect(tabs.map((entry) => entry.attributes("data-item-filter"))).toEqual([
      "unhandled",
      "advancing",
      "done",
    ]);
    expect(tabs.map((entry) => entry.text())).toEqual(["未处理", "推进中", "已完成"]);
    expect(wrapper.find('[data-item-filter="unhandled"]').attributes("aria-pressed")).toBe("true");
    // 旧的「全部 / 待推进 / 待确认」平铺页不再渲染
    expect(wrapper.find('[data-item-filter="all"]').exists()).toBe(false);
    expect(wrapper.find('[data-item-filter="todo"]').exists()).toBe(false);
    expect(wrapper.find('[data-item-filter="pending_confirm"]').exists()).toBe(false);

    await wrapper.find('[data-item-filter="advancing"]').trigger("click");
    await flushPromises();
    expect(api.listItems).toHaveBeenLastCalledWith({ status: "advancing" });

    await wrapper.find('[data-item-filter="done"]').trigger("click");
    await flushPromises();
    expect(api.listItems).toHaveBeenLastCalledWith({ status: "done" });

    wrapper.unmount();
  });

  it("类型页签为全部 / 需求 / 缺陷 / 任务，切换后带 projectKind 重新拉取", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    const tabs = wrapper.findAll("[data-project-kind-filter]");
    expect(tabs.map((entry) => entry.attributes("data-project-kind-filter"))).toEqual([
      "all",
      "requirement",
      "defect",
      "task",
    ]);
    expect(tabs.map((entry) => entry.text())).toEqual(["全部", "需求", "缺陷", "任务"]);
    expect(wrapper.find('[data-project-kind-filter="all"]').attributes("aria-pressed")).toBe("true");

    await wrapper.find('[data-project-kind-filter="defect"]').trigger("click");
    await flushPromises();
    expect(api.listItems).toHaveBeenLastCalledWith({ status: "unhandled", projectKind: "defect" });

    wrapper.unmount();
  });

  it("不再渲染代码/日常折叠分区与分类编辑器", async () => {
    installApi(true, { listItems: vi.fn(async () => sectionedItems()) });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    expect(wrapper.find("[data-section-trigger]").exists()).toBe(false);
    expect(wrapper.findAll("[data-item-id]")).toHaveLength(3);
    expect(wrapper.find("[data-kind-badge]").exists()).toBe(false);
    expect(wrapper.find('[data-action="kind"]').exists()).toBe(false);

    wrapper.unmount();
  });

  it("时间范围默认全部时间，按工期口径；自定义起止日期与清除生效", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    expect(wrapper.find('[data-range="all"]').attributes("aria-pressed")).toBe("true");
    expect(api.listItems.mock.calls[0]?.[0]).toEqual({ status: "unhandled" });

    await wrapper.find('[data-range="today"]').trigger("click");
    await flushPromises();
    const filter = api.listItems.mock.calls.at(-1)?.[0] as {
      dateRange?: { field: string; from?: number };
    };
    expect(filter.dateRange?.field).toBe("schedule");
    expect(typeof filter.dateRange?.from).toBe("number");

    await wrapper.find('[data-date-from]').setValue("2026-12-01");
    await wrapper.find('[data-date-to]').setValue("2026-12-31");
    await wrapper.find('[data-date-apply]').trigger("click");
    await flushPromises();
    const custom = api.listItems.mock.calls.at(-1)?.[0] as {
      dateRange?: { field: string; from?: number; toExclusive?: number };
    };
    expect(custom.dateRange).toEqual({
      field: "schedule",
      from: new Date(2026, 11, 1).getTime(),
      toExclusive: new Date(2027, 0, 1).getTime(),
    });

    const calls = api.listItems.mock.calls.length;
    await wrapper.find('[data-date-from]').setValue("2026-12-31");
    await wrapper.find('[data-date-to]').setValue("2026-12-01");
    await wrapper.find('[data-date-apply]').trigger("click");
    await flushPromises();
    expect(wrapper.find("[data-date-error]").text()).toContain("开始日期不能晚于结束日期");
    expect(api.listItems.mock.calls.length).toBe(calls);

    await wrapper.find('[data-date-clear]').trigger("click");
    await flushPromises();
    expect(api.listItems).toHaveBeenLastCalledWith({ status: "unhandled" });
    expect(wrapper.find('[data-range="all"]').attributes("aria-pressed")).toBe("true");

    wrapper.unmount();
  });

  it("支持切换时间口径为飞书更新时间 / 首次收集时间", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await wrapper.find('[data-range="today"]').trigger("click");
    await flushPromises();

    await chooseOption(wrapper, "[data-date-field]", "飞书更新时间");
    const filter = api.listItems.mock.calls.at(-1)?.[0] as { dateRange?: { field: string } };
    expect(filter.dateRange?.field).toBe("upstreamUpdated");

    wrapper.unmount();
  });

  it("待确认任务逐项显示具体原因", async () => {
    installApi(true, {
      listItems: vi.fn(async () => [
        itemOf({ id: "a", confirmReason: "owner_unknown" }),
        itemOf({ id: "b", confirmReason: "intent_unclear" }),
        itemOf({ id: "c", confirmReason: "kind_unclear" }),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await expandSections(wrapper);

    const reasons = wrapper.findAll("[data-confirm-reason]");
    expect(reasons.map((entry) => entry.attributes("data-confirm-reason"))).toEqual([
      "owner_unknown",
      "intent_unclear",
      "kind_unclear",
    ]);
    expect(reasons[0]?.text()).toContain("负责人待确认");
    expect(reasons[1]?.text()).toContain("意图不明确");
    expect(reasons[2]?.text()).toContain("分类不明确");

    wrapper.unmount();
  });

  it("负责人未知的待确认任务可以直接标记完成", async () => {
    const api = installApi(true, {
      listItems: vi.fn(async () => [
        itemOf({ id: "unknown-owner", ownerName: null, confirmReason: "owner_unknown" }),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await expandSections(wrapper);

    const card = wrapper.find('[data-item-id="unknown-owner"]');
    expect(card.exists()).toBe(true);
    await card.find('[data-action="done"]').trigger("click");
    await flushPromises();

    expect(api.setItemStatus).toHaveBeenCalledWith("unknown-owner", "done");

    wrapper.unmount();
  });

  it("卡片展示工单类型、完整负责人、版本排期与推进入口，不再有分类徽标编辑器", async () => {
    installApi(true, {
      listItems: vi.fn(async () => [
        itemOf({
          id: "req-1",
          status: "todo",
          kind: "code",
          title: "优化 BI 电量显示",
          projectKind: "requirement",
          projectTypeName: "产品需求",
          owners: [
            { key: "u1", name: "A" },
            { key: "u2", name: "B" },
            { key: "u3", name: "C" },
            { key: "u4", name: "D" },
            { key: "u5", name: "E" },
            { key: "u6", name: "Reynold Zhou" },
          ],
          ownerSelf: true,
          upstreamStatus: "进行中",
          upstreamVersion: "S-XRobot-2.16.1",
          planVersion: "S-XRobot-2.16.1",
          planDates: [{ label: "计划开始", at: new Date(2026, 11, 1).getTime(), source: "schedule_start" }],
          projectHint: "ats-bi-server",
          workspacePath: "/Users/me/ats-bi-server",
        }),
        itemOf({ id: "daily-1", status: "todo", kind: "daily" }),
        itemOf({ id: "unknown-1", status: "todo", kind: null }),
      ]),
      listMemory: vi.fn(async () => [
        {
          id: "m1",
          projectName: "ats-bi-server",
          aliases: [],
          workspacePath: "/Users/me/ats-bi-server",
          currentVersion: "feature/2.16.0",
          enabled: true,
        },
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await expandSections(wrapper);

    const req = wrapper.find('[data-item-id="req-1"]');
    expect(req.find('[data-project-kind="requirement"]').text()).toContain("需求");
    expect(req.find("[data-project-type-name]").text()).toContain("产品需求");
    expect(req.find("[data-item-owners]").text()).toContain("Reynold Zhou");
    expect(req.find("[data-item-owners]").text()).toContain("A");
    expect(req.find("[data-owner-self]").exists()).toBe(true);
    expect(req.find("[data-plan-version]").text()).toContain("S-XRobot-2.16.1");
    expect(req.find("[data-plan-date]").exists()).toBe(true);
    expect(req.find("[data-item-workspace]").text()).toContain("/Users/me/ats-bi-server");
    expect(req.find("[data-item-version]").text()).toContain("feature/2.16.0");
    expect(req.find('[data-action="advance"]').exists()).toBe(true);
    expect(req.find("[data-kind-badge]").exists()).toBe(false);
    expect(req.find('[data-action="kind"]').exists()).toBe(false);

    const daily = wrapper.find('[data-item-id="daily-1"]');
    expect(daily.find("[data-kind-badge]").exists()).toBe(false);
    expect(daily.find('[data-action="advance"]').exists()).toBe(false);
    expect(daily.find('[data-action="done"]').exists()).toBe(true);

    const unknown = wrapper.find('[data-item-id="unknown-1"]');
    expect(unknown.find("[data-project-kind-pending]").text()).toContain("类型待确认");
    expect(unknown.find("[data-kind-badge]").exists()).toBe(false);
    expect(unknown.find("[data-advance-hint]").text()).toContain("将先生成澄清计划");

    wrapper.unmount();
  });

  it("未分类条目点「推进」直接发请求，不要求先补负责人或分类", async () => {
    const api = installApi(true, {
      listItems: vi.fn(async () => [
        itemOf({ id: "unknown-1", status: "todo", kind: null, ownerName: null, confirmReason: "owner_unknown" }),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await expandSections(wrapper);

    const card = wrapper.find('[data-item-id="unknown-1"]');
    await card.find('[data-action="advance"]').trigger("click");
    await flushPromises();

    expect(api.advance).toHaveBeenCalledWith("unknown-1", "new");

    wrapper.unmount();
  });

  it.each([
    ["state_update_failed", "任务状态没写回"],
    ["session_create_failed", "执行会话没建出来"],
  ])("blockedReason=%s 显示对应的推进失败文案，不用「未授权目录」兜底", async (reason, expected) => {
    installApi(true, {
      listItems: vi.fn(async () => [
        itemOf({ id: `blocked-${reason}`, status: "todo", kind: "code", blockedReason: reason }),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await expandSections(wrapper);

    const blocked = wrapper.find(`[data-item-id="blocked-${reason}"] [data-blocked-reason]`);
    expect(blocked.attributes("data-blocked-reason")).toBe(reason);
    expect(blocked.text()).toContain(expected);
    expect(blocked.text()).not.toContain("还没有授权工作目录");

    wrapper.unmount();
  });

  it("推进失败时按返回原因码提示，不把失败说成授权问题", async () => {
    installApi(true, {
      listItems: vi.fn(async () => [itemOf({ id: "code-1", status: "todo", kind: "code" })]),
      advance: vi.fn(async () => ({ ok: false, reason: "state_update_failed" })),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await expandSections(wrapper);

    await wrapper.find('[data-item-id="code-1"] [data-action="advance"]').trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("任务状态没写回");
    expect(wrapper.text()).not.toContain("还没有授权工作目录");

    wrapper.unmount();
  });

  it("删除要先二次确认，确认后只删本地任务；取消不调用接口", async () => {
    const api = installApi(true, {
      listItems: vi.fn(async () => [itemOf({ id: "del-1", status: "done", kind: "daily" })]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await wrapper.find('[data-item-filter="done"]').trigger("click");
    await flushPromises();
    await expandSections(wrapper);

    await wrapper.find('[data-action="delete"]').trigger("click");
    await flushPromises();

    const dialog = document.querySelector("[data-delete-dialog]");
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("关联的执行会话会保留");
    expect(api.deleteItem).not.toHaveBeenCalled();

    const cancel = document.querySelector<HTMLElement>('[data-action="delete-cancel"]');
    cancel?.click();
    await flushPromises();
    expect(api.deleteItem).not.toHaveBeenCalled();
    expect(document.querySelector("[data-delete-dialog]")).toBeNull();

    await wrapper.find('[data-action="delete"]').trigger("click");
    await flushPromises();
    document.querySelector<HTMLElement>('[data-action="delete-confirm"]')?.click();
    await flushPromises();

    expect(api.deleteItem).toHaveBeenCalledWith("del-1");
    expect(document.querySelector("[data-delete-dialog]")).toBeNull();

    wrapper.unmount();
  });

  it("删除被拒时在弹窗里说明，不假装删掉", async () => {
    installApi(true, {
      listItems: vi.fn(async () => [itemOf({ id: "del-2", status: "done" })]),
      deleteItem: vi.fn(async () => ({ ok: false })),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await wrapper.find('[data-item-filter="done"]').trigger("click");
    await flushPromises();
    await expandSections(wrapper);

    await wrapper.find('[data-action="delete"]').trigger("click");
    await flushPromises();
    document.querySelector<HTMLElement>('[data-action="delete-confirm"]')?.click();
    await flushPromises();

    expect(document.querySelector("[data-delete-error]")?.textContent).toContain("删除失败");
    expect(document.querySelector("[data-delete-dialog]")).not.toBeNull();

    wrapper.unmount();
  });

  it("记忆面板展示自动发现的仓库、关联工单与刷新/忽略/取消关联", async () => {
    const repoMemory = {
      repositories: [
        {
          id: "repo-1",
          path: "/tmp/ws/ats-bi",
          relativePath: "ats-bi",
          name: "ats-bi",
          branch: "feature/2.16",
          head: "abc1234",
          tag: "v2.16.0",
          lastCommitAt: Date.parse("2026-12-01T00:00:00"),
          firstScannedAt: 1,
          lastScannedAt: 2,
          available: true,
          ignored: false,
          scanComplete: true,
          scanNote: null,
        },
      ],
      links: [
        {
          repositoryId: "repo-1",
          itemId: "item-1",
          title: "优化 BI 电量显示",
          status: "todo" as const,
          projectKind: "requirement" as const,
          planVersion: "S-2.16.1",
          planStartAt: Date.parse("2026-12-01T00:00:00"),
          planEndAt: Date.parse("2026-12-10T00:00:00"),
          basis: "workspace" as const,
          enabled: true,
          linkedAt: 1,
          confirmedAt: 2,
        },
      ],
      scan: { state: "complete" as const, scannedAt: 2, note: null },
    };
    const api = installApi(true, {
      listItems: vi.fn(async () => [itemOf({ id: "item-1", title: "优化 BI 电量显示", status: "todo" })]),
      listRepositories: vi.fn(async () => repoMemory),
      refreshRepositories: vi.fn(async () => repoMemory),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "memory");

    const section = wrapper.find("[data-repo-memory]");
    expect(section.exists()).toBe(true);
    expect(section.text()).toContain("ats-bi");
    expect(section.text()).toContain("feature/2.16");
    expect(section.text()).toContain("v2.16.0");
    expect(section.text()).toContain("S-2.16.1");
    expect(section.find('[data-repo-link="item-1"]').text()).toContain("工单选择的目录");

    await wrapper.find("[data-repo-refresh]").trigger("click");
    await flushPromises();
    expect(api.refreshRepositories).toHaveBeenCalled();

    await wrapper.find("[data-repo-unlink]").trigger("click");
    await flushPromises();
    expect(api.updateRepository).toHaveBeenCalledWith({
      repositoryId: "repo-1",
      itemId: "item-1",
      linked: false,
    });

    await wrapper.find("[data-repo-ignore]").trigger("click");
    await flushPromises();
    expect(api.updateRepository).toHaveBeenCalledWith({ repositoryId: "repo-1", ignored: true });

    wrapper.unmount();
  });

  it("列表走服务端分页：显示加载更多并在点击后带游标追加", async () => {
    const listItemsPage = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, items: [itemOf({ id: "p1", status: "todo" })], nextCursor: "next-1" })
      .mockResolvedValueOnce({ ok: true, items: [itemOf({ id: "p2", status: "todo" })], nextCursor: null });
    installApi(true, { listItemsPage: listItemsPage as never });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    expect(listItemsPage.mock.calls[0]?.[0]).toMatchObject({ status: "unhandled" });
    expect(wrapper.findAll("[data-item-id]").map((entry) => entry.attributes("data-item-id"))).toEqual(["p1"]);
    await wrapper.find("[data-load-more]").trigger("click");
    await flushPromises();
    expect(listItemsPage.mock.calls[1]?.[0]).toMatchObject({ status: "unhandled", cursor: "next-1" });
    expect(wrapper.findAll("[data-item-id]").map((entry) => entry.attributes("data-item-id"))).toEqual(["p1", "p2"]);
    expect(wrapper.find("[data-load-more]").exists()).toBe(false);

    wrapper.unmount();
  });

  it("记忆 Tab 可以新增、编辑、删除项目记忆", async () => {
    const api = installApi(true, {
      listMemory: vi.fn(async () => [
        {
          id: "m1",
          projectName: "ats-bi-server",
          aliases: ["bi"],
          workspacePath: "/Users/me/ats-bi-server",
          currentVersion: "feature/2.16.0",
          enabled: true,
        },
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "memory");

    expect(wrapper.find("[data-panel='memory']").text()).toContain("只在唯一匹配时采用");
    expect(wrapper.find("[data-memory-id='m1']").text()).toContain("ats-bi-server");
    expect(wrapper.find("[data-memory-id='m1']").text()).toContain("feature/2.16.0");

    // 新增：名称 + 目录都填才能保存
    await wrapper.find('[data-memory-field="name"]').setValue("zen-ui");
    await wrapper.find('[data-memory-field="aliases"]').setValue("zen, ui");
    await wrapper.find('[data-memory-field="workspace"]').setValue("/Users/me/zen");
    await wrapper.find('[data-memory-field="version"]').setValue("feature/ui");
    expect(wrapper.find('[data-action="memory-save"]').attributes("disabled")).toBeUndefined();
    await wrapper.find('[data-action="memory-save"]').trigger("click");
    await flushPromises();

    expect(api.saveMemory).toHaveBeenLastCalledWith({
      id: undefined,
      projectName: "zen-ui",
      aliases: ["zen", "ui"],
      workspacePath: "/Users/me/zen",
      currentVersion: "feature/ui",
      enabled: true,
    });

    // 编辑：载入已有条目后带 id 保存
    await wrapper.find("[data-memory-id='m1'] [data-action='memory-edit']").trigger("click");
    await flushPromises();
    await wrapper.find('[data-memory-field="version"]').setValue("feature/2.17.0");
    await wrapper.find('[data-action="memory-save"]').trigger("click");
    await flushPromises();
    expect(api.saveMemory).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "m1", projectName: "ats-bi-server", currentVersion: "feature/2.17.0" }),
    );

    // 删除
    await wrapper.find("[data-memory-id='m1'] [data-action='memory-remove']").trigger("click");
    await flushPromises();
    expect(api.removeMemory).toHaveBeenCalledWith("m1");

    wrapper.unmount();
  });

  it("记忆保存失败时显示目录校验原因，不清空表单", async () => {
    installApi(true, {
      saveMemory: vi.fn(async () => ({ ok: false as const, error: "invalid_path" as const })),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "memory");

    await wrapper.find('[data-memory-field="name"]').setValue("ats-bi-server");
    await wrapper.find('[data-memory-field="workspace"]').setValue("/not/exist");
    await wrapper.find('[data-action="memory-save"]').trigger("click");
    await flushPromises();

    expect(wrapper.find("[data-memory-error]").text()).toContain("目录不存在");
    expect((wrapper.find('[data-memory-field="name"]').element as HTMLInputElement).value).toBe("ats-bi-server");

    wrapper.unmount();
  });

  it("文档地址只作推进参考材料：逐条列出现有文档，不显示扫描间隔与扫描状态", async () => {
    installApi(true, {
      status: vi.fn(async () =>
        statusOf(true, {
          settings: settingsOf({
            docSources: [
              { id: "l1", url: "https://a.feishu.cn/docx/1", label: "迭代看板", intervalMinutes: 60, enabled: true, lastScannedAt: 100 },
              { id: "l2", url: "https://a.feishu.cn/sheets/2", label: "需求表", intervalMinutes: 30, enabled: false, lastScannedAt: null },
            ],
          }),
        }),
      ),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    const rows = wrapper.findAll("[data-link-id]");
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => (row.find('[data-link-field="label"]').element as HTMLInputElement).value)).toEqual([
      "迭代看板",
      "需求表",
    ]);
    // 后端已不再扫描：间隔与扫描状态都不再渲染
    expect(wrapper.find('[data-link-field="interval"]').exists()).toBe(false);
    expect(wrapper.find("[data-link-status]").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("扫描间隔");
    expect(wrapper.text()).not.toContain("尚未扫描");

    wrapper.unmount();
  });

  it("点「添加文档」只展开空白草稿，不发起保存请求", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    await wrapper.find('[data-action="add-link"]').trigger("click");
    await flushPromises();

    expect(wrapper.find("[data-link-draft]").exists()).toBe(true);
    expect(api.setDocSources).not.toHaveBeenCalled();
    // 空地址：保存禁用，行内说明原因
    expect(wrapper.find('[data-action="save-link-draft"]').attributes("disabled")).toBeDefined();
    expect(wrapper.find("[data-link-draft-error]").text()).toContain("https");

    wrapper.unmount();
  });

  it("草稿填好 https 后保存只发一次请求，成功后草稿转正式行", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    await wrapper.find('[data-action="add-link"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-link-draft-field="label"]').setValue("需求文档");
    await wrapper.find('[data-link-draft-field="url"]').setValue("https://a.feishu.cn/docx/1");
    await flushPromises();

    const save = wrapper.find('[data-action="save-link-draft"]');
    expect(save.attributes("disabled")).toBeUndefined();
    await save.trigger("click");
    await flushPromises();

    expect(api.setDocSources).toHaveBeenCalledTimes(1);
    const saved = api.setDocSources.mock.calls[0]?.[0] as Array<{ url: string; label: string }>;
    expect(saved).toHaveLength(1);
    expect(saved[0]?.url).toBe("https://a.feishu.cn/docx/1");
    expect(saved[0]?.label).toBe("需求文档");
    expect(wrapper.find("[data-link-draft]").exists()).toBe(false);
    expect(wrapper.findAll("[data-link-id]")).toHaveLength(1);

    // 已保存的文档改启停 / 间隔，仍走 setDocSources
    await wrapper.find("[data-link-id] [data-link-field='enabled']").trigger("click");
    await flushPromises();
    const toggled = api.setDocSources.mock.calls.at(-1)?.[0] as Array<{ enabled: boolean }>;
    expect(toggled[0]?.enabled).toBe(false);

    wrapper.unmount();
  });

  it("保存失败时保留草稿与已填内容，并在行内显示原因", async () => {
    installApi(true, {
      setDocSources: vi.fn(async () => ({
        ok: false as const,
        error: "limit" as const,
        settings: settingsOf(),
      })),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    await wrapper.find('[data-action="add-link"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-link-draft-field="url"]').setValue("https://a.feishu.cn/docx/1");
    await flushPromises();
    await wrapper.find('[data-action="save-link-draft"]').trigger("click");
    await flushPromises();

    expect(wrapper.find("[data-link-draft]").exists()).toBe(true);
    expect((wrapper.find('[data-link-draft-field="url"]').element as HTMLInputElement).value).toBe(
      "https://a.feishu.cn/docx/1",
    );
    expect(wrapper.find("[data-link-error]").text()).toContain("上限");

    wrapper.unmount();
  });

  it("保存中重复点击只发一次请求", async () => {
    const api = installApi(true, {
      setDocSources: vi.fn(
        () =>
          new Promise<{ ok: boolean; settings: WorkIntegrationSettings }>((resolve) => {
            setTimeout(() => resolve({ ok: true, settings: settingsOf() }), 5);
          }),
      ),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    await wrapper.find('[data-action="add-link"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-link-draft-field="url"]').setValue("https://a.feishu.cn/docx/1");
    await flushPromises();

    const save = wrapper.find('[data-action="save-link-draft"]');
    await save.trigger("click");
    await save.trigger("click");
    expect(api.setDocSources).toHaveBeenCalledTimes(1);

    wrapper.unmount();
  });

  it("打开项目区块会拉列表，选中后保存发出 setProject(key, name)", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    // 只在打开设置页时拉，任务页不预先请求
    expect(api.listProjects).not.toHaveBeenCalled();

    await openTab(wrapper, "settings");

    expect(api.listProjects).toHaveBeenCalledTimes(1);
    const options = await chooseOption(wrapper, "[data-project-select]", "安波福 BI（ips_project）");
    expect(options).toEqual(["选择项目空间", "安波福 BI（ips_project）", "TARS（tars_ai）"]);

    expect(wrapper.get("[data-project-select]").text()).toBe("安波福 BI（ips_project）");
    await flushPromises();
    await wrapper.find('[data-action="save-project"]').trigger("click");
    await flushPromises();

    expect(api.setProject).toHaveBeenLastCalledWith("ips_project", "安波福 BI");
    wrapper.unmount();
  });

  it("手填 simple_name：非法禁用保存并说明原因，合法可保存", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    await wrapper.find('[data-action="toggle-manual"]').trigger("click");
    await flushPromises();
    expect(wrapper.find("[data-project-select]").exists()).toBe(false);

    await wrapper.find('[data-project-field="manual-key"]').setValue("bad key!");
    await flushPromises();
    expect(wrapper.find('[data-action="save-project"]').attributes("disabled")).toBeDefined();
    expect(wrapper.find("[data-project-manual-error]").text()).toContain("只能包含字母、数字");

    await wrapper.find('[data-project-field="manual-key"]').setValue("tars_ai");
    await flushPromises();
    expect(wrapper.find('[data-action="save-project"]').attributes("disabled")).toBeUndefined();
    await wrapper.find('[data-action="save-project"]').trigger("click");
    await flushPromises();

    expect(api.setProject).toHaveBeenLastCalledWith("tars_ai", "TARS");
    wrapper.unmount();
  });

  it.each([
    ["meegle_cli_missing", "没找到 meegle CLI", "npm i -g @lark-project/meegle"],
    ["meegle_not_logged_in", "未登录或登录已过期", "meegle auth login"],
    ["meegle_cli_failed", "调用 meegle 失败", "meegle project search 失败：exit 1"],
  ])("项目列表失败 %s 时显示原因与提示，不显示成「没有项目」", async (error, expected, hint) => {
    installApi(true, {
      listProjects: vi.fn(async () => ({ ok: false as const, projects: [], error, hint })),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    const block = wrapper.find("[data-project-list-error]");
    expect(block.attributes("data-project-list-error")).toBe(error);
    expect(block.text()).toContain(expected);
    expect(wrapper.find("[data-project-list-hint]").text()).toContain(hint);
    expect(wrapper.find("[data-project-list-empty]").exists()).toBe(false);
    // 「没配项目」与「列表读取失败」是两件事，不能混为一谈
    expect(wrapper.find("[data-project-status]").attributes("data-project-status")).toBe("unconfigured");

    wrapper.unmount();
  });

  it("清除项目发出 setProject(null)", async () => {
    const api = installApi(true, {
      status: vi.fn(async () =>
        statusOf(true, { settings: settingsOf({ projectKey: "ips_project", projectName: "安波福 BI" }) }),
      ),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    await wrapper.find('[data-action="clear-project"]').trigger("click");
    await flushPromises();

    expect(api.setProject).toHaveBeenLastCalledWith(null, null);
    wrapper.unmount();
  });

  it.each([
    ["meegle_cli_missing", "cli_missing", "没找到 meegle CLI"],
    ["meegle_not_logged_in", "not_logged_in", "未登录或登录已过期"],
    ["meegle_no_access", "no_access", "读不到该项目"],
    ["state_filter_unverified", "state_unverified", "无法确认「已关闭/已完成」"],
    ["meegle_query_incomplete", "incomplete", "分页没有取全"],
  ])("收集结局 %s 时按 %s 显示状态文案与 hint，不用「需安装 CLI」兜底", async (reason, state, expected) => {
    installApi(true, {
      status: vi.fn(async () => statusOf(true, { settings: settingsOf({ projectKey: "ips_project" }) })),
      listRuns: vi.fn(async () => [
        runOf([
          {
            id: "feishu_project" as const,
            status: "failed" as const,
            count: 0,
            reason,
            hint: "按提示处理后重试。",
          },
        ]),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    const status = wrapper.find("[data-project-status]");
    expect(status.attributes("data-project-status")).toBe(state);
    expect(status.text()).toContain(expected);
    expect(wrapper.find("[data-project-hint]").text()).toContain("按提示处理后重试");

    wrapper.unmount();
  });

  it("旧链接没迁移成空间时提示重新选择，而不是「需安装 CLI」", async () => {
    installApi(true, {
      status: vi.fn(async () => statusOf(true, { settings: settingsOf({ projectKey: "ips_project" }) })),
      listRuns: vi.fn(async () => [
        runOf([
          {
            id: "feishu_project" as const,
            status: "failed" as const,
            count: 0,
            reason: "project_unsupported",
            hint: "需要本机安装 meegle-cli 并完成项目授权。",
          },
        ]),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    const state = wrapper.find("[data-project-status]");
    expect(state.attributes("data-project-status")).toBe("unsupported");
    expect(state.text()).toContain("重新选择项目");
    expect(wrapper.find("[data-project-hint]").text()).toContain("meegle-cli");

    wrapper.unmount();
  });

  it("项目来源的任务卡片显示需求/缺陷标签与工单状态", async () => {
    installApi(true, {
      listItems: vi.fn(async () => [
        itemOf({
          id: "proj-1",
          status: "todo",
          kind: "code",
          sources: [
            {
              id: "s1",
              kind: "project",
              sourceId: "ips_project|req|x1",
              sourceName: "飞书项目·需求·登录页改造",
              authorName: "张三",
              sentAt: 1,
              excerpt: "状态：进行中；类型：需求；关联：负责；链接：https://project.feishu.cn/x1",
              url: "https://project.feishu.cn/x1",
            },
            {
              id: "s2",
              kind: "project",
              sourceId: "ips_project|defect|x2",
              sourceName: "飞书项目·缺陷·导出乱码",
              authorName: "张三",
              sentAt: 2,
              excerpt: "状态：待修复；类型：缺陷；关联：参与；链接：https://project.feishu.cn/x2",
              url: "https://project.feishu.cn/x2",
            },
          ],
        }),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await expandSections(wrapper);

    const card = wrapper.find('[data-item-id="proj-1"]');
    const badges = card.findAll("[data-project-kind]");
    expect(badges.map((entry) => entry.attributes("data-project-kind"))).toEqual(["requirement", "defect"]);
    expect(badges[0]?.text()).toContain("需求");
    expect(badges[0]?.find("[data-project-item-status]").text()).toContain("进行中");
    expect(badges[1]?.text()).toContain("缺陷");
    expect(badges[1]?.find("[data-project-item-status]").text()).toContain("待修复");
    // 与分类徽标复用统一 Tag，并保留现有颜色令牌
    expect(badges[0]?.attributes("data-slot")).toBe("tag");
    expect(badges[0]?.attributes("data-size")).toBe("compact");
    expect(badges[0]?.classes().join(" ")).toContain("border-[var(--color-line)]");

    wrapper.unmount();
  });

  it("上游状态徽标：有 upstreamStatus 才显示，离开允许状态只换颜色、不写成失败/已完成", async () => {
    installApi(true, {
      listItems: vi.fn(async () => [
        itemOf({ id: "up-active", status: "todo", kind: "code", upstreamStatus: "进行中", upstreamActive: true }),
        itemOf({
          id: "up-inactive",
          status: "todo",
          kind: "code",
          upstreamStatus: "已结束",
          upstreamActive: false,
          blockedReason: "upstream_inactive:已结束",
        }),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await expandSections(wrapper);

    const active = wrapper.find('[data-item-id="up-active"] [data-upstream-status]');
    expect(active.text()).toContain("上游：进行中");
    expect(active.attributes("data-upstream-active")).toBe("true");

    const inactive = wrapper.find('[data-item-id="up-inactive"] [data-upstream-status]');
    expect(inactive.text()).toContain("上游：已结束");
    expect(inactive.attributes("data-upstream-active")).toBe("false");
    // 中性 / 警示色区分，但既不是「失败」也不是「已完成」
    expect(inactive.classes().join(" ")).not.toBe(active.classes().join(" "));
    expect(inactive.text()).not.toContain("失败");
    expect(inactive.text()).not.toContain("已完成");

    wrapper.unmount();
  });

  it("blockedReason=upstream_inactive:已结束 显示上游文案，不冒充推进失败", async () => {
    installApi(true, {
      listItems: vi.fn(async () => [
        itemOf({
          id: "up-blocked",
          status: "todo",
          kind: "code",
          upstreamStatus: "已结束",
          upstreamActive: false,
          blockedReason: "upstream_inactive:已结束",
        }),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await expandSections(wrapper);

    const blocked = wrapper.find('[data-item-id="up-blocked"] [data-blocked-reason]');
    expect(blocked.attributes("data-blocked-reason")).toBe("upstream_inactive:已结束");
    expect(blocked.text()).toContain("上游已结束");
    expect(blocked.text()).toContain("已停止自动推进");
    expect(blocked.text()).toContain("可手动处理");
    // 不能复用 run_failed / 推进失败一类文案
    expect(blocked.text()).not.toContain("执行会话没建出来");
    expect(blocked.text()).not.toContain("任务状态没写回");
    expect(blocked.text()).not.toContain("upstream_inactive");

    wrapper.unmount();
  });

  it("上游不活跃时点推进先弹轻确认，取消不发请求、确认后才发 advance", async () => {
    const api = installApi(true, {
      listItems: vi.fn(async () => [
        itemOf({
          id: "up-confirm",
          status: "todo",
          kind: "code",
          upstreamStatus: "已结束",
          upstreamActive: false,
          blockedReason: "upstream_inactive:已结束",
        }),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await expandSections(wrapper);

    // 上游不活跃时按钮仍可点（后端允许手动推进）
    const advanceButton = wrapper.find('[data-item-id="up-confirm"] [data-action="advance"]');
    expect(advanceButton.attributes("disabled")).toBeUndefined();
    await advanceButton.trigger("click");
    await flushPromises();

    const dialog = document.querySelector("[data-advance-confirm]");
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("上游已结束，确认仍要推进？");
    expect(api.advance).not.toHaveBeenCalled();

    document.querySelector<HTMLElement>('[data-action="advance-cancel"]')?.click();
    await flushPromises();
    expect(api.advance).not.toHaveBeenCalled();
    expect(document.querySelector("[data-advance-confirm]")).toBeNull();

    await advanceButton.trigger("click");
    await flushPromises();
    document.querySelector<HTMLElement>('[data-action="advance-confirm"]')?.click();
    await flushPromises();

    expect(api.advance).toHaveBeenCalledWith("up-confirm", "new");
    expect(document.querySelector("[data-advance-confirm]")).toBeNull();

    wrapper.unmount();
  });

  it("没有 upstream 字段的卡片保持原状：无徽标、无阻断文案、点推进直接发请求", async () => {
    const api = installApi(true, {
      listItems: vi.fn(async () => [itemOf({ id: "plain-1", status: "todo", kind: "code" })]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await expandSections(wrapper);

    const card = wrapper.find('[data-item-id="plain-1"]');
    expect(card.find("[data-upstream-status]").exists()).toBe(false);
    expect(card.find("[data-blocked-reason]").exists()).toBe(false);

    await card.find('[data-action="advance"]').trigger("click");
    await flushPromises();

    expect(document.querySelector("[data-advance-confirm]")).toBeNull();
    expect(api.advance).toHaveBeenCalledWith("plain-1", "new");

    wrapper.unmount();
  });

  it("文档地址达到上限时给出提示且不能再添加", async () => {
    const docSources = Array.from({ length: 10 }, (_, index) => ({
      id: `l${index}`,
      url: `https://a.feishu.cn/docx/${index}`,
      label: `文档 ${index}`,
      intervalMinutes: 60,
      enabled: true,
      lastScannedAt: null,
    }));
    const api = installApi(true, {
      status: vi.fn(async () => statusOf(true, { settings: settingsOf({ docSources }) })),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    expect(wrapper.find("[data-link-count]").text()).toBe("已添加 10/10");
    expect(wrapper.find('[data-action="add-link"]').attributes("disabled")).toBeDefined();
    expect(wrapper.find("[data-link-draft]").exists()).toBe(false);
    expect(api.setDocSources).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it("已有会话的工单点推进先选延续已有会话还是新开会话", async () => {
    const advance = vi.fn(async (_id: string, strategy: string) => ({
      ok: true,
      sessionId: strategy === "new" ? "s-new" : "s-old",
    }));
    const api = installApi(true, {
      listItems: vi.fn(async () => [
        itemOf({ id: "with-session", status: "todo", sessionId: "s-old" }),
      ]),
      advance: advance as never,
    });
    (openSessionById as Mock).mockClear();
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await expandSections(wrapper);

    // 有会话：先弹选择框，不直接调用推进/跳转
    await wrapper.find('[data-item-id="with-session"] [data-action="advance"]').trigger("click");
    await flushPromises();
    expect(document.querySelector("[data-session-choice]")).not.toBeNull();
    expect(api.advance).not.toHaveBeenCalled();
    expect(openSessionById).not.toHaveBeenCalled();

    // 取消：什么都不做
    document.querySelector<HTMLElement>('[data-action="session-choice-cancel"]')?.click();
    await flushPromises();
    expect(document.querySelector("[data-session-choice]")).toBeNull();
    expect(api.advance).not.toHaveBeenCalled();

    // 新开会话：带 new 策略推进，并跳到新会话
    await wrapper.find('[data-item-id="with-session"] [data-action="advance"]').trigger("click");
    await flushPromises();
    document.querySelector<HTMLElement>('[data-action="advance-new-session"]')?.click();
    await flushPromises();
    expect(advance).toHaveBeenLastCalledWith("with-session", "new");
    expect(openSessionById).toHaveBeenCalledWith("s-new");

    // 延续已有会话：带 resume 策略推进，并跳到已有会话
    await wrapper.find('[data-item-id="with-session"] [data-action="advance"]').trigger("click");
    await flushPromises();
    document.querySelector<HTMLElement>('[data-action="advance-resume-session"]')?.click();
    await flushPromises();
    expect(advance).toHaveBeenLastCalledWith("with-session", "resume");
    expect(openSessionById).toHaveBeenLastCalledWith("s-old");

    wrapper.unmount();
  });

  it("推进成功但有材料缺口时给出非阻断提示", async () => {
    installApi(true, {
      listItems: vi.fn(async () => [itemOf({ id: "code-1", status: "todo", kind: "code" })]),
      advance: vi.fn(async () => ({
        ok: true,
        sessionId: "s1",
        materials: {
          docs: 0,
          evidence: 1,
          gaps: [
            { label: "需求文档", url: "https://a.feishu.cn/docx/1", reason: "无权限（lark_permission_denied）" },
          ],
        },
      })),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await expandSections(wrapper);

    await wrapper.find('[data-item-id="code-1"] [data-action="advance"]').trigger("click");
    await flushPromises();

    const notice = wrapper.find("[data-advance-gaps]");
    expect(notice.exists()).toBe(true);
    expect(notice.text()).toContain("需求文档");
    expect(notice.text()).toContain("无权限");

    wrapper.unmount();
  });

  it("设置页说明文档只作推进参考材料，不再定期扫描", async () => {
    installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    expect(wrapper.text()).toContain("只在推进工单时按相关性读取");
    expect(wrapper.text()).toContain("不会阻断推进");

    wrapper.unmount();
  });

  it("收集记录：停用来源显示「已停用」，项目来源照常显示读到的需求条数", async () => {
    installApi(true, {
      listRuns: vi.fn(async () => [
        runOf([
          { id: "group_mention" as const, status: "skipped" as const, count: 0, reason: "source_disabled" },
          { id: "dm" as const, status: "skipped" as const, count: 0, reason: "source_disabled" },
          { id: "meeting_minutes" as const, status: "skipped" as const, count: 0, reason: "source_disabled" },
          { id: "feishu_project" as const, status: "ok" as const, count: 3, reason: null },
        ]),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "runs");

    // 三个停用来源固定 skipped + source_disabled：显示「已停用」，不能像「查了 0 条」
    expect(wrapper.findAll("[data-source-disabled]")).toHaveLength(3);
    expect(wrapper.findAll("[data-source]")).toHaveLength(4);
    expect(wrapper.find('[data-source="group_mention"]').text()).toContain("已停用");
    expect(wrapper.text()).not.toContain("已查询 0 条");
    // 项目来源照常显示条数
    expect(wrapper.find('[data-source="feishu_project"]').text()).toContain("已查询 3 条");

    wrapper.unmount();
  });

  it("整批失败是「没选项目空间」时给出明确引导，不显示原因码", async () => {
    installApi(true, {
      listRuns: vi.fn(async () => [runOf([], { ok: false, error: "project_not_configured" })]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "runs");

    expect(wrapper.text()).toContain("还没有选择飞书项目空间");
    expect(wrapper.text()).toContain("「飞书项目空间」");
    expect(wrapper.text()).not.toContain("project_not_configured");

    wrapper.unmount();
  });

  it("项目来源的失败原因用可读文案，不露 meegle 原因码", async () => {
    installApi(true, {
      listRuns: vi.fn(async () => [
        runOf([{ id: "feishu_project" as const, status: "skipped" as const, count: 0, reason: "meegle_cli_missing" }]),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "runs");

    const text = wrapper.text();
    expect(text).toContain("没找到 meegle CLI");
    expect(text).not.toContain("meegle_cli_missing");
    expect(text).not.toContain("workIntegration.");

    wrapper.unmount();
  });

  it("查询时段：显示已保存的周期与起止时间，选「每周」出现星期多选", async () => {
    const api = installApi(true, {
      status: vi.fn(async () =>
        statusOf(true, {
          settings: settingsOf({
            schedule: { frequency: "daily", startTime: "09:00", endTime: "18:00" },
          }),
        }),
      ),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    const select = wrapper.find('[data-schedule-field="frequency"]');
    expect(select.text()).toBe("每天");
    // 起止时间按已保存值回填
    expect(wrapper.get('[data-schedule-field="start"]').text()).toBe("09:00");
    expect(wrapper.get('[data-schedule-field="end"]').text()).toBe("18:00");
    expect(wrapper.find("[data-schedule-weekdays]").exists()).toBe(false);
    expect(wrapper.find("[data-schedule-monthdays]").exists()).toBe(false);
    const options = await chooseOption(wrapper, '[data-schedule-field="frequency"]', "每周");
    expect(options).toEqual([
      "每天",
      "每周",
      "每月",
      "法定工作日",
      "自然工作日（周一至周五）",
      "法定休息日",
      "自然休息日（周六日）",
    ]);

    await flushPromises();
    expect(wrapper.findAll("[data-schedule-weekday]").map((entry) => entry.attributes("data-schedule-weekday"))).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
    ]);
    expect(wrapper.find("[data-schedule-monthdays]").exists()).toBe(false);

    // 每月：1-31 个日期复选框，并注明短月按月末执行
    await chooseOption(wrapper, '[data-schedule-field="frequency"]', "每月");
    await flushPromises();
    expect(wrapper.findAll("[data-schedule-monthday]")).toHaveLength(31);
    expect(wrapper.text()).toContain("短月按当月最后一天执行");
    expect(wrapper.find("[data-schedule-weekdays]").exists()).toBe(false);
    // 只改表单不发请求，必须点保存
    expect(api.setSchedule).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it("保存查询时段发出完整对象（周期 + 星期 + 起止 + 间隔）", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    await chooseOption(wrapper, '[data-schedule-field="frequency"]', "每周");
    await flushPromises();
    // 默认周一到周五已选：取消周三，再勾上周六
    await wrapper.find('[data-schedule-weekday="3"]').trigger("click");
    await wrapper.find('[data-schedule-weekday="6"]').trigger("click");
    wrapper.get('[data-schedule-field="start"]').getComponent(TimePicker).vm.$emit("update:modelValue", "09:00");
    wrapper.get('[data-schedule-field="end"]').getComponent(TimePicker).vm.$emit("update:modelValue", "18:00");
    await chooseOption(wrapper, '[data-schedule-field="interval"]', "30 min");
    await flushPromises();

    await wrapper.find('[data-action="save-schedule"]').trigger("click");
    await flushPromises();

    expect(api.setSchedule).toHaveBeenCalledWith(
      {
        frequency: "weekly",
        weekdays: [1, 2, 4, 5, 6],
        startTime: "09:00",
        endTime: "18:00",
      },
      30,
    );

    wrapper.unmount();
  });

  it("每月周期保存带 monthDays；其它周期不携带星期 / 日期", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    await chooseOption(wrapper, '[data-schedule-field="frequency"]', "每月");
    await flushPromises();
    await wrapper.find('[data-schedule-monthday="1"]').trigger("click");
    await wrapper.find('[data-schedule-monthday="15"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-action="save-schedule"]').trigger("click");
    await flushPromises();

    expect(api.setSchedule).toHaveBeenLastCalledWith(
      { frequency: "monthly", monthDays: [15], startTime: "00:00", endTime: "23:59" },
      60,
    );

    // 切回每天：保存对象里不再有 weekdays / monthDays
    await chooseOption(wrapper, '[data-schedule-field="frequency"]', "每天");
    await flushPromises();
    await wrapper.find('[data-action="save-schedule"]').trigger("click");
    await flushPromises();
    expect(api.setSchedule).toHaveBeenLastCalledWith(
      { frequency: "daily", startTime: "00:00", endTime: "23:59" },
      60,
    );

    wrapper.unmount();
  });

  it("结束时间不晚于开始时本地拦截，不发请求并说明原因", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    wrapper.get('[data-schedule-field="start"]').getComponent(TimePicker).vm.$emit("update:modelValue", "18:00");
    wrapper.get('[data-schedule-field="end"]').getComponent(TimePicker).vm.$emit("update:modelValue", "09:00");
    await flushPromises();

    expect(wrapper.find("[data-schedule-error]").text()).toContain("结束时间必须晚于开始时间");
    expect(wrapper.find('[data-action="save-schedule"]').attributes("disabled")).toBeDefined();
    await wrapper.find('[data-action="save-schedule"]').trigger("click");
    await flushPromises();
    expect(api.setSchedule).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it("每周一天都没选时本地拦截，不发请求", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    await chooseOption(wrapper, '[data-schedule-field="frequency"]', "每周");
    await flushPromises();
    for (const day of [1, 2, 3, 4, 5]) {
      await wrapper.find(`[data-schedule-weekday="${day}"]`).trigger("click");
    }
    await flushPromises();

    expect(wrapper.find("[data-schedule-error]").text()).toContain("每周查询至少要选一天");
    expect(wrapper.find('[data-action="save-schedule"]').attributes("disabled")).toBeDefined();
    expect(api.setSchedule).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it.each([
    ["invalid_time", "结束时间必须晚于开始时间"],
    ["invalid_weekdays", "每周查询至少要选一天"],
    ["invalid_month_days", "每月查询至少要选一天"],
    ["invalid_frequency", "查询周期不合法"],
    ["invalid_input", "查询时段格式不对"],
    ["interval_too_small", "查询间隔不能小于 15 分钟"],
  ] as const)("保存被拒 %s 时显示对应文案，不用通用兜底", async (error, expected) => {
    installApi(true, {
      setSchedule: vi.fn(async () => ({ ok: false as const, error, settings: settingsOf() })),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    await wrapper.find('[data-action="save-schedule"]').trigger("click");
    await flushPromises();

    const shown = wrapper.find("[data-schedule-error]");
    expect(shown.text()).toContain(expected);
    // 不把错误码原样显示给用户
    expect(shown.text()).not.toContain(error);

    wrapper.unmount();
  });

  it("状态提示：不在时段内显示下次开始时间，并说明补收与进度", async () => {
    // 同一天 18:05：跨天时会带日期，这里固定为当天以断言 HH:mm
    const nextAt = new Date();
    nextAt.setHours(18, 5, 0, 0);
    const covered = new Date();
    covered.setHours(12, 30, 0, 0);
    installApi(true, {
      status: vi.fn(async () =>
        statusOf(true, {
          schedule: scheduleStatusOf({
            inWindow: false,
            nextWindowAt: nextAt.getTime(),
            catchingUp: true,
          }),
          coveredUntil: covered.getTime(),
        }),
      ),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    const window = wrapper.find("[data-schedule-window]");
    expect(window.attributes("data-schedule-window")).toBe("outside");
    expect(window.text()).toContain("当前不在查询时段，下次 18:05");
    // 正在补收 + 已处理到的时间都要显示
    expect(wrapper.find("[data-schedule-catchup]").text()).toBe("正在补收历史区间");
    expect(wrapper.find("[data-covered-until]").text()).toContain("已处理到");
    expect(wrapper.find("[data-covered-until]").text()).toContain("12:30");

    wrapper.unmount();
  });

  it("状态提示：note 非空时显示受限说明；在时段内且无积压时不显示这两条", async () => {
    const note = "2027 年法定日期数据未覆盖，自动收集已暂停";
    installApi(true, {
      status: vi.fn(async () =>
        statusOf(true, { schedule: scheduleStatusOf({ note, catchingUp: false }) }),
      ),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    const hint = wrapper.find("[data-schedule-note]");
    expect(hint.text()).toBe(note);
    expect(hint.classes().join(" ")).not.toContain("--color-del");
    // 在时段内：显示「当前在查询时段内」，且没有补收提示
    expect(wrapper.find("[data-schedule-window]").attributes("data-schedule-window")).toBe("inside");
    expect(wrapper.find("[data-schedule-catchup]").exists()).toBe(false);
    wrapper.unmount();

    // 旧后端只给 dayPolicyNote 时也要显示，不能丢受限原因
    installApi(true, { status: vi.fn(async () => statusOf(true, { dayPolicyNote: note })) });
    const legacy = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(legacy, "settings");
    expect(legacy.find("[data-schedule-note]").text()).toBe(note);
    legacy.unmount();

    installApi(true);
    const plain = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(plain, "settings");
    expect(plain.find("[data-schedule-note]").exists()).toBe(false);
    expect(plain.find("[data-schedule-catchup]").exists()).toBe(false);
    plain.unmount();
  });

  it("整理用模型默认跟随全局默认；选指定模型保存发出 extractModel，切回默认发出 null", async () => {
    const api = installApi(true);
    seedModels();
    const wrapper = mount(WorkIntegrationPage);
    await flush();
    await openTab(wrapper, "settings");

    // 默认：跟随全局默认，未改动时保存禁用
    expect(wrapper.get('[data-extract-model-mode="global"]').attributes("aria-selected")).toBe("true");
    expect(wrapper.find("[data-extract-model-select]").exists()).toBe(false);
    expect(wrapper.find('[data-action="save-extract-model"]').attributes("disabled")).toBeDefined();

    // 切到「指定模型」：下拉只列已启用模型
    await wrapper.find('[data-extract-model-mode="custom"]').trigger("mousedown");
    await flush();
    const options = await chooseOption(wrapper, "[data-extract-model-select]", "tars / claude-fable-5-2");
    expect(options).toEqual([
      "选择一个模型",
      "tars / claude-fable-5-2",
      "tars / gpt-6.1-sol",
    ]);

    expect(wrapper.get("[data-extract-model-select]").text()).toBe("tars / claude-fable-5-2");
    await flush();
    await wrapper.find('[data-action="save-extract-model"]').trigger("click");
    await flush();
    expect(api.setSettings).toHaveBeenLastCalledWith({
      extractModel: { providerId: "tars", modelId: "C3KFV3DW/claude-fable-5-2" },
    });

    // 切回默认：保存发 null（清除覆盖，回到全局默认）
    await wrapper.find('[data-extract-model-mode="global"]').trigger("mousedown");
    await flush();
    await wrapper.find('[data-action="save-extract-model"]').trigger("click");
    await flush();
    expect(api.setSettings).toHaveBeenLastCalledWith({ extractModel: null });

    wrapper.unmount();
  });

  it("已保存指定模型时按保存值显示为「指定模型」并选中该模型", async () => {
    installApi(true, {
      status: vi.fn(async () =>
        statusOf(true, {
          settings: settingsOf({ extractModel: { providerId: "tars", modelId: "gpt-6.1-sol" } }),
        }),
      ),
    });
    seedModels();
    const wrapper = mount(WorkIntegrationPage);
    await flush();
    await openTab(wrapper, "settings");

    expect(wrapper.get('[data-extract-model-mode="custom"]').attributes("aria-selected")).toBe("true");
    expect(wrapper.get("[data-extract-model-select]").text()).toBe("tars / gpt-6.1-sol");
    // 没改动 → 保存禁用
    expect(wrapper.find('[data-action="save-extract-model"]').attributes("disabled")).toBeDefined();

    wrapper.unmount();
  });

  it("点「测试」带当前选择调 checkExtractModel，成功显示「可用（供应商 · 模型）」", async () => {
    const api = installApi(true);
    seedModels();
    const wrapper = mount(WorkIntegrationPage);
    await flush();
    await openTab(wrapper, "settings");

    await wrapper.find('[data-extract-model-mode="custom"]').trigger("mousedown");
    await flush();
    await chooseOption(wrapper, "[data-extract-model-select]", "tars / gpt-6.1-sol");
    await flush();
    await wrapper.find('[data-action="test-extract-model"]').trigger("click");
    await flush();

    expect(api.checkExtractModel).toHaveBeenLastCalledWith({ providerId: "tars", modelId: "gpt-6.1-sol" });
    const result = wrapper.find("[data-extract-model-test]");
    expect(result.attributes("data-extract-model-test")).toBe("ok");
    expect(result.text()).toBe("可用（tars · gpt-6.1-sol）");
    // 不展示提示词或响应正文
    expect(wrapper.text()).not.toContain("ping");
    // 测试用通道不是设置写入
    expect(api.setSettings).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it.each([
    ["timeout", "超时"],
    ["http_502", "网关返回 502（可换模型或稍后重试）"],
    ["http_401", "凭据或权限问题"],
    ["http_403", "凭据或权限问题"],
    ["invalid_input", "模型信息不完整"],
    ["unknown", "未知错误"],
    ["weird_code", "未知错误"],
  ] as const)("测试失败 %s 显示「%s」", async (error, text) => {
    const api = installApi(true, {
      checkExtractModel: vi.fn(async () => ({ ok: false as const, error, provider: "tars", model: "gpt-6.1-sol" })),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flush();
    await openTab(wrapper, "settings");

    await wrapper.find('[data-action="test-extract-model"]').trigger("click");
    await flush();

    // 跟随全局默认时不传候选值（由 main 侧测已保存值 / 全局默认）
    expect(api.checkExtractModel.mock.calls.at(-1)?.[0]).toBeUndefined();
    const result = wrapper.find("[data-extract-model-test]");
    expect(result.text()).toBe(text);
    expect(result.text()).not.toContain(error);

    wrapper.unmount();
  });

  it("测试进行中按钮禁用，重复点击只发一次请求", async () => {
    let finish: (value: WorkExtractModelCheckResult) => void = () => {};
    const api = installApi(true, {
      checkExtractModel: vi.fn(
        () =>
          new Promise<WorkExtractModelCheckResult>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flush();
    await openTab(wrapper, "settings");

    const button = wrapper.find('[data-action="test-extract-model"]');
    await button.trigger("click");
    await flush();
    expect(api.checkExtractModel).toHaveBeenCalledTimes(1);
    expect(button.text()).toBe("测试中…");
    expect(button.attributes("disabled")).toBeDefined();

    // 禁用期间再点（含绕过 DOM 状态直接触发）都不应再发请求
    await button.trigger("click");
    await flush();
    expect(api.checkExtractModel).toHaveBeenCalledTimes(1);

    finish({ ok: true, provider: "tars", model: "gpt-6.1-sol" });
    await flush();
    expect(wrapper.find("[data-extract-model-test]").text()).toBe("可用（tars · gpt-6.1-sol）");
    expect(wrapper.find('[data-action="test-extract-model"]').text()).toBe("测试这个模型");

    wrapper.unmount();
  });
});

describe("WorkIntegrationPage 设置页只保留有效控件", () => {
  it("不再渲染已无效的控件：忽略项 / 文档扫描间隔 / 文档扫描状态 / 回溯窗口", async () => {
    installApi(true, {
      status: vi.fn(async () =>
        statusOf(true, {
          settings: settingsOf({
            docSources: [
              { id: "l1", url: "https://a.feishu.cn/docx/1", label: "需求", intervalMinutes: 30, enabled: true, lastScannedAt: 100 },
            ],
          }),
        }),
      ),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flush();
    await openTab(wrapper, "settings");

    // 忽略项只作用于聊天消息，聊天来源已停用 → 控件下掉
    expect(wrapper.find('[data-settings="ignore"]').exists()).toBe(false);
    expect(wrapper.find("[data-ignore-count]").exists()).toBe(false);
    expect(wrapper.find('[data-action="add-ignore"]').exists()).toBe(false);
    // 文档不再按间隔扫描 → 不显示间隔与扫描状态
    expect(wrapper.find('[data-link-field="interval"]').exists()).toBe(false);
    expect(wrapper.find("[data-link-status]").exists()).toBe(false);
    // 回溯窗口没有入口
    expect(wrapper.text()).not.toContain("单次回溯");
    // 保留的区块还在：项目、文档材料、时段、整理模型
    expect(wrapper.find('[data-settings="project"]').exists()).toBe(true);
    expect(wrapper.find('[data-settings="links"]').exists()).toBe(true);
    expect(wrapper.find('[data-settings="schedule"]').exists()).toBe(true);
    expect(wrapper.find('[data-settings="extract-model"]').exists()).toBe(true);

    wrapper.unmount();
  });

  it("文档材料仍可删除：只移除命中的那一条", async () => {
    const api = installApi(true, {
      status: vi.fn(async () =>
        statusOf(true, {
          settings: settingsOf({
            docSources: [
              { id: "l1", url: "https://a.feishu.cn/docx/1", label: "需求", intervalMinutes: 30, enabled: true, lastScannedAt: null },
              { id: "l2", url: "https://a.feishu.cn/docx/2", label: "设计", intervalMinutes: 30, enabled: true, lastScannedAt: null },
            ],
          }),
        }),
      ),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flush();
    await openTab(wrapper, "settings");

    expect(wrapper.findAll("[data-link-id]")).toHaveLength(2);
    await wrapper.find('[data-link-id="l1"] [data-action="remove-link"]').trigger("click");
    await flush();

    const kept = api.setDocSources.mock.calls.at(-1)?.[0] as Array<{ id: string }>;
    expect(kept.map((entry) => entry.id)).toEqual(["l2"]);
    expect(wrapper.findAll("[data-link-id]")).toHaveLength(1);

    wrapper.unmount();
  });
});
