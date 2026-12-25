import { defineStore } from "pinia";
import { computed, ref } from "vue";

import type {
  ProjectWorkItemKind,
  WorkAdvanceSessionStrategy,
  WorkCollectEvent,
  WorkCollectRun,
  WorkExtractModelCheckResult,
  WorkExtractModelSelection,
  WorkIntegrationMemoryEntry,
  WorkIntegrationMemoryInput,
  WorkIntegrationSettings,
  WorkIntegrationStatus,
  WorkItem,
  WorkItemDateField,
  WorkItemDateRange,
  WorkItemKind,
  WorkItemPageQuery,
  WorkItemStatus,
  WorkItemStatusGroup,
  WorkLinkSource,
  WorkMemorySaveResult,
  WorkProjectSummary,
  WorkRepositoryMemory,
  WorkRepositoryUpdateInput,
  WorkSchedule,
} from "@vela/shared";

/** 时间快捷范围：全部 / 今天 / 本周 / 本月 / 自定义 */
export type WorkRange = "all" | "today" | "week" | "month" | "custom";

/** 项目工单类型页签：全部 + 需求 / 缺陷 / 任务 */
export type WorkProjectKindTab = "all" | ProjectWorkItemKind;

/**
 * 任务区三个状态 Tab：未处理（默认，= 待确认 ∪ 待推进）→ 推进中 → 已完成。
 * 旧的全部分组（all / todo / pending_confirm）仍保留在后端与手机端，界面不再渲染。
 */
export const WORK_ITEM_TABS: WorkItemStatusGroup[] = ["unhandled", "advancing", "done"];

export const WORK_PROJECT_KIND_TABS: WorkProjectKindTab[] = ["all", "requirement", "defect", "task"];

export const WORK_DATE_FIELDS: WorkItemDateField[] = ["schedule", "upstreamUpdated", "collected"];

/** 本地自然日字符串 → 当日零点（非法返回 null） */
export function localDayStart(text: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date.getTime();
}

/** 日历意义的次日零点（不固定加 24 小时，避开夏令时偏差） */
export function nextLocalDayStart(dayStart: number): number {
  const date = new Date(dayStart);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

export const useWorkIntegrationStore = defineStore("work-integration", () => {
  const status = ref<WorkIntegrationStatus | null>(null);
  const items = ref<WorkItem[]>([]);
  const runs = ref<WorkCollectRun[]>([]);
  const memory = ref<WorkIntegrationMemoryEntry[]>([]);
  const loading = ref(false);
  const collecting = ref(false);
  const range = ref<WorkRange>("all");
  // 默认「未处理」：待确认与待推进都在这一屏，不必先切 Tab
  const itemFilter = ref<WorkItemStatusGroup>("unhandled");
  const lastEvent = ref<WorkCollectEvent | null>(null);
  const error = ref("");
  /** 项目工单类型页签（需求 / 缺陷 / 任务 / 全部） */
  const projectKind = ref<WorkProjectKindTab>("all");
  /** 时间筛选口径：默认按工期/计划日期 */
  const dateField = ref<WorkItemDateField>("schedule");
  const customFrom = ref("");
  const customTo = ref("");
  const dateRangeError = ref("");
  /** 完整列表分页游标与并发保护 */
  const nextCursor = ref<string | null>(null);
  const itemsLoading = ref(false);
  let itemsRequestSeq = 0;
  /** 自动仓库记忆 */
  const repositories = ref<WorkRepositoryMemory>({
    repositories: [],
    links: [],
    scan: { state: "complete", scannedAt: null, note: null },
  });

  const settings = computed<WorkIntegrationSettings | null>(() => status.value?.settings ?? null);
  /**
   * 唯一项目空间（simple_name / project_key）；null = 未配置。
   * 旧配置只留了链接时后端读取设置会尽力迁移成 projectKey，界面不再写 projectUrl。
   */
  const projectKey = computed<string | null>(() => settings.value?.projectKey ?? null);
  /** 空间展示名；只用于界面显示，读取时按 projectKey */
  const projectName = computed<string | null>(() => settings.value?.projectName ?? null);

  /* ---------------- 可读取的项目空间列表 ----------------
   * 列表是「最近访问」口径，可能缺项目，所以只作选择器数据源，不是唯一途径；
   * 失败时保留原因码与后端提示，绝不把它显示成「0 个空间」。缓存只在本 store 生命周期内。
   */
  const projects = ref<WorkProjectSummary[]>([]);
  const projectsLoaded = ref(false);
  const projectsLoading = ref(false);
  const projectsError = ref<{ error: string; hint: string | null } | null>(null);
  /**
   * 飞书文档地址（多条）。后端已把字段从 `sources` 改成 `docSources`；
   * 只回旧字段的后端也兼容读一次，写回一律走新通道。
   */
  const docSources = computed<WorkLinkSource[]>(() => {
    const current = settings.value;
    if (!current) {
      return [];
    }
    return current.docSources ?? (current as { sources?: WorkLinkSource[] }).sources ?? [];
  });
  /** 旧名别名（文档来源曾统称「来源链接」） */
  const sources = docSources;
  const counts = computed(() => status.value?.counts ?? { today: 0, week: 0, pendingConfirm: 0, todo: 0 });

  /** 当前飞书账号（open_id）；未登录时为 null，折叠状态落到独立的匿名槽位 */
  const accountScope = computed(() => status.value?.auth.userOpenId ?? null);
  const accountKey = computed(() => accountScope.value ?? "no_account");

  /** 当前时间筛选条件（未选范围时为 undefined，列表不做时间过滤） */
  const dateRange = computed<WorkItemDateRange | undefined>(() => {
    if (range.value === "all") return undefined;
    if (range.value === "custom") {
      const from = localDayStart(customFrom.value);
      const to = localDayStart(customTo.value);
      if (from === null || to === null || from > to) return undefined;
      return { field: dateField.value, from, toExclusive: nextLocalDayStart(to) };
    }
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (range.value === "week") {
      const weekday = (start.getDay() + 6) % 7;
      start.setDate(start.getDate() - weekday);
    } else if (range.value === "month") {
      start.setDate(1);
    }
    return { field: dateField.value, from: start.getTime() };
  });

  async function refresh(): Promise<void> {
    if (!window.vela?.workIntegration) {
      return;
    }
    loading.value = true;
    try {
      status.value = await window.vela.workIntegration.status();
      await Promise.all([loadItems(), loadRuns(), loadMemory(), loadRepositories()]);
    } finally {
      loading.value = false;
    }
  }

  async function loadItems(append = false): Promise<void> {
    const api = window.vela?.workIntegration;
    if (!api) {
      return;
    }
    const seq = ++itemsRequestSeq;
    itemsLoading.value = true;
    try {
      const rangeQuery = dateRange.value;
      if (api.listItemsPage) {
        const query: WorkItemPageQuery = {
          status: itemFilter.value,
          ...(projectKind.value !== "all" ? { projectKind: projectKind.value } : {}),
          ...(rangeQuery ? { dateRange: rangeQuery } : {}),
          ...(append && nextCursor.value ? { cursor: nextCursor.value } : {}),
        };
        const result = await api.listItemsPage(query);
        // 旧请求晚到不能覆盖新筛选结果
        if (seq !== itemsRequestSeq) return;
        if (!result.ok) {
          nextCursor.value = null;
          return;
        }
        items.value = append ? [...items.value, ...result.items] : result.items;
        nextCursor.value = result.nextCursor ?? null;
      } else {
        // 兼容未暴露分页接口的旧 preload/测试替身
        const list = await api.listItems({
          status: itemFilter.value,
          ...(projectKind.value !== "all" ? { projectKind: projectKind.value } : {}),
          ...(rangeQuery ? { dateRange: rangeQuery } : {}),
        });
        if (seq !== itemsRequestSeq) return;
        items.value = list;
        nextCursor.value = null;
      }
    } finally {
      if (seq === itemsRequestSeq) itemsLoading.value = false;
    }
  }

  async function loadMore(): Promise<void> {
    if (!nextCursor.value || itemsLoading.value) return;
    await loadItems(true);
  }

  async function loadRuns(): Promise<void> {
    if (!window.vela?.workIntegration) {
      return;
    }
    runs.value = await window.vela.workIntegration.listRuns(50);
  }

  async function loadMemory(): Promise<void> {
    if (!window.vela?.workIntegration) {
      return;
    }
    memory.value = await window.vela.workIntegration.listMemory();
  }

  async function loadRepositories(): Promise<void> {
    const api = window.vela?.workIntegration;
    if (!api?.listRepositories) return;
    repositories.value = await api.listRepositories();
  }

  async function refreshRepositories(): Promise<void> {
    const api = window.vela?.workIntegration;
    if (!api?.refreshRepositories) return;
    repositories.value = await api.refreshRepositories();
    await loadItems();
  }

  async function updateRepository(input: WorkRepositoryUpdateInput): Promise<boolean> {
    const api = window.vela?.workIntegration;
    const result = await api?.updateRepository?.(input);
    await Promise.all([loadRepositories(), loadItems()]);
    return result?.ok ?? false;
  }

  async function setRange(next: WorkRange): Promise<void> {
    if (next === "custom") {
      range.value = "custom";
      return;
    }
    range.value = next;
    dateRangeError.value = "";
    customFrom.value = "";
    customTo.value = "";
    await loadItems();
  }

  /** 自定义起止日期（本地自然日，含首尾）；非法范围不提交查询并给错误 */
  async function setCustomRange(fromDay: string, toDay: string): Promise<boolean> {
    customFrom.value = fromDay;
    customTo.value = toDay;
    range.value = "custom";
    const from = localDayStart(fromDay);
    const to = localDayStart(toDay);
    if (from === null || to === null || from > to) {
      dateRangeError.value = "invalid_range";
      return false;
    }
    dateRangeError.value = "";
    await loadItems();
    return true;
  }

  async function clearDateRange(): Promise<void> {
    range.value = "all";
    customFrom.value = "";
    customTo.value = "";
    dateRangeError.value = "";
    await loadItems();
  }

  async function setDateField(next: WorkItemDateField): Promise<void> {
    dateField.value = next;
    if (range.value !== "all") {
      await loadItems();
    }
  }

  async function setProjectKind(next: WorkProjectKindTab): Promise<void> {
    projectKind.value = next;
    await loadItems();
  }

  async function setItemFilter(next: WorkItemStatusGroup): Promise<void> {
    itemFilter.value = next;
    await loadItems();
  }

  async function setSettings(patch: Partial<WorkIntegrationSettings>): Promise<void> {
    if (!window.vela?.workIntegration) {
      return;
    }
    const next = await window.vela.workIntegration.setSettings(patch);
    if (status.value) {
      status.value = { ...status.value, settings: next };
    }
    await loadRepositories();
  }

  type DocSourcesError = "invalid_input" | "invalid_url" | "interval_too_small" | "limit";

  /**
   * 飞书文档地址（多条）严格保存：非法 URL / 间隔过小 / 超上限回 ok:false，
   * 由调用方保留输入并提示原因。只走新通道（旧通道名在 preload 里是同一实现）。
   */
  async function setDocSources(
    next: WorkLinkSource[],
  ): Promise<{ ok: boolean; error?: DocSourcesError }> {
    const api = window.vela?.workIntegration;
    if (!api) {
      return { ok: false };
    }
    const result = await api.setDocSources(next);
    if (status.value) {
      status.value = { ...status.value, settings: result.settings };
    }
    return { ok: result.ok, error: result.error };
  }

  /** 旧名别名（文档来源曾被叫作「来源链接」） */
  const setSources = setDocSources;

  type ScheduleError =
    | "invalid_input"
    | "invalid_frequency"
    | "invalid_time"
    | "invalid_weekdays"
    | "invalid_month_days"
    | "interval_too_small";

  /**
   * 自动查询时段（查询周期 + 起止时间）严格保存：非法值整体拒绝并回原因码，
   * settings 是「当前真实生效的配置」（失败时就是原配置），页面据 error 提示原因。
   */
  async function setSchedule(
    next: WorkSchedule,
    intervalMinutes?: number,
  ): Promise<{ ok: boolean; error?: ScheduleError }> {
    const api = window.vela?.workIntegration;
    if (!api) {
      return { ok: false };
    }
    const result = await api.setSchedule(next, intervalMinutes);
    if (status.value && result.settings) {
      status.value = { ...status.value, settings: result.settings };
    }
    return { ok: result.ok, error: result.error };
  }

  /**
   * 「整理用模型」连通性自检：只在用户点「测试」时调一次。
   * 不传 input 时测已保存的整理模型（未设置则测全局默认）；只回结论与目标标识，不含正文。
   */
  async function checkExtractModel(
    input?: WorkExtractModelSelection,
  ): Promise<WorkExtractModelCheckResult | null> {
    const api = window.vela?.workIntegration;
    if (!api) {
      return null;
    }
    return api.checkExtractModel(input);
  }

  /**
   * 读取可访问的项目空间列表（`meegle project search`，最近访问口径）。
   * - 默认命中本 store 的缓存，`force` 强制重查（「刷新」按钮）；
   * - 失败保留原因码与后端 hint，且不写 loaded，下次进入仍会重试。
   */
  async function loadProjects(force = false): Promise<void> {
    const api = window.vela?.workIntegration;
    if (!api || projectsLoading.value) {
      return;
    }
    if (projectsLoaded.value && !force) {
      return;
    }
    projectsLoading.value = true;
    try {
      const result = await api.listProjects();
      if (result.ok) {
        projects.value = result.projects;
        projectsError.value = null;
        projectsLoaded.value = true;
      } else {
        projectsError.value = { error: result.error ?? "meegle_cli_failed", hint: result.hint ?? null };
      }
    } catch (caught) {
      // 通道异常（preload 未暴露等）同样按失败处理，不显示成「没有空间」
      projectsError.value = { error: "meegle_cli_failed", hint: caught instanceof Error ? caught.message : null };
    } finally {
      projectsLoading.value = false;
    }
  }

  /** 项目空间（唯一）：projectKey 传 null 表示清除；成功后才回写 settings */
  async function setProject(
    nextKey: string | null,
    nextName: string | null = null,
  ): Promise<{ ok: boolean; error?: "invalid_input" | "invalid_url" | "invalid_project_key" }> {
    const api = window.vela?.workIntegration;
    if (!api) {
      return { ok: false };
    }
    const result = await api.setProject(nextKey, nextName);
    if (result.ok && status.value) {
      status.value = { ...status.value, settings: result.settings };
    }
    return { ok: result.ok, error: result.error };
  }

  async function runNow(): Promise<void> {
    if (!window.vela?.workIntegration || collecting.value) {
      return;
    }
    collecting.value = true;
    error.value = "";
    try {
      const result = await window.vela.workIntegration.runNow();
      if (!result.ok && result.error) {
        error.value = result.error;
      }
      await refresh();
    } finally {
      collecting.value = false;
    }
  }

  async function setItemStatus(itemId: string, next: WorkItemStatus): Promise<void> {
    await window.vela?.workIntegration.setItemStatus(itemId, next);
    await Promise.all([loadItems(), refreshStatusOnly()]);
  }

  async function assignWorkspace(itemId: string, workspacePath: string): Promise<void> {
    await window.vela?.workIntegration.assignWorkspace(itemId, workspacePath);
    await Promise.all([loadItems(), loadRepositories()]);
  }

  /**
   * 推进一条任务。成功时 materials 说明带入了哪些材料、缺了哪些（缺文档/无权限），
   * 页面据此给非阻断提示；失败原因码由页面翻译。
   */
  async function advance(
    itemId: string,
    sessionStrategy: WorkAdvanceSessionStrategy = "resume",
  ): Promise<WorkAdvanceOutcome> {
    const result =
      (await window.vela?.workIntegration.advance(itemId, sessionStrategy)) ?? { ok: false };
    await loadItems();
    return result;
  }

  /** 删除任务项（本地软删除，飞书原消息不动）；ok:false 表示不是本人任务或已失效 */
  async function deleteItem(itemId: string): Promise<boolean> {
    const result = await window.vela?.workIntegration.deleteItem(itemId);
    await Promise.all([loadItems(), refreshStatusOnly()]);
    return result?.ok ?? false;
  }

  /** 人工纠正分类：代码 / 日常 */
  async function setItemKind(itemId: string, kind: WorkItemKind): Promise<void> {
    await window.vela?.workIntegration.setItemKind(itemId, kind);
    await loadItems();
  }

  async function saveMemory(input: WorkIntegrationMemoryInput): Promise<WorkMemorySaveResult> {
    const api = window.vela?.workIntegration;
    if (!api) {
      return { ok: false, error: "invalid_input" };
    }
    const result = await api.saveMemory(input);
    await loadMemory();
    return result;
  }

  async function removeMemory(id: string): Promise<void> {
    await window.vela?.workIntegration.removeMemory(id);
    await loadMemory();
  }

  /** 推进结果：materials 用于「缺文档 / 无权限」非阻断提示 */
  type WorkAdvanceOutcome = {
    ok: boolean;
    sessionId?: string;
    reason?: string;
    error?: string;
    materials?: {
      docs: number;
      evidence: number;
      gaps: Array<{ label: string; url: string; reason: string }>;
    };
  };

  /**
   * 最近一次收集里飞书项目来源的结局：界面据此区分「未接通」「无权限」「读取失败」。
   * 返回 null 表示还没有扫描记录（或从未配置过项目地址）。
   */
  function projectOutcome(): {
    status: "ok" | "skipped" | "denied" | "failed";
    count: number;
    reason: string | null;
    hint: string | null;
  } | null {
    for (const run of runs.value) {
      const hit = run.sources.find((source) => source.id === "feishu_project");
      if (!hit) {
        continue;
      }
      return { status: hit.status, count: hit.count, reason: hit.reason, hint: hit.hint ?? null };
    }
    return null;
  }

  async function refreshStatusOnly(): Promise<void> {
    if (!window.vela?.workIntegration) {
      return;
    }
    status.value = await window.vela.workIntegration.status();
  }

  /** 订阅 main 侧广播；返回取消订阅函数 */
  function subscribe(): () => void {
    const api = window.vela?.workIntegration;
    if (!api) {
      return () => {};
    }
    const offChanged = api.onChanged((next) => {
      status.value = next;
    });
    const offItems = api.onItemsChanged(() => {
      void loadItems();
      void loadRuns();
    });
    const offRun = api.onRunEvent((event) => {
      lastEvent.value = event;
      collecting.value = event.phase !== "done" && event.phase !== "error";
    });
    return () => {
      offChanged();
      offItems();
      offRun();
    };
  }

  return {
    status,
    settings,
    sources,
    docSources,
    projectKey,
    projectName,
    projects,
    projectsLoaded,
    projectsLoading,
    projectsError,
    counts,
    items,
    runs,
    memory,
    loading,
    collecting,
    range,
    itemFilter,
    projectKind,
    dateField,
    customFrom,
    customTo,
    dateRange,
    dateRangeError,
    nextCursor,
    itemsLoading,
    repositories,
    accountScope,
    lastEvent,
    error,
    refresh,
    loadItems,
    loadMore,
    loadRuns,
    loadMemory,
    loadRepositories,
    refreshRepositories,
    updateRepository,
    setRange,
    setCustomRange,
    clearDateRange,
    setDateField,
    setProjectKind,
    setItemFilter,
    setSettings,
    setSources,
    setDocSources,
    setSchedule,
    checkExtractModel,
    loadProjects,
    setProject,
    projectOutcome,
    runNow,
    setItemStatus,
    assignWorkspace,
    advance,
    deleteItem,
    setItemKind,
    saveMemory,
    removeMemory,
    subscribe,
  };
});
