import { defineStore } from "pinia";
import { computed, ref } from "vue";

import type {
  WorkCollectEvent,
  WorkCollectRun,
  WorkIntegrationMemoryEntry,
  WorkIntegrationMemoryInput,
  WorkIntegrationSettings,
  WorkIntegrationStatus,
  WorkItem,
  WorkItemKind,
  WorkItemStatus,
  WorkItemStatusGroup,
  WorkLinkSource,
  WorkMemorySaveResult,
} from "@zen/shared";

export type WorkRange = "today" | "week" | "all";

/** 折叠分区：代码任务在上、日常任务在下，历史未分类单独一段（不混进日常） */
export type WorkItemSection = WorkItemKind | "unclassified";

export const WORK_ITEM_SECTION_ORDER: WorkItemSection[] = ["code", "daily", "unclassified"];

/**
 * 折叠状态只存本机：按「账号 + Tab + 分区」记展开过的组合，默认全部折叠。
 * key 里带飞书 open_id，换号后互不影响。
 */
const EXPANDED_SECTIONS_KEY = "zen.workIntegration.expandedSections";

type ExpandedSections = Record<string, Record<string, boolean>>;

function readExpandedSections(): ExpandedSections {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(EXPANDED_SECTIONS_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as ExpandedSections;
  } catch {
    // 存储损坏或不可用（隐私模式）：退回默认折叠，不阻塞页面
    return {};
  }
}

/** 单条来源链接最近一次扫描的结局（由最近一次收集记录里的 `link:<id>` 反查） */
export type WorkLinkOutcome =
  | { status: "ok"; count: number; reason: string | null }
  | { status: "empty"; count: 0; reason: string | null }
  | { status: "skipped" | "denied" | "failed"; count: 0; reason: string | null };

function rangeBounds(range: WorkRange): { from?: number; to?: number } {
  const now = new Date();
  if (range === "all") {
    return {};
  }
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (range === "week") {
    // 周一为一周起点；跨周未完成项靠「全部时间」也能看到
    const weekday = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - weekday);
  }
  return { from: start.getTime() };
}

export const useWorkIntegrationStore = defineStore("work-integration", () => {
  const status = ref<WorkIntegrationStatus | null>(null);
  const items = ref<WorkItem[]>([]);
  const runs = ref<WorkCollectRun[]>([]);
  const memory = ref<WorkIntegrationMemoryEntry[]>([]);
  const loading = ref(false);
  const collecting = ref(false);
  const range = ref<WorkRange>("all");
  const itemFilter = ref<WorkItemStatusGroup>("all");
  const lastEvent = ref<WorkCollectEvent | null>(null);
  const error = ref("");
  const expandedSections = ref<ExpandedSections>(readExpandedSections());

  const settings = computed<WorkIntegrationSettings | null>(() => status.value?.settings ?? null);
  /** 唯一项目地址；null = 未配置 */
  const projectUrl = computed<string | null>(() => settings.value?.projectUrl ?? null);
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

  /** 折叠分区默认折叠：只有显式展开过（且没被再收起）的组合才算展开 */
  function isSectionExpanded(tab: WorkItemStatusGroup, section: WorkItemSection): boolean {
    return expandedSections.value[accountKey.value]?.[`${tab}:${section}`] === true;
  }

  function setSectionExpanded(tab: WorkItemStatusGroup, section: WorkItemSection, open: boolean): void {
    const account = accountKey.value;
    const table = { ...(expandedSections.value[account] ?? {}) };
    if (open) {
      table[`${tab}:${section}`] = true;
    } else {
      delete table[`${tab}:${section}`];
    }
    expandedSections.value = { ...expandedSections.value, [account]: table };
    try {
      localStorage.setItem(EXPANDED_SECTIONS_KEY, JSON.stringify(expandedSections.value));
    } catch {
      // 存储不可用（隐私模式 / 配额满）：只保留内存态，不阻断交互
    }
  }

  async function refresh(): Promise<void> {
    if (!window.zen?.workIntegration) {
      return;
    }
    loading.value = true;
    try {
      status.value = await window.zen.workIntegration.status();
      await Promise.all([loadItems(), loadRuns(), loadMemory()]);
    } finally {
      loading.value = false;
    }
  }

  async function loadItems(): Promise<void> {
    if (!window.zen?.workIntegration) {
      return;
    }
    items.value = await window.zen.workIntegration.listItems({
      ...rangeBounds(range.value),
      status: itemFilter.value,
    });
  }

  async function loadRuns(): Promise<void> {
    if (!window.zen?.workIntegration) {
      return;
    }
    runs.value = await window.zen.workIntegration.listRuns(50);
  }

  async function loadMemory(): Promise<void> {
    if (!window.zen?.workIntegration) {
      return;
    }
    memory.value = await window.zen.workIntegration.listMemory();
  }

  async function setRange(next: WorkRange): Promise<void> {
    range.value = next;
    await loadItems();
  }

  async function setItemFilter(next: WorkItemStatusGroup): Promise<void> {
    itemFilter.value = next;
    await loadItems();
  }

  async function setSettings(patch: Partial<WorkIntegrationSettings>): Promise<void> {
    if (!window.zen?.workIntegration) {
      return;
    }
    const next = await window.zen.workIntegration.setSettings(patch);
    if (status.value) {
      status.value = { ...status.value, settings: next };
    }
  }

  type DocSourcesError = "invalid_input" | "invalid_url" | "interval_too_small" | "limit";

  /**
   * 飞书文档地址（多条）严格保存：非法 URL / 间隔过小 / 超上限回 ok:false，
   * 由调用方保留输入并提示原因。只走新通道（旧通道名在 preload 里是同一实现）。
   */
  async function setDocSources(
    next: WorkLinkSource[],
  ): Promise<{ ok: boolean; error?: DocSourcesError }> {
    const api = window.zen?.workIntegration;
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

  /** 飞书项目地址（唯一）：null 表示清除；成功后才回写 settings */
  async function setProjectUrl(
    next: string | null,
  ): Promise<{ ok: boolean; error?: "invalid_input" | "invalid_url" }> {
    const api = window.zen?.workIntegration;
    if (!api) {
      return { ok: false };
    }
    const result = await api.setProjectUrl(next);
    if (result.ok && status.value) {
      status.value = { ...status.value, settings: result.settings };
    }
    return { ok: result.ok, error: result.error };
  }

  async function runNow(): Promise<void> {
    if (!window.zen?.workIntegration || collecting.value) {
      return;
    }
    collecting.value = true;
    error.value = "";
    try {
      const result = await window.zen.workIntegration.runNow();
      if (!result.ok && result.error) {
        error.value = result.error;
      }
      await refresh();
    } finally {
      collecting.value = false;
    }
  }

  async function setItemStatus(itemId: string, next: WorkItemStatus): Promise<void> {
    await window.zen?.workIntegration.setItemStatus(itemId, next);
    await Promise.all([loadItems(), refreshStatusOnly()]);
  }

  async function assignWorkspace(itemId: string, workspacePath: string): Promise<void> {
    await window.zen?.workIntegration.assignWorkspace(itemId, workspacePath);
    await loadItems();
  }

  /**
   * 推进一条任务。成功时 materials 说明带入了哪些材料、缺了哪些（缺文档/无权限），
   * 页面据此给非阻断提示；失败原因码由页面翻译。
   */
  async function advance(itemId: string): Promise<WorkAdvanceOutcome> {
    const result = (await window.zen?.workIntegration.advance(itemId)) ?? { ok: false };
    await loadItems();
    return result;
  }

  /** 删除任务项（本地软删除，飞书原消息不动）；ok:false 表示不是本人任务或已失效 */
  async function deleteItem(itemId: string): Promise<boolean> {
    const result = await window.zen?.workIntegration.deleteItem(itemId);
    await Promise.all([loadItems(), refreshStatusOnly()]);
    return result?.ok ?? false;
  }

  /** 人工纠正分类：代码 / 日常 */
  async function setItemKind(itemId: string, kind: WorkItemKind): Promise<void> {
    await window.zen?.workIntegration.setItemKind(itemId, kind);
    await loadItems();
  }

  async function saveMemory(input: WorkIntegrationMemoryInput): Promise<WorkMemorySaveResult> {
    const api = window.zen?.workIntegration;
    if (!api) {
      return { ok: false, error: "invalid_input" };
    }
    const result = await api.saveMemory(input);
    await loadMemory();
    return result;
  }

  async function removeMemory(id: string): Promise<void> {
    await window.zen?.workIntegration.removeMemory(id);
    await loadMemory();
  }

  /** 最近一次收集里某条链接来源的结局；找不到表示还没扫过 */
  function linkOutcome(linkId: string): WorkLinkOutcome | null {
    for (const run of runs.value) {
      const hit = run.sources.find((source) => source.id === `link:${linkId}`);
      if (!hit) {
        continue;
      }
      if (hit.status === "ok") {
        return hit.count > 0
          ? { status: "ok", count: hit.count, reason: hit.reason }
          : { status: "empty", count: 0, reason: hit.reason };
      }
      return { status: hit.status, count: 0, reason: hit.reason };
    }
    return null;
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
    if (!window.zen?.workIntegration) {
      return;
    }
    status.value = await window.zen.workIntegration.status();
  }

  /** 订阅 main 侧广播；返回取消订阅函数 */
  function subscribe(): () => void {
    const api = window.zen?.workIntegration;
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
    projectUrl,
    counts,
    items,
    runs,
    memory,
    loading,
    collecting,
    range,
    itemFilter,
    accountScope,
    lastEvent,
    error,
    isSectionExpanded,
    setSectionExpanded,
    refresh,
    loadItems,
    loadRuns,
    loadMemory,
    setRange,
    setItemFilter,
    setSettings,
    setSources,
    setDocSources,
    setProjectUrl,
    projectOutcome,
    runNow,
    setItemStatus,
    assignWorkspace,
    advance,
    deleteItem,
    setItemKind,
    saveMemory,
    removeMemory,
    linkOutcome,
    subscribe,
  };
});
