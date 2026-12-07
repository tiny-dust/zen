import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";

import type {
  WorkCollectRun,
  WorkIntegrationSettings,
  WorkIntegrationStatus,
  WorkItem,
  WorkSourceStatus,
} from "@zen/shared";

import WorkIntegrationPage from "./WorkIntegrationPage.vue";

type WorkApi = NonNullable<Window["zen"]>["workIntegration"];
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
    projectUrl: null,
    docSources: [],
    ...overrides,
  };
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
    runNow: vi.fn(async () => ({ ok: true })),
    listRuns: vi.fn(async () => []),
    listItems: vi.fn(async () => []),
    setItemStatus: vi.fn(async () => null),
    setItemKind: vi.fn(async () => null),
    deleteItem: vi.fn(async () => ({ ok: true })),
    assignWorkspace: vi.fn(async () => null),
    advance: vi.fn(async () => ({ ok: true })),
    listMemory: vi.fn(async () => []),
    saveMemory: vi.fn(async () => ({ ok: true as const, entry: {} })),
    removeMemory: vi.fn(async () => ({ ok: true })),
    onChanged: vi.fn(() => () => {}),
    onItemsChanged: vi.fn(() => () => {}),
    onRunEvent: vi.fn(() => () => {}),
    ...overrides,
  };
  (window as unknown as { zen: unknown }).zen = { workIntegration: api };
  return api as unknown as ApiMock;
}

type Wrapper = Awaited<ReturnType<typeof mount>>;

function runButton(wrapper: Wrapper) {
  const button = wrapper.findAll("button").find((entry) => entry.text() === "立即收集");
  if (!button) {
    throw new Error("找不到「立即收集」按钮");
  }
  return button;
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
  delete (window as unknown as { zen?: unknown }).zen;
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

    expect(wrapper.text()).toContain("飞书应用缺少读取消息或妙记的权限");
    expect(wrapper.text()).not.toContain("lark_permission_denied");

    wrapper.unmount();
  });

  it("状态页签顺序固定，「待推进」按 todo 状态拉取", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    expect(api.listItems).toHaveBeenLastCalledWith({ status: "all" });
    const tabs = wrapper.findAll("[data-item-filter]");
    expect(tabs.map((entry) => entry.attributes("data-item-filter"))).toEqual([
      "all",
      "todo",
      "advancing",
      "pending_confirm",
      "done",
    ]);
    expect(tabs.map((entry) => entry.text())).toEqual(["全部", "待推进", "推进中", "待确认", "已完成"]);
    expect(wrapper.find('[data-item-filter="all"]').attributes("aria-pressed")).toBe("true");

    await wrapper.find('[data-item-filter="todo"]').trigger("click");
    await flushPromises();
    expect(api.listItems).toHaveBeenLastCalledWith({ status: "todo" });

    await wrapper.find('[data-item-filter="pending_confirm"]').trigger("click");
    await flushPromises();
    expect(api.listItems).toHaveBeenLastCalledWith({ status: "pending_confirm" });

    wrapper.unmount();
  });

  it("全部 Tab 只按接口返回顺序渲染，不按状态或分类重排", async () => {
    installApi(true, {
      listItems: vi.fn(async () => [
        itemOf({ id: "b-done", status: "done", kind: "code" }),
        itemOf({ id: "a-advancing", status: "advancing", kind: "daily" }),
        itemOf({ id: "c-todo", status: "todo", kind: "code" }),
        itemOf({ id: "d-confirm", status: "pending_confirm", kind: null }),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    const ids = wrapper.findAll("[data-item-id]").map((entry) => entry.attributes("data-item-id"));
    expect(ids).toEqual(["b-done", "a-advancing", "c-todo", "d-confirm"]);
    // 全部 Tab 不拆折叠分区
    expect(wrapper.findAll("[data-section]")).toHaveLength(0);

    wrapper.unmount();
  });

  it("其它状态 Tab 按「代码 → 日常 → 待分类」折叠分区，默认折叠，点击才展开并写入 localStorage", async () => {
    installApi(true, { listItems: vi.fn(async () => sectionedItems()) });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await wrapper.find('[data-item-filter="todo"]').trigger("click");
    await flushPromises();

    const triggers = wrapper.findAll("[data-section-trigger]");
    expect(triggers.map((entry) => entry.attributes("data-section-trigger"))).toEqual([
      "code",
      "daily",
      "unclassified",
    ]);
    expect(
      triggers.map((entry) => ({
        title: entry.findAll("span")[0]?.text(),
        count: entry.find("[data-section-count]").text(),
      })),
    ).toEqual([
      { title: "代码任务", count: "1" },
      { title: "日常任务", count: "1" },
      { title: "待分类", count: "1" },
    ]);
    // 默认折叠：分区标题在，卡片不渲染
    expect(wrapper.findAll("[data-item-id]")).toHaveLength(0);
    expect(wrapper.find('[data-section="code"]').attributes("data-state")).toBe("closed");

    await wrapper.find('[data-section-trigger="code"]').trigger("click");
    await flushPromises();

    const codeIds = wrapper.findAll('[data-section="code"] [data-item-id]').map((entry) => entry.attributes("data-item-id"));
    expect(codeIds).toEqual(["code-1"]);
    // 日常与待分类各自独立成段，不混在一起
    expect(wrapper.find('[data-section="daily"] [data-item-id="daily-1"]').exists()).toBe(false);
    expect(wrapper.find('[data-section="unclassified"] [data-item-id="unknown-1"]').exists()).toBe(false);
    expect(storedExpanded()).toEqual({ ou_me: { "todo:code": true } });

    wrapper.unmount();
  });

  it("重新挂载（重启）后恢复上次展开的分区，其它分区仍折叠", async () => {
    installApi(true, { listItems: vi.fn(async () => sectionedItems()) });
    const first = mount(WorkIntegrationPage);
    await flushPromises();
    await first.find('[data-item-filter="todo"]').trigger("click");
    await flushPromises();
    await first.find('[data-section-trigger="daily"]').trigger("click");
    await flushPromises();
    expect(first.find('[data-section="daily"] [data-item-id="daily-1"]').exists()).toBe(true);
    first.unmount();

    // 模拟重启：换一份 pinia，能带过来的只有 localStorage
    setActivePinia(createPinia());
    const second = mount(WorkIntegrationPage);
    await flushPromises();
    await second.find('[data-item-filter="todo"]').trigger("click");
    await flushPromises();

    expect(second.find('[data-section="daily"] [data-item-id="daily-1"]').exists()).toBe(true);
    expect(second.find('[data-section="code"] [data-item-id="code-1"]').exists()).toBe(false);
    second.unmount();
  });

  it("换账号不沿用别人的展开状态，也不改写别人的记录", async () => {
    installApi(true, { listItems: vi.fn(async () => sectionedItems()) });
    const first = mount(WorkIntegrationPage);
    await flushPromises();
    await first.find('[data-item-filter="todo"]').trigger("click");
    await flushPromises();
    await first.find('[data-section-trigger="code"]').trigger("click");
    await flushPromises();
    expect(storedExpanded()).toEqual({ ou_me: { "todo:code": true } });
    first.unmount();

    // 同一台机器换号
    const otherAuth = { ...statusOf(true).auth, userOpenId: "ou_other", userName: "李四" };
    installApi(true, {
      status: vi.fn(async () => statusOf(true, { auth: otherAuth })),
      listItems: vi.fn(async () => sectionedItems()),
    });
    setActivePinia(createPinia());
    const second = mount(WorkIntegrationPage);
    await flushPromises();
    await second.find('[data-item-filter="todo"]').trigger("click");
    await flushPromises();

    expect(second.find('[data-section="code"] [data-item-id="code-1"]').exists()).toBe(false);
    const stored = storedExpanded();
    expect(stored.ou_me).toEqual({ "todo:code": true });
    expect(stored.ou_other).toBeUndefined();
    second.unmount();
  });

  it("时间范围默认「全部时间」，切到「今天」后带 from 重新拉取", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    expect(wrapper.find('[data-range="all"]').attributes("aria-pressed")).toBe("true");
    expect(api.listItems.mock.calls[0]?.[0]).toEqual({ status: "all" });

    await wrapper.find('[data-range="today"]').trigger("click");
    await flushPromises();

    const filter = api.listItems.mock.calls.at(-1)?.[0] as { from?: number };
    expect(typeof filter.from).toBe("number");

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

    const card = wrapper.find('[data-item-id="unknown-owner"]');
    expect(card.exists()).toBe(true);
    await card.find('[data-action="done"]').trigger("click");
    await flushPromises();

    expect(api.setItemStatus).toHaveBeenCalledWith("unknown-owner", "done");

    wrapper.unmount();
  });

  it("代码任务展示目录/版本与推进入口，日常任务只给标记完成", async () => {
    installApi(true, {
      listItems: vi.fn(async () => [
        itemOf({
          id: "code-1",
          status: "todo",
          kind: "code",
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

    const code = wrapper.find('[data-item-id="code-1"]');
    expect(code.attributes("data-kind")).toBe("code");
    expect(code.find("[data-kind-badge]").text()).toContain("代码");
    expect(code.find("[data-item-workspace]").text()).toContain("/Users/me/ats-bi-server");
    expect(code.find("[data-item-version]").text()).toContain("feature/2.16.0");
    expect(code.find('[data-action="advance"]').exists()).toBe(true);
    expect(code.find('[data-action="done"]').exists()).toBe(true);

    const daily = wrapper.find('[data-item-id="daily-1"]');
    expect(daily.attributes("data-kind")).toBe("daily");
    expect(daily.find("[data-kind-badge]").text()).toContain("日常");
    expect(daily.find('[data-action="advance"]').exists()).toBe(false);
    expect(daily.find('[data-action="choose-dir"]').exists()).toBe(false);
    expect(daily.find("[data-item-workspace]").exists()).toBe(false);
    expect(daily.find('[data-action="done"]').exists()).toBe(true);

    // 未分类条目也有推进入口（本机手动推进，只先出澄清计划）
    const unknown = wrapper.find('[data-item-id="unknown-1"]');
    expect(unknown.attributes("data-kind")).toBe("unclassified");
    expect(unknown.find("[data-kind-badge]").text()).toContain("待分类");
    expect(unknown.find('[data-action="advance"]').exists()).toBe(true);
    expect(unknown.find("[data-advance-hint]").text()).toContain("将先生成澄清计划");
    // 代码任务不显示澄清提示
    expect(code.find("[data-advance-hint]").exists()).toBe(false);

    // 分类不只靠颜色：三种分类的徽标配色互不相同
    const toneOf = (id: string) => wrapper.find(`[data-item-id="${id}"] [data-kind-badge]`).classes().join(" ");
    expect(toneOf("code-1")).not.toBe(toneOf("daily-1"));
    expect(toneOf("daily-1")).not.toBe(toneOf("unknown-1"));
    expect(toneOf("code-1")).not.toBe(toneOf("unknown-1"));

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

    const card = wrapper.find('[data-item-id="unknown-1"]');
    await card.find('[data-action="advance"]').trigger("click");
    await flushPromises();

    expect(api.advance).toHaveBeenCalledWith("unknown-1");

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

    await wrapper.find('[data-item-id="code-1"] [data-action="advance"]').trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("任务状态没写回");
    expect(wrapper.text()).not.toContain("还没有授权工作目录");

    wrapper.unmount();
  });

  it("改分类下拉会把新分类写回 main", async () => {
    const api = installApi(true, {
      listItems: vi.fn(async () => [itemOf({ id: "i1", status: "todo", kind: null })]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

    await wrapper.find('[data-action="kind"]').setValue("daily");
    await flushPromises();

    expect(api.setItemKind).toHaveBeenCalledWith("i1", "daily");

    wrapper.unmount();
  });

  it("删除要先二次确认，确认后只删本地任务；取消不调用接口", async () => {
    const api = installApi(true, {
      listItems: vi.fn(async () => [itemOf({ id: "del-1", status: "done", kind: "daily" })]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();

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

    await wrapper.find('[data-action="delete"]').trigger("click");
    await flushPromises();
    document.querySelector<HTMLElement>('[data-action="delete-confirm"]')?.click();
    await flushPromises();

    expect(document.querySelector("[data-delete-error]")?.textContent).toContain("删除失败");
    expect(document.querySelector("[data-delete-dialog]")).not.toBeNull();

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

  it("多来源链接逐条显示最近扫描结果与原因，单条失败不影响其它条", async () => {
    installApi(true, {
      status: vi.fn(async () =>
        statusOf(true, {
          settings: settingsOf({
            docSources: [
              { id: "l1", url: "https://a.feishu.cn/docx/1", label: "迭代看板", intervalMinutes: 60, enabled: true, lastScannedAt: 100 },
              { id: "l2", url: "https://a.feishu.cn/sheets/2", label: "缺陷表", intervalMinutes: 30, enabled: true, lastScannedAt: 100 },
              { id: "l3", url: "https://a.feishu.cn/base/3", label: "未扫过", intervalMinutes: 30, enabled: false, lastScannedAt: null },
            ],
          }),
        }),
      ),
      listRuns: vi.fn(async () => [
        runOf([
          { id: "link:l1" as const, status: "failed" as const, count: 0, reason: "source_unsupported", label: "迭代看板" },
          { id: "link:l2" as const, status: "ok" as const, count: 0, reason: null, label: "缺陷表" },
        ]),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    expect(wrapper.findAll("[data-link-id]")).toHaveLength(3);
    const statusOf_ = (id: string) => wrapper.find(`[data-link-id="${id}"] [data-link-status]`);
    expect(statusOf_("l1").attributes("data-link-status")).toBe("unsupported");
    expect(statusOf_("l1").text()).toContain("类型暂不支持");
    expect(wrapper.find('[data-link-id="l1"]').text()).toContain("还没接入读取");
    // 另一条 0 条成功要显示「暂无任务」，不能被拖成同一种失败
    expect(statusOf_("l2").attributes("data-link-status")).toBe("empty");
    expect(statusOf_("l2").text()).toContain("暂无任务");
    expect(statusOf_("l3").attributes("data-link-status")).toBe("never");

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
    await wrapper.find("[data-link-id] [data-link-field='enabled']").setValue(false);
    await flushPromises();
    const toggled = api.setDocSources.mock.calls.at(-1)?.[0] as Array<{ enabled: boolean }>;
    expect(toggled[0]?.enabled).toBe(false);

    await wrapper.find("[data-link-id] [data-link-field='interval']").setValue("180");
    await flushPromises();
    const intervals = api.setDocSources.mock.calls.at(-1)?.[0] as Array<{ intervalMinutes: number }>;
    expect(intervals[0]?.intervalMinutes).toBe(180);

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
    const options = wrapper.findAll("[data-project-select] option").map((entry) => entry.text());
    expect(options).toEqual(["选择项目空间", "安波福 BI（ips_project）", "TARS（tars_ai）"]);

    await wrapper.find("[data-project-select]").setValue("ips_project");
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

    const card = wrapper.find('[data-item-id="proj-1"]');
    const badges = card.findAll("[data-project-kind]");
    expect(badges.map((entry) => entry.attributes("data-project-kind"))).toEqual(["requirement", "defect"]);
    expect(badges[0]?.text()).toContain("需求");
    expect(badges[0]?.find("[data-project-item-status]").text()).toContain("进行中");
    expect(badges[1]?.text()).toContain("缺陷");
    expect(badges[1]?.find("[data-project-item-status]").text()).toContain("待修复");
    // 与分类徽标同一套视觉：圆角描边 + 现有颜色令牌
    expect(badges[0]?.classes()).toContain("rounded-full");
    expect(badges[0]?.classes().join(" ")).toContain("border-[var(--color-line)]");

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

    await wrapper.find('[data-item-id="code-1"] [data-action="advance"]').trigger("click");
    await flushPromises();

    const notice = wrapper.find("[data-advance-gaps]");
    expect(notice.exists()).toBe(true);
    expect(notice.text()).toContain("需求文档");
    expect(notice.text()).toContain("不阻断");

    wrapper.unmount();
  });

  it("设置页说明只读取飞书文档内容用于找与「我」相关的任务", async () => {
    installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    expect(wrapper.text()).toContain("只读取这些飞书文档的内容");
    expect(wrapper.text()).toContain("不影响其它文档");
    // 设置页不再出现收集范围区块与加载群聊
    expect(wrapper.text()).not.toContain("收集范围");
    expect(wrapper.text()).not.toContain("加载群聊");

    wrapper.unmount();
  });

  it("收集记录逐条列出各来源的结局：成功 / 跳过 / 无权 / 读取失败", async () => {
    installApi(true, {
      listRuns: vi.fn(async () => [
        runOf([
          { id: "group_mention" as const, status: "ok" as const, count: 2, reason: null },
          { id: "dm" as const, status: "denied" as const, count: 0, reason: "lark_permission_denied" },
          { id: "meeting_minutes" as const, status: "failed" as const, count: 0, reason: "lark_timeout" },
          { id: "feishu_project" as const, status: "skipped" as const, count: 0, reason: "scope_unverified" },
        ]),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "runs");

    const text = wrapper.text();
    expect(text).toContain("群聊 @ 我");
    expect(text).toContain("已查询 2 条");
    expect(text).toContain("无权读取");
    expect(text).toContain("读取失败");
    expect(text).toContain("读取飞书超时");
    expect(text).toContain("已跳过");
    expect(text).not.toContain("跳过 0");
    expect(wrapper.findAll("[data-source]")).toHaveLength(4);

    wrapper.unmount();
  });

  it("缺 scope 的来源显示缺哪个权限，不露出原始 i18n 键", async () => {
    installApi(true, {
      listRuns: vi.fn(async () => [
        runOf([
          { id: "group_mention" as const, status: "skipped" as const, count: 0, reason: "scope_not_granted:search:message" },
          { id: "dm" as const, status: "skipped" as const, count: 0, reason: "scope_not_granted:search:message,im:message.p2p_msg:get_as_user" },
        ]),
      ]),
    });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "runs");

    const text = wrapper.text();
    expect(text).toContain("缺少 search:message");
    expect(text).toContain("缺少 search:message, im:message.p2p_msg:get_as_user");
    expect(text).not.toContain("workIntegration.");

    wrapper.unmount();
  });

  it("设置页可切换查询日期，选「法定工作日」会带 accessDayPolicy 调更新接口", async () => {
    const api = installApi(true);
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    const select = wrapper.find('[data-setting="access-day-policy"]');
    expect(select.exists()).toBe(true);
    expect((select.element as HTMLSelectElement).value).toBe("all");
    expect(select.findAll("option").map((option) => option.text())).toEqual([
      "每天",
      "法定工作日",
      "法定休息日",
    ]);
    expect(select.attributes("aria-label")).toBe("查询日期");

    await select.setValue("workday");
    await flushPromises();

    expect(api.setSettings).toHaveBeenCalledWith({ accessDayPolicy: "workday" });

    wrapper.unmount();
  });

  it("dayPolicyNote 有值时显示为受限提示，无值不渲染", async () => {
    const note = "2027 年法定日期数据未覆盖，自动收集已暂停";
    installApi(true, { status: vi.fn(async () => statusOf(true, { dayPolicyNote: note })) });
    const wrapper = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(wrapper, "settings");

    const hint = wrapper.find("[data-day-policy-note]");
    expect(hint.text()).toBe(note);
    expect(hint.classes().join(" ")).not.toContain("--color-del");
    wrapper.unmount();

    installApi(true);
    const plain = mount(WorkIntegrationPage);
    await flushPromises();
    await openTab(plain, "settings");
    expect(plain.find("[data-day-policy-note]").exists()).toBe(false);
    plain.unmount();
  });
});
