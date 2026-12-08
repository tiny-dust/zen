import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";

import type { WorkIntegrationStatus, WorkItem, WorkSchedule } from "@zen/shared";

import { useWorkIntegrationStore } from "@/stores/work-integration";

type WorkApi = NonNullable<Window["zen"]>["workIntegration"];
type ApiMock = { [K in keyof WorkApi]: Mock };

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
      projectUrl: null,
      docSources: [],
    },
    lastRun: null,
    counts: { today: 0, week: 0, pendingConfirm: 0, todo: 0 },
    running: false,
    ...overrides,
    // Partial 展开会给可选字段带上 undefined，显式收成 null 便于断言「无提示」
    dayPolicyNote: overrides.dayPolicyNote ?? null,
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
    confirmReason: "owner_unknown",
    firstSeenAt: 1,
    lastSeenAt: 2,
    sources: [],
    ...overrides,
  };
}

function installApi(overrides: Partial<WorkApi> = {}) {
  const api = {
    status: vi.fn(async () => statusOf()),
    setSettings: vi.fn(async (patch: Partial<WorkIntegrationStatus["settings"]>) => ({
      ...statusOf().settings,
      ...patch,
    })),
    setSources: vi.fn(async (docSources: WorkIntegrationStatus["settings"]["docSources"]) => ({
      ok: true,
      settings: { ...statusOf().settings, docSources },
    })),
    setDocSources: vi.fn(async (docSources: WorkIntegrationStatus["settings"]["docSources"]) => ({
      ok: true,
      settings: { ...statusOf().settings, docSources },
    })),
    setSchedule: vi.fn(async (schedule: WorkSchedule, intervalMinutes?: number) => ({
      ok: true as const,
      settings: {
        ...statusOf().settings,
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
      settings: { ...statusOf().settings, projectKey, projectName: projectName ?? null },
    })),
    checkExtractModel: vi.fn(async () => ({ ok: true as const, provider: "tars", model: "gpt-6.1-sol" })),
    runNow: vi.fn(async () => ({ ok: true })),
    listRuns: vi.fn(async () => []),
    listItems: vi.fn(async () => []),
    setItemStatus: vi.fn(async () => null),
    setItemKind: vi.fn(async () => null),
    deleteItem: vi.fn(async () => ({ ok: true })),
    assignWorkspace: vi.fn(async () => null),
    advance: vi.fn(async () => ({ ok: true })),
    listMemory: vi.fn(async () => []),
    saveMemory: vi.fn(async () => ({ ok: true as const, entry: { id: "m1" } })),
    removeMemory: vi.fn(async () => ({ ok: true })),
    onChanged: vi.fn(() => () => {}),
    onItemsChanged: vi.fn(() => () => {}),
    onRunEvent: vi.fn(() => () => {}),
    ...overrides,
  };
  (window as unknown as { zen: unknown }).zen = { workIntegration: api };
  return api as unknown as ApiMock;
}

beforeEach(() => {
  setActivePinia(createPinia());
  // 折叠状态存本机 localStorage；每个用例从干净状态开始
  localStorage.clear();
});

const EXPANDED_SECTIONS_KEY = "zen.workIntegration.expandedSections";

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

  it("checkExtractModel 只透传候选模型，不写设置；通道缺失返回 null", async () => {
    const api = installApi();
    const store = useWorkIntegrationStore();

    const result = await store.checkExtractModel({ providerId: "tars", modelId: "gpt-6.1-sol" });
    expect(api.checkExtractModel).toHaveBeenCalledWith({ providerId: "tars", modelId: "gpt-6.1-sol" });
    expect(result).toEqual({ ok: true, provider: "tars", model: "gpt-6.1-sol" });

    // 不传候选值：由 main 侧决定测已保存值还是全局默认
    await store.checkExtractModel();
    expect(api.checkExtractModel).toHaveBeenLastCalledWith(undefined);
    expect(api.setSettings).not.toHaveBeenCalled();

    // preload 未暴露该通道时不抛错，返回 null 由页面跳过展示
    delete (window as unknown as { zen?: unknown }).zen;
    expect(await store.checkExtractModel({ providerId: "tars", modelId: "gpt-6.1-sol" })).toBeNull();
  });

  it("默认按「未处理 + 全部时间」拉列表，切换分组把状态分组透传给 main", async () => {
    const api = installApi();
    const store = useWorkIntegrationStore();
    await store.refresh();

    // 默认落「未处理」：界面只有未处理 / 推进中 / 已完成三个 Tab
    expect(store.itemFilter).toBe("unhandled");
    expect(api.listItems).toHaveBeenLastCalledWith({ status: "unhandled" });

    await store.setItemFilter("pending_confirm");
    expect(api.listItems).toHaveBeenLastCalledWith({ status: "pending_confirm" });

    await store.setRange("week");
    const [filter] = api.listItems.mock.calls.at(-1) as unknown as [{ from?: number; status?: string }];
    expect(filter.status).toBe("pending_confirm");
    expect(typeof filter.from).toBe("number");
    expect(store.itemFilter).toBe("pending_confirm");
  });

  it("删除与改分类都走对应 IPC，并重新拉列表", async () => {
    const api = installApi();
    const store = useWorkIntegrationStore();
    await store.refresh();
    const listCalls = api.listItems.mock.calls.length;

    await expect(store.deleteItem("item-1")).resolves.toBe(true);
    expect(api.deleteItem).toHaveBeenCalledWith("item-1");

    await store.setItemKind("item-1", "daily");
    expect(api.setItemKind).toHaveBeenCalledWith("item-1", "daily");
    expect(api.listItems.mock.calls.length).toBe(listCalls + 2);
  });

  it("删除失败（非本人任务）返回 false，不假装成功", async () => {
    installApi({ deleteItem: vi.fn(async () => ({ ok: false })) });
    const store = useWorkIntegrationStore();

    await expect(store.deleteItem("someone-else")).resolves.toBe(false);
  });

  it("记忆保存把结果原样返回，并在之后刷新记忆列表", async () => {
    const api = installApi({
      listMemory: vi.fn(async () => []),
      saveMemory: vi.fn(async () => ({ ok: false as const, error: "invalid_path" as const })),
    });
    const store = useWorkIntegrationStore();

    const result = await store.saveMemory({
      projectName: "ats-bi-server",
      aliases: ["bi"],
      workspacePath: "/tmp/not-exist",
      currentVersion: null,
      enabled: true,
    });

    expect(result).toEqual({ ok: false, error: "invalid_path" });
    expect(api.listMemory).toHaveBeenCalled();
  });

  it("来源链接按链接 id 反查最近一次收集结局：0 条算「暂无任务」而不是成功", async () => {
    installApi({
      listRuns: vi.fn(async () => [
        {
          id: "run-2",
          trigger: "manual" as const,
          startedAt: 2,
          finishedAt: 2,
          ok: true,
          windowStart: 1,
          windowEnd: 2,
          chatCount: 0,
          minutesCount: 0,
          messagesScanned: 0,
          itemsNew: 0,
          itemsMerged: 0,
          itemsSkipped: 0,
          error: null,
          sources: [
            { id: "link:l1" as const, status: "failed" as const, count: 0, reason: "source_unsupported" },
            { id: "link:l2" as const, status: "ok" as const, count: 0, reason: null },
            { id: "link:l3" as const, status: "ok" as const, count: 4, reason: null },
          ],
        },
      ]),
    });
    const store = useWorkIntegrationStore();
    await store.refresh();

    expect(store.linkOutcome("l1")).toEqual({ status: "failed", count: 0, reason: "source_unsupported" });
    expect(store.linkOutcome("l2")?.status).toBe("empty");
    expect(store.linkOutcome("l3")).toEqual({ status: "ok", count: 4, reason: null });
    expect(store.linkOutcome("never")).toBeNull();
  });

  it("保存文档地址失败时保留 error 供页面提示，不回写 settings", async () => {
    installApi({
      setDocSources: vi.fn(async () => ({
        ok: false as const,
        error: "invalid_url" as const,
        settings: statusOf().settings,
      })),
    });
    const store = useWorkIntegrationStore();
    await store.refresh();

    const result = await store.setDocSources([
      { id: "l1", url: "not-a-url", label: "", intervalMinutes: 60, enabled: true, lastScannedAt: null },
    ]);

    expect(result).toEqual({ ok: false, error: "invalid_url" });
    expect(store.docSources).toEqual([]);
  });

  it("文档地址保存成功走新通道，docSources 随之更新（旧名 sources 指向同一份）", async () => {
    const api = installApi();
    const store = useWorkIntegrationStore();
    await store.refresh();

    await store.setDocSources([
      {
        id: "l1",
        url: "https://a.feishu.cn/docx/1",
        label: "需求",
        intervalMinutes: 30,
        enabled: true,
        lastScannedAt: null,
      },
    ]);

    expect(api.setDocSources).toHaveBeenCalledTimes(1);
    expect(store.docSources.map((entry) => entry.id)).toEqual(["l1"]);
    expect(store.sources).toEqual(store.docSources);
  });

  it("后端只回旧字段 sources 时也能读出文档地址（迁移兼容只读一次）", async () => {
    installApi({
      status: vi.fn(async () => {
        const legacy = statusOf();
        const settings = { ...legacy.settings } as Record<string, unknown>;
        delete settings["docSources"];
        settings["sources"] = [
          {
            id: "old",
            url: "https://a.feishu.cn/docx/old",
            label: "旧文档",
            intervalMinutes: 60,
            enabled: true,
            lastScannedAt: null,
          },
        ];
        return { ...legacy, settings } as unknown as WorkIntegrationStatus;
      }),
    });
    const store = useWorkIntegrationStore();
    await store.refresh();

    expect(store.docSources.map((entry) => entry.id)).toEqual(["old"]);
  });

  it("项目空间只走 setProject：保存传 simple_name + 展示名、清除传 null，不动其它设置", async () => {
    const api = installApi();
    const store = useWorkIntegrationStore();
    await store.refresh();

    await store.setProject("ips_project", "安波福 BI");
    expect(api.setProject).toHaveBeenLastCalledWith("ips_project", "安波福 BI");
    expect(store.projectKey).toBe("ips_project");
    expect(store.projectName).toBe("安波福 BI");

    await store.setProject(null, null);
    expect(api.setProject).toHaveBeenLastCalledWith(null, null);
    expect(store.projectKey).toBeNull();
    expect(api.setSettings).not.toHaveBeenCalled();
  });

  it("项目列表命中缓存，force 才重查；失败保留原因码与 hint，不冒充「0 个空间」", async () => {
    const api = installApi();
    const store = useWorkIntegrationStore();

    await store.loadProjects();
    expect(api.listProjects).toHaveBeenCalledTimes(1);
    expect(store.projects.map((project) => project.simpleName)).toEqual(["ips_project", "tars_ai"]);
    expect(store.projectsError).toBeNull();

    // 再次进入设置页：命中本会话缓存，不再打 IPC
    await store.loadProjects();
    expect(api.listProjects).toHaveBeenCalledTimes(1);

    await store.loadProjects(true);
    expect(api.listProjects).toHaveBeenCalledTimes(2);
  });

  it("项目列表失败时保留失败码与 hint，且下次仍会重试", async () => {
    const api = installApi({
      listProjects: vi.fn(async () => ({
        ok: false as const,
        projects: [],
        error: "meegle_cli_missing",
        hint: "在终端执行 `npm i -g @lark-project/meegle`",
      })),
    });
    const store = useWorkIntegrationStore();

    await store.loadProjects();

    expect(store.projects).toEqual([]);
    expect(store.projectsError).toEqual({
      error: "meegle_cli_missing",
      hint: "在终端执行 `npm i -g @lark-project/meegle`",
    });
    expect(store.projectsLoaded).toBe(false);

    await store.loadProjects();
    expect(api.listProjects).toHaveBeenCalledTimes(2);
  });

  it("项目读取未接通时给出 project_unsupported 与可执行提示", async () => {
    installApi({
      listRuns: vi.fn(async () => [
        {
          id: "run-3",
          trigger: "manual" as const,
          startedAt: 3,
          finishedAt: 3,
          ok: false,
          windowStart: 1,
          windowEnd: 3,
          chatCount: 0,
          minutesCount: 0,
          messagesScanned: 0,
          itemsNew: 0,
          itemsMerged: 0,
          itemsSkipped: 0,
          error: "project_unsupported",
          sources: [
            {
              id: "feishu_project" as const,
              status: "failed" as const,
              count: 0,
              reason: "project_unsupported",
              hint: "需要安装 meegle-cli",
            },
          ],
        },
      ]),
    });
    const store = useWorkIntegrationStore();
    await store.refresh();

    expect(store.projectOutcome()).toEqual({
      status: "failed",
      count: 0,
      reason: "project_unsupported",
      hint: "需要安装 meegle-cli",
    });
  });

  it("没有收集记录时 projectOutcome 为 null，不伪造「成功 0 条」", async () => {
    installApi();
    const store = useWorkIntegrationStore();
    await store.refresh();

    expect(store.projectOutcome()).toBeNull();
  });

  it("items 里的分类与待确认原因原样保留", async () => {
    installApi({ listItems: vi.fn(async () => [itemOf({ kind: "daily", confirmReason: "kind_unclear" })]) });
    const store = useWorkIntegrationStore();
    await store.refresh();

    expect(store.items[0]?.kind).toBe("daily");
    expect(store.items[0]?.confirmReason).toBe("kind_unclear");
  });

  it("「待推进」把具体状态 todo 透传给 main（不是状态分组）", async () => {
    const api = installApi();
    const store = useWorkIntegrationStore();
    await store.refresh();

    await store.setItemFilter("todo");

    expect(api.listItems).toHaveBeenLastCalledWith({ status: "todo" });
    expect(store.itemFilter).toBe("todo");
  });

  it("折叠分区默认折叠，按「账号 + Tab + 分区」记在本机；换号不串", async () => {
    installApi();
    let store = useWorkIntegrationStore();
    await store.refresh();

    expect(store.accountScope).toBe("ou_me");
    expect(store.isSectionExpanded("todo", "code")).toBe(false);

    store.setSectionExpanded("todo", "code", true);
    expect(store.isSectionExpanded("todo", "code")).toBe(true);
    // Tab 之间互相独立
    expect(store.isSectionExpanded("advancing", "code")).toBe(false);
    // 不同分区互相独立
    expect(store.isSectionExpanded("todo", "daily")).toBe(false);
    expect(JSON.parse(localStorage.getItem(EXPANDED_SECTIONS_KEY) ?? "{}")).toEqual({
      ou_me: { "todo:code": true },
    });

    // 同一台机器换账号：新 pinia + 新 store，只有 localStorage 能带过来
    const otherAuth = { ...statusOf().auth, userOpenId: "ou_other", userName: "李四" };
    installApi({ status: vi.fn(async () => statusOf({ auth: otherAuth })) });
    setActivePinia(createPinia());
    store = useWorkIntegrationStore();
    await store.refresh();

    expect(store.accountScope).toBe("ou_other");
    expect(store.isSectionExpanded("todo", "code")).toBe(false);
    const stored = JSON.parse(localStorage.getItem(EXPANDED_SECTIONS_KEY) ?? "{}");
    expect(stored.ou_me).toEqual({ "todo:code": true });
    expect(stored.ou_other).toBeUndefined();
  });

  it("setSchedule 严格保存：成功回写 settings；失败保留原因码且配置不变", async () => {
    const api = installApi();
    const store = useWorkIntegrationStore();
    await store.refresh();

    const result = await store.setSchedule(
      { frequency: "weekly", weekdays: [1, 3, 5], startTime: "09:00", endTime: "18:00" },
      30,
    );

    expect(api.setSchedule).toHaveBeenCalledWith(
      { frequency: "weekly", weekdays: [1, 3, 5], startTime: "09:00", endTime: "18:00" },
      30,
    );
    expect(result.ok).toBe(true);
    expect(store.settings?.schedule).toEqual({
      frequency: "weekly",
      weekdays: [1, 3, 5],
      startTime: "09:00",
      endTime: "18:00",
    });
    expect(store.settings?.intervalMinutes).toBe(30);

    // 后端拒绝时回的就是「当前生效配置」（未改动），页面拿原因码提示，不能假装已生效
    installApi({
      setSchedule: vi.fn(async () => ({
        ok: false as const,
        error: "invalid_time" as const,
        settings: statusOf().settings,
      })),
    });
    setActivePinia(createPinia());
    const failing = useWorkIntegrationStore();
    await failing.refresh();
    const before = failing.settings;

    const failed = await failing.setSchedule({ frequency: "daily", startTime: "18:00", endTime: "09:00" });

    expect(failed).toEqual({ ok: false, error: "invalid_time" });
    expect(failing.settings).toEqual(before);
  });

  it("preload 没暴露 setSchedule 时不抛错，只回失败", async () => {
    installApi();
    const store = useWorkIntegrationStore();
    await store.refresh();
    delete (window as unknown as { zen?: unknown }).zen;

    await expect(store.setSchedule({ frequency: "daily", startTime: "09:00", endTime: "18:00" })).resolves.toEqual({
      ok: false,
    });
  });

  it("再收起分区会清掉对应记录；存储损坏时退回默认折叠", async () => {
    installApi();
    let store = useWorkIntegrationStore();
    await store.refresh();

    store.setSectionExpanded("todo", "daily", true);
    store.setSectionExpanded("todo", "daily", false);
    expect(store.isSectionExpanded("todo", "daily")).toBe(false);
    expect(JSON.parse(localStorage.getItem(EXPANDED_SECTIONS_KEY) ?? "{}")).toEqual({ ou_me: {} });

    // 存储被写坏（手工改过 / 旧版本残留）时不能抛错，按默认折叠处理
    localStorage.setItem(EXPANDED_SECTIONS_KEY, "{not-json");
    setActivePinia(createPinia());
    store = useWorkIntegrationStore();
    expect(store.isSectionExpanded("todo", "daily")).toBe(false);
  });
});
