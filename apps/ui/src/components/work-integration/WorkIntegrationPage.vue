<script setup lang="ts">
import { ChevronDownIcon } from "@lucide/vue";
import { storeToRefs } from "pinia";
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import FeishuLogo from "@/components/brand/FeishuLogo.vue";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import WorkItemCard from "@/components/work-integration/WorkItemCard.vue";
import { openSessionById } from "@/lib/open-session";
import { useWorkIntegrationStore } from "@/stores/work-integration";

import {
  MAX_WORK_LINK_SOURCES,
  normalizeWorkLinkUrl,
  normalizeWorkProjectKey,
  WORK_ACCESS_DAY_POLICIES,
  WORK_ITEM_STATUS_GROUPS,
  WORK_LINK_SOURCE_MIN_INTERVAL_MINUTES,
} from "@zen/shared";
import type {
  WorkAccessDayPolicy,
  WorkIntegrationMemoryEntry,
  WorkItem,
  WorkItemStatusGroup,
  WorkLinkSource,
  WorkProjectSummary,
  WorkSourceStatus,
} from "@zen/shared";
import { WORK_ITEM_SECTION_ORDER } from "@/stores/work-integration";
import type { WorkItemSection, WorkRange } from "@/stores/work-integration";

const { t } = useI18n();
const store = useWorkIntegrationStore();
const { status, settings, docSources, memory, items, runs, collecting, range, itemFilter, error } =
  storeToRefs(store);

const tab = ref<"items" | "memory" | "runs" | "settings">("items");
const advanceError = ref("");
const advanceNotice = ref("");
const linkError = ref("");
const linkSaving = ref(false);
const memoryError = ref("");
const deleteTarget = ref<WorkItem | null>(null);
const deleteError = ref("");
const deleting = ref(false);
let unsubscribe: (() => void) | null = null;

const auth = computed(() => status.value?.auth ?? null);
const identityText = computed(() => {
  if (!status.value) {
    return t("workIntegration.identity.checking");
  }
  if (!auth.value?.cliInstalled) {
    return t("workIntegration.identity.notInstalled");
  }
  if (!auth.value?.available) {
    return t("workIntegration.identity.notLoggedIn");
  }
  return auth.value.userName
    ? t("workIntegration.identity.loggedIn", { name: auth.value.userName })
    : t("workIntegration.identity.loggedInNoName");
});

const canCollect = computed(() => !!auth.value?.available && !collecting.value);
const canAddLink = computed(() => docSources.value.length < MAX_WORK_LINK_SOURCES);

const RANGES: WorkRange[] = ["today", "week", "all"];
const INTERVALS = [WORK_LINK_SOURCE_MIN_INTERVAL_MINUTES, 30, 60, 180, 360];

/* ---------------- 任务分区 ---------------- */

/**
 * 「全部」由后端按「未操作 → 待推进 → 推进中 → 已完成」排好，前端只按返回顺序渲染；
 * 其余状态 Tab 才按分类拆成折叠分区（代码在上、日常在下、待分类单独一段）。
 */
const grouped = computed(() => itemFilter.value !== "all");

const sections = computed(() =>
  WORK_ITEM_SECTION_ORDER.map((key) => ({
    key,
    items: items.value.filter((item) => (item.kind ?? "unclassified") === key),
  })).filter((section) => section.items.length > 0),
);

function isExpanded(section: WorkItemSection): boolean {
  return store.isSectionExpanded(itemFilter.value, section);
}

function onToggleSection(section: WorkItemSection, open: boolean) {
  store.setSectionExpanded(itemFilter.value, section, open);
}

function onFilter(next: WorkItemStatusGroup) {
  void store.setItemFilter(next);
}

/* ---------------- 收集记录：来源结局 ---------------- */

/** 来源结局色：无权用错误色；读取失败用警示色，避免让人误以为要去查权限 */
function sourceTone(status: WorkSourceStatus["status"]): string {
  if (status === "ok") {
    return "text-[var(--color-ok)]";
  }
  if (status === "denied") {
    return "text-[var(--color-del)]";
  }
  if (status === "failed") {
    return "text-[var(--color-accent-2)]";
  }
  return "text-[var(--color-mut)]";
}

/** 只有这两个码属于「跳过原因」，其余都按错误码找；分开查避免 i18n 缺键告警 */
const SKIP_REASONS = new Set(["scope_not_granted", "scope_unverified"]);

/**
 * 来源原因翻成可读文案；未知码原样透出，不隐藏信息也不显示未解析的键名。
 * scope 类原因形如 `scope_not_granted:search:message`，冒号后是缺失的 scope 列表。
 */
function sourceReason(reason: string): string {
  const [code, ...rest] = reason.split(":");
  const missing = rest.join(":").split(",").filter(Boolean);
  if (code === "scope_not_granted" && missing.length) {
    return t("workIntegration.runs.reasons.scope_not_granted_missing", {
      scopes: missing.join(", "),
    });
  }
  const group = SKIP_REASONS.has(reason) ? "reasons" : "errors";
  const key = `workIntegration.runs.${group}.${reason}`;
  const text = t(key);
  return text === key ? reason : text;
}

/* ---------------- 项目上下文 ---------------- */

/** 代码任务的开发版本来自项目记忆匹配；版本只作上下文，不用于切分支 */
function versionOf(item: WorkItem): string | null {
  const hint = item.projectHint?.trim().toLowerCase();
  if (!hint) {
    return null;
  }
  const entry = memory.value.find(
    (candidate) =>
      candidate.enabled &&
      (candidate.projectName.trim().toLowerCase() === hint ||
        candidate.aliases.some((alias) => alias.trim().toLowerCase() === hint)),
  );
  return entry?.currentVersion ?? null;
}

async function onRunNow() {
  await store.runNow();
}

async function onAdvance(item: WorkItem) {
  advanceError.value = "";
  advanceNotice.value = "";
  if (item.sessionId) {
    await openSessionById(item.sessionId);
    return;
  }
  const result = await store.advance(item.id);
  if (!result.ok && result.reason) {
    advanceError.value = t(`workIntegration.blocked.${result.reason}`, t("workIntegration.blocked.not_authorized"));
  }
  // 材料缺口不阻断推进，但要说清缺了什么（缺文档 / 无权限），不能静默省略
  const gaps = result.materials?.gaps ?? [];
  if (gaps.length) {
    advanceNotice.value = t("workIntegration.advance.gapsNotice", {
      n: gaps.length,
      items: gaps.map((gap) => `${gap.label}：${gap.reason}`).join("；"),
    });
  }
}

function onAskDelete(item: WorkItem) {
  deleteError.value = "";
  deleteTarget.value = item;
}

async function onConfirmDelete() {
  const target = deleteTarget.value;
  if (!target || deleting.value) {
    return;
  }
  deleting.value = true;
  try {
    const ok = await store.deleteItem(target.id);
    if (!ok) {
      deleteError.value = t("workIntegration.delete.failed");
      return;
    }
    deleteTarget.value = null;
  } finally {
    deleting.value = false;
  }
}

function onDayPolicyChange(event: Event) {
  const value = (event.target as HTMLSelectElement).value as WorkAccessDayPolicy;
  void store.setSettings({ accessDayPolicy: value });
}

async function onPickWorkspace() {
  const picked = await window.zen?.agent.pickDirectory();
  if (picked) {
    await store.setSettings({ workspacePath: picked });
  }
}

async function onPickItemWorkspace(item: WorkItem) {
  const picked = await window.zen?.agent.pickDirectory();
  if (picked) {
    await store.assignWorkspace(item.id, picked);
  }
}

/* ---------------- 飞书项目空间（唯一） ---------------- */

/**
 * 项目来源的最近一次结局来自收集记录里的 `feishu_project`：
 * 未登录 / 无权限 / CLI 缺失 / 分页不完整 / 状态口径未验证要分开显示，不能一律说「未配置」。
 */
const projectOutcome = computed(() => store.projectOutcome());

/**
 * 状态口径：未配置 → 未扫描 → 后端真实失败码 → 可读/空。
 * 失败码按「用户要做什么」分组（装 CLI / 登录 / 开权限 / 重试），
 * 不再把「需安装 meegle-cli」当成所有失败的统一兜底。
 */
type ProjectState =
  | "unconfigured"
  | "unchecked"
  | "unsupported"
  | "cli_missing"
  | "not_logged_in"
  | "no_access"
  | "cli_failed"
  | "incomplete"
  | "state_unverified"
  | "type_unresolved"
  | "denied"
  | "failed"
  | "ok"
  | "empty";

/** 后端原因码 → 状态（项目列表失败与收集结局共用一张表） */
const REASON_STATES: Record<string, ProjectState> = {
  meegle_cli_missing: "cli_missing",
  meegle_not_logged_in: "not_logged_in",
  meegle_no_access: "no_access",
  meegle_cli_failed: "cli_failed",
  meegle_query_incomplete: "incomplete",
  state_filter_unverified: "state_unverified",
  meegle_type_unresolved: "type_unresolved",
  project_unsupported: "unsupported",
};

/** 原因可能带细节（`meegle_cli_failed:exit 1`），判定只认冒号前的码 */
function reasonState(reason: string | null): ProjectState | null {
  const code = (reason ?? "").split(":")[0]?.trim() ?? "";
  return code ? (REASON_STATES[code] ?? null) : null;
}

const projectState = computed<ProjectState>(() => {
  if (!settings.value?.projectKey) {
    return "unconfigured";
  }
  const outcome = projectOutcome.value;
  if (!outcome) {
    return "unchecked";
  }
  const byReason = reasonState(outcome.reason);
  if (byReason) {
    return byReason;
  }
  if (outcome.status === "denied") {
    return "denied";
  }
  if (outcome.status === "failed") {
    return "failed";
  }
  return outcome.count > 0 ? "ok" : "empty";
});

const projectStatusText = computed(() =>
  t(`workIntegration.project.status.${projectState.value}`, { n: projectOutcome.value?.count ?? 0 }),
);

const projectTone = computed(() => {
  switch (projectState.value) {
    case "ok":
      return "text-[var(--color-ok)]";
    case "denied":
    case "no_access":
    case "failed":
      return "text-[var(--color-del)]";
    case "unsupported":
    case "cli_missing":
    case "not_logged_in":
    case "cli_failed":
    case "incomplete":
    case "state_unverified":
    case "type_unresolved":
      return "text-[var(--color-accent-2)]";
    default:
      return "text-[var(--color-mut)]";
  }
});

/* ---------------- 项目选择器（列表 + 手填兜底） ---------------- */

/**
 * 列表是「最近访问」口径，可能缺项目，所以选择器之外保留手填 simple_name：
 * 校验规则与主进程一致（`^[A-Za-z0-9_-]{1,64}$`）。打开设置页时拉一次列表（store 内缓存），
 * 「刷新」强制重查；列表失败时说清原因与可执行提示，不显示成「没有项目」。
 */
const projectMode = ref<"select" | "manual">("select");
const projectSelected = ref("");
const projectManual = ref("");
const projectError = ref("");
const projectSaving = ref(false);

const projects = computed(() => store.projects);
const projectsLoading = computed(() => store.projectsLoading);
const projectsError = computed(() => store.projectsError);

/** 下拉取值：simple_name 优先（`--project-key` 最常用的取值），退回 project_key */
function projectValueOf(project: WorkProjectSummary): string {
  return normalizeWorkProjectKey(project.simpleName) ?? normalizeWorkProjectKey(project.key) ?? "";
}

/** 已配置但不在当前列表里（改名 / 最近访问未覆盖）：仍按原值显示，不静默丢配置 */
const currentProjectInList = computed(() =>
  projects.value.some((project) => projectValueOf(project) === settings.value?.projectKey),
);

function projectNameOf(key: string): string | null {
  return projects.value.find((project) => projectValueOf(project) === key)?.name ?? null;
}

const projectListErrorText = computed(() => {
  const failure = projectsError.value;
  if (!failure) {
    return "";
  }
  const state = reasonState(failure.error);
  return state
    ? t(`workIntegration.project.status.${state}`)
    : t("workIntegration.project.listFailed", { reason: failure.error });
});

/** 手填 simple_name：非法时禁用保存并直接说明格式要求 */
const manualProjectKey = computed(() => normalizeWorkProjectKey(projectManual.value));
const manualError = computed(() =>
  projectMode.value === "manual" && projectManual.value.trim() && !manualProjectKey.value
    ? t("workIntegration.project.errors.invalid_project_key")
    : "",
);

const canSaveProject = computed(() => {
  if (projectSaving.value) {
    return false;
  }
  const saved = settings.value?.projectKey ?? "";
  if (projectMode.value === "manual") {
    return !!manualProjectKey.value && manualProjectKey.value !== saved;
  }
  return !!projectSelected.value && projectSelected.value !== saved;
});

/** 输入框跟随已保存的空间：换号 / 外部改动后不会被旧草稿覆盖 */
watch(
  () => settings.value?.projectKey,
  (next) => {
    projectSelected.value = next ?? "";
    projectManual.value = next ?? "";
  },
  { immediate: true },
);

async function onSaveProject() {
  if (!canSaveProject.value) {
    return;
  }
  const key = projectMode.value === "manual" ? manualProjectKey.value : projectSelected.value;
  if (!key) {
    projectError.value = t("workIntegration.project.errors.invalid_project_key");
    return;
  }
  projectSaving.value = true;
  projectError.value = "";
  try {
    const result = await store.setProject(key, projectNameOf(key));
    if (!result.ok) {
      projectError.value = t(
        `workIntegration.project.errors.${result.error ?? "invalid_input"}`,
        t("workIntegration.project.errors.invalid_input"),
      );
      return;
    }
    projectSelected.value = settings.value?.projectKey ?? "";
    projectManual.value = settings.value?.projectKey ?? "";
    projectMode.value = "select";
  } finally {
    projectSaving.value = false;
  }
}

async function onClearProject() {
  if (projectSaving.value) {
    return;
  }
  projectSaving.value = true;
  projectError.value = "";
  try {
    const result = await store.setProject(null, null);
    if (!result.ok) {
      projectError.value = t(
        `workIntegration.project.errors.${result.error ?? "invalid_input"}`,
        t("workIntegration.project.errors.invalid_input"),
      );
      return;
    }
    projectSelected.value = "";
    projectManual.value = "";
  } finally {
    projectSaving.value = false;
  }
}

function onRefreshProjects() {
  void store.loadProjects(true);
}

function onToggleProjectMode() {
  projectError.value = "";
  projectMode.value = projectMode.value === "manual" ? "select" : "manual";
}

// 打开设置页就拉一次列表（store 内缓存，本次会话复用；「刷新」强制重查）
watch(
  tab,
  (next) => {
    if (next === "settings") {
      void store.loadProjects();
    }
  },
  { immediate: true },
);

/* ---------------- 项目记忆 ---------------- */

interface MemoryDraft {
  id: string | null;
  projectName: string;
  aliases: string;
  workspacePath: string;
  currentVersion: string;
  enabled: boolean;
}

function emptyMemoryDraft(): MemoryDraft {
  return { id: null, projectName: "", aliases: "", workspacePath: "", currentVersion: "", enabled: true };
}

const memoryDraft = reactive<MemoryDraft>(emptyMemoryDraft());
/** 后端要求目录必须真实存在，所以名称与目录都非空才允许保存 */
const canSaveMemory = computed(
  () => memoryDraft.projectName.trim().length > 0 && memoryDraft.workspacePath.trim().length > 0,
);

function onEditMemory(entry: WorkIntegrationMemoryEntry) {
  memoryError.value = "";
  Object.assign(memoryDraft, {
    id: entry.id,
    projectName: entry.projectName,
    aliases: entry.aliases.join(", "),
    workspacePath: entry.workspacePath,
    currentVersion: entry.currentVersion ?? "",
    enabled: entry.enabled,
  });
}

async function onSaveMemory() {
  if (!canSaveMemory.value) {
    return;
  }
  memoryError.value = "";
  const result = await store.saveMemory({
    id: memoryDraft.id ?? undefined,
    projectName: memoryDraft.projectName.trim(),
    aliases: memoryDraft.aliases
      .split(/[,，]/)
      .map((alias) => alias.trim())
      .filter(Boolean),
    workspacePath: memoryDraft.workspacePath.trim(),
    currentVersion: memoryDraft.currentVersion.trim() || null,
    enabled: memoryDraft.enabled,
  });
  if (!result.ok) {
    memoryError.value = t(`workIntegration.memory.errors.${result.error}`, result.error);
    return;
  }
  Object.assign(memoryDraft, emptyMemoryDraft());
}

async function onPickMemoryWorkspace() {
  const picked = await window.zen?.agent.pickDirectory();
  if (picked) {
    memoryDraft.workspacePath = picked;
  }
}

async function onRemoveMemory(entry: WorkIntegrationMemoryEntry) {
  memoryError.value = "";
  await store.removeMemory(entry.id);
  if (memoryDraft.id === entry.id) {
    Object.assign(memoryDraft, emptyMemoryDraft());
  }
}

/* ---------------- 飞书文档地址（多条） ---------------- */

/**
 * 草稿行：点「添加文档」只展开一条空行，填好再保存。
 * 之前一上来就用空 URL 调保存，被后端拒绝后又只在保存成功后才渲染输入框，等于永远填不进去。
 */
interface DocDraft {
  id: string;
  label: string;
  url: string;
  intervalMinutes: number;
  enabled: boolean;
}

const linkDraft = ref<DocDraft | null>(null);

/** 保存失败的原因：整体拒绝时回错误码，页面翻成可读文案后保留输入 */
async function saveDocSources(next: WorkLinkSource[]): Promise<boolean> {
  const result = await store.setDocSources(next);
  linkError.value = result.ok
    ? ""
    : t(`workIntegration.links.errors.${result.error ?? "invalid_input"}`, t("workIntegration.links.errors.invalid_input"));
  return result.ok;
}

function patchDocSource(source: WorkLinkSource, patch: Partial<WorkLinkSource>) {
  void saveDocSources(docSources.value.map((entry) => (entry.id === source.id ? { ...entry, ...patch } : entry)));
}

function onAddDoc() {
  linkError.value = "";
  if (!canAddLink.value) {
    linkError.value = t("workIntegration.links.errors.limit");
    return;
  }
  if (linkDraft.value) {
    // 已有未保存的草稿：不新开第二条，避免出现多行都填一半
    return;
  }
  linkDraft.value = {
    id: `link_${Date.now().toString(36)}`,
    label: "",
    url: "",
    intervalMinutes: settings.value?.intervalMinutes ?? 60,
    enabled: true,
  };
}

function onDraftText(field: "label" | "url", value: string) {
  if (linkDraft.value) {
    linkDraft.value[field] = value;
  }
}

function onDraftInterval(event: Event) {
  if (linkDraft.value) {
    linkDraft.value.intervalMinutes = Number((event.target as HTMLSelectElement).value);
  }
}

function onDraftEnabled(event: Event) {
  if (linkDraft.value) {
    linkDraft.value.enabled = (event.target as HTMLInputElement).checked;
  }
}

function onCancelDocDraft() {
  if (linkSaving.value) {
    return;
  }
  linkDraft.value = null;
  linkError.value = "";
}

/** 草稿校验：https 且非空；原因直接显示在行内，保存按钮同时禁用 */
const draftUrlError = computed(() => {
  const draft = linkDraft.value;
  if (!draft) {
    return "";
  }
  return normalizeWorkLinkUrl(draft.url) ? "" : t("workIntegration.links.errors.invalid_url");
});

const canSaveDraft = computed(() => !!linkDraft.value && !draftUrlError.value && !linkSaving.value);

async function onSaveDocDraft() {
  const draft = linkDraft.value;
  if (!draft || draftUrlError.value || linkSaving.value) {
    return;
  }
  const url = normalizeWorkLinkUrl(draft.url);
  if (!url) {
    return;
  }
  linkSaving.value = true;
  try {
    const ok = await saveDocSources([
      ...docSources.value,
      {
        id: draft.id,
        url,
        label: draft.label.trim() || url,
        intervalMinutes: draft.intervalMinutes,
        enabled: draft.enabled,
        lastScannedAt: null,
      },
    ]);
    // 保存成功才转成正式行；失败保留草稿与已填内容，原因在行内显示
    if (ok) {
      linkDraft.value = null;
    }
  } finally {
    linkSaving.value = false;
  }
}

function onRemoveDoc(source: WorkLinkSource) {
  void saveDocSources(docSources.value.filter((entry) => entry.id !== source.id));
}

function onDocText(source: WorkLinkSource, field: "label" | "url", event: Event) {
  patchDocSource(source, { [field]: (event.target as HTMLInputElement).value.trim() });
}

function onDocInterval(source: WorkLinkSource, event: Event) {
  patchDocSource(source, { intervalMinutes: Number((event.target as HTMLSelectElement).value) });
}

function onDocEnabled(source: WorkLinkSource, event: Event) {
  patchDocSource(source, { enabled: (event.target as HTMLInputElement).checked });
}

/**
 * 每条文档的最近一次扫描结局来自收集记录里的 `link:<id>`：
 * 没扫过 / 扫过但结果没回传要分开显示，不能统一显示「暂无」。
 */
type LinkStatusKey = "never" | "unknown" | "ok" | "empty" | "unsupported" | "skipped" | "denied" | "failed";

function linkStatusKey(link: WorkLinkSource): LinkStatusKey {
  const outcome = store.linkOutcome(link.id);
  if (!outcome) {
    return link.lastScannedAt ? "unknown" : "never";
  }
  if (outcome.reason === "source_unsupported") {
    return "unsupported";
  }
  return outcome.status;
}

function linkStatusLabel(link: WorkLinkSource): string {
  return t(`workIntegration.links.status.${linkStatusKey(link)}`, { n: store.linkOutcome(link.id)?.count ?? 0 });
}

function linkStatusTone(link: WorkLinkSource): string {
  switch (linkStatusKey(link)) {
    case "ok":
      return "text-[var(--color-ok)]";
    case "denied":
      return "text-[var(--color-del)]";
    case "failed":
    case "unsupported":
      return "text-[var(--color-accent-2)]";
    default:
      return "text-[var(--color-mut)]";
  }
}

const LINK_REASONS = new Set([
  "source_unsupported",
  "lark_permission_denied",
  "lark_not_logged_in",
  "lark_timeout",
  "lark_cli_failed",
  "lark_unexpected_response",
]);

function linkReason(reason: string): string {
  return LINK_REASONS.has(reason) ? t(`workIntegration.links.reasons.${reason}`) : reason;
}

onMounted(async () => {
  unsubscribe = store.subscribe();
  await store.refresh();
});

onBeforeUnmount(() => {
  unsubscribe?.();
});
</script>

<template>
  <section class="flex h-full min-h-0 flex-col overflow-hidden">
    <!-- 页头：身份 + 立即收集 -->
    <header class="flex flex-none items-start gap-3 border-b border-[var(--color-line-soft)] px-6 py-4">
      <FeishuLogo class="mt-0.5 size-[28px] shrink-0" />
      <div class="min-w-0 flex-1">
        <h1 class="text-[15px] font-semibold text-[var(--color-txt-strong)]">
          {{ t("workIntegration.title") }}
        </h1>
        <p class="mt-0.5 text-[12px] text-[var(--color-mut)]">{{ identityText }}</p>
        <p class="mt-0.5 text-[12px] text-[var(--color-dim)]">
          {{ t("workIntegration.identity.changeHint") }}
        </p>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <Button variant="outline" size="sm" :disabled="!canCollect" @click="onRunNow">
          {{ collecting ? t("workIntegration.actions.running") : t("workIntegration.actions.runNow") }}
        </Button>
      </div>
    </header>

    <nav class="flex flex-none items-center gap-1 border-b border-[var(--color-line-soft)] px-6 py-2">
      <Button
        v-for="key in (['items', 'memory', 'runs', 'settings'] as const)"
        :key="key"
        variant="ghost"
        size="sm"
        :data-tab="key"
        :class="tab === key ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]' : 'text-[var(--color-mut)]'"
        @click="tab = key"
      >
        {{ t(`workIntegration.tabs.${key}`) }}
      </Button>
    </nav>

    <!-- 任务列表的二级页签：状态分组 + 时间范围 -->
    <nav
      v-if="tab === 'items'"
      class="flex flex-none flex-wrap items-center gap-1 border-b border-[var(--color-line-soft)] px-6 py-1.5"
    >
      <Button
        v-for="value in WORK_ITEM_STATUS_GROUPS"
        :key="value"
        variant="ghost"
        size="xs"
        :data-item-filter="value"
        :aria-pressed="itemFilter === value"
        :class="
          itemFilter === value
            ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
            : 'text-[var(--color-mut)]'
        "
        @click="onFilter(value)"
      >
        {{ t(`workIntegration.itemFilter.${value}`) }}
      </Button>
      <span class="flex-1" />
      <Button
        v-for="value in RANGES"
        :key="value"
        variant="ghost"
        size="xs"
        :data-range="value"
        :aria-pressed="range === value"
        :class="range === value ? 'text-[var(--color-txt-strong)]' : 'text-[var(--color-mut)]'"
        @click="store.setRange(value)"
      >
        {{ t(`workIntegration.range.${value}`) }}
      </Button>
    </nav>

    <p v-if="error" class="flex-none px-6 pt-2 text-[12px] text-[var(--color-del)]">
      {{ t(`workIntegration.runs.errors.${error}`, error) }}
    </p>
    <p v-if="advanceError" class="flex-none px-6 pt-2 text-[12px] text-[var(--color-del)]">
      {{ advanceError }}
    </p>
    <!-- 材料缺口不阻断推进，只说明缺了什么（缺文档 / 无权限） -->
    <p v-if="advanceNotice" data-advance-gaps class="flex-none px-6 pt-2 text-[12px] text-[var(--color-accent-2)]">
      {{ advanceNotice }}
    </p>

    <div class="min-h-0 flex-1 overflow-y-auto px-6 py-4">
      <!-- 任务 -->
      <div v-if="tab === 'items'" class="flex flex-col gap-2">
        <p v-if="!items.length" class="py-10 text-center text-[13px] text-[var(--color-mut)]">
          {{ runs.length ? t("workIntegration.item.emptyRange") : t("workIntegration.item.emptyAll") }}
        </p>

        <!-- 全部：后端已按「未操作 → 待推进 → 推进中 → 已完成」排好，前端只按返回顺序渲染 -->
        <template v-if="!grouped">
          <WorkItemCard
            v-for="item in items"
            :key="item.id"
            :item="item"
            :dev-version="versionOf(item)"
            @advance="onAdvance(item)"
            @choose-dir="onPickItemWorkspace(item)"
            @delete="onAskDelete(item)"
          />
        </template>

        <!-- 其它状态 Tab：按分类折叠分区，代码在上、日常在下、待分类单独一段 -->
        <template v-else>
          <Collapsible
            v-for="section in sections"
            :key="section.key"
            :data-section="section.key"
            :open="isExpanded(section.key)"
            class="rounded-[var(--radius-md)] border border-[var(--color-line-soft)]"
            @update:open="(open) => onToggleSection(section.key, open)"
          >
            <CollapsibleTrigger
              :data-section-trigger="section.key"
              class="flex w-full items-center gap-1.5 px-3 py-2 text-left"
            >
              <ChevronDownIcon
                class="size-3.5 shrink-0 text-[var(--color-dim)] transition-transform duration-[var(--motion-fast)]"
                :class="isExpanded(section.key) ? '' : '-rotate-90'"
                aria-hidden="true"
              />
              <span class="text-[13px] font-medium text-[var(--color-txt-strong)]">
                {{ t(`workIntegration.section.${section.key}`) }}
              </span>
              <span data-section-count class="text-[11px] tabular-nums text-[var(--color-mut)]">
                {{ section.items.length }}
              </span>
            </CollapsibleTrigger>
            <CollapsibleContent class="flex flex-col gap-2 px-3 pb-3">
              <WorkItemCard
                v-for="item in section.items"
                :key="item.id"
                :item="item"
                :dev-version="versionOf(item)"
                @advance="onAdvance(item)"
                @choose-dir="onPickItemWorkspace(item)"
                @delete="onAskDelete(item)"
              />
            </CollapsibleContent>
          </Collapsible>
        </template>
      </div>

      <!-- 记忆 -->
      <div v-else-if="tab === 'memory'" data-panel="memory" class="flex max-w-[720px] flex-col gap-4">
        <div class="flex flex-col gap-1">
          <p class="text-[12px] text-[var(--color-mut)]">{{ t("workIntegration.memory.hint") }}</p>
          <p class="text-[12px] text-[var(--color-dim)]">{{ t("workIntegration.memory.matchHint") }}</p>
        </div>

        <section class="flex flex-col gap-2 rounded-[var(--radius-md)] border border-[var(--color-line-soft)] p-3">
          <p class="text-[13px] font-medium text-[var(--color-txt-strong)]">
            {{ memoryDraft.id ? t("workIntegration.memory.editTitle") : t("workIntegration.memory.addTitle") }}
          </p>
          <div class="grid grid-cols-2 gap-2">
            <label class="flex flex-col gap-1 text-[12px] text-[var(--color-mut)]">
              {{ t("workIntegration.memory.name") }}
              <Input v-model="memoryDraft.projectName" data-memory-field="name" class="h-8" />
            </label>
            <label class="flex flex-col gap-1 text-[12px] text-[var(--color-mut)]">
              {{ t("workIntegration.memory.aliases") }}
              <Input
                v-model="memoryDraft.aliases"
                data-memory-field="aliases"
                class="h-8"
                :placeholder="t('workIntegration.memory.aliasesHint')"
              />
            </label>
            <label class="flex flex-col gap-1 text-[12px] text-[var(--color-mut)]">
              {{ t("workIntegration.memory.workspace") }}
              <span class="flex items-center gap-1">
                <Input v-model="memoryDraft.workspacePath" data-memory-field="workspace" class="h-8" />
                <Button variant="outline" size="sm" data-action="memory-pick-dir" @click="onPickMemoryWorkspace">
                  {{ t("workIntegration.actions.chooseDir") }}
                </Button>
              </span>
            </label>
            <label class="flex flex-col gap-1 text-[12px] text-[var(--color-mut)]">
              {{ t("workIntegration.memory.version") }}
              <Input
                v-model="memoryDraft.currentVersion"
                data-memory-field="version"
                class="h-8"
                :placeholder="t('workIntegration.memory.versionHint')"
              />
            </label>
          </div>
          <div class="flex items-center gap-2">
            <label class="flex items-center gap-2 text-[12px] text-[var(--color-txt)]">
              <input v-model="memoryDraft.enabled" type="checkbox" data-memory-field="enabled" />
              {{ t("workIntegration.memory.enabled") }}
            </label>
            <span class="flex-1" />
            <Button
              v-if="memoryDraft.id"
              variant="ghost"
              size="sm"
              data-action="memory-cancel"
              @click="Object.assign(memoryDraft, emptyMemoryDraft())"
            >
              {{ t("workIntegration.actions.cancel") }}
            </Button>
            <Button
              size="sm"
              variant="outline"
              data-action="memory-save"
              :disabled="!canSaveMemory"
              @click="onSaveMemory"
            >
              {{ t("workIntegration.actions.save") }}
            </Button>
          </div>
          <p v-if="memoryError" data-memory-error class="text-[12px] text-[var(--color-del)]">
            {{ memoryError }}
          </p>
        </section>

        <p v-if="!memory.length" class="py-6 text-center text-[13px] text-[var(--color-mut)]">
          {{ t("workIntegration.memory.empty") }}
        </p>
        <ul v-else class="flex flex-col gap-2">
          <li
            v-for="entry in memory"
            :key="entry.id"
            :data-memory-id="entry.id"
            class="rounded-[var(--radius-md)] border border-[var(--color-line-soft)] p-3"
          >
            <div class="flex items-center gap-2">
              <p class="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--color-txt-strong)]">
                {{ entry.projectName }}
              </p>
              <span
                class="shrink-0 rounded-full px-2 py-0.5 text-[11px]"
                :class="
                  entry.enabled
                    ? 'bg-[var(--color-side-hover)] text-[var(--color-ok)]'
                    : 'bg-[var(--color-side-hover)] text-[var(--color-mut)]'
                "
              >
                {{ entry.enabled ? t("workIntegration.memory.enabled") : t("workIntegration.memory.disabled") }}
              </span>
              <Button size="sm" variant="ghost" data-action="memory-edit" @click="onEditMemory(entry)">
                {{ t("workIntegration.actions.edit") }}
              </Button>
              <Button size="sm" variant="ghost" data-action="memory-remove" @click="onRemoveMemory(entry)">
                {{ t("workIntegration.actions.remove") }}
              </Button>
            </div>
            <p class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--color-mut)]">
              <span v-if="entry.aliases.length">{{ entry.aliases.join(" / ") }}</span>
              <span class="truncate font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-dim)]">
                {{ entry.workspacePath }}
              </span>
              <span v-if="entry.currentVersion">
                {{ t("workIntegration.item.version", { version: entry.currentVersion }) }}
              </span>
            </p>
          </li>
        </ul>
      </div>

      <!-- 收集记录 -->
      <div v-else-if="tab === 'runs'" class="flex flex-col gap-2">
        <p v-if="!runs.length" class="py-10 text-center text-[13px] text-[var(--color-mut)]">
          {{ t("workIntegration.runs.empty") }}
        </p>
        <article
          v-for="run in runs"
          :key="run.id"
          class="rounded-[var(--radius-md)] border border-[var(--color-line-soft)] p-3 text-[12px]"
        >
          <div class="flex items-center gap-2">
            <span :class="run.ok ? 'text-[var(--color-ok)]' : 'text-[var(--color-del)]'">
              {{ run.ok ? t("workIntegration.runs.ok") : t("workIntegration.runs.failed") }}
            </span>
            <span class="text-[var(--color-mut)]">{{ new Date(run.startedAt).toLocaleString() }}</span>
            <span class="text-[var(--color-dim)]">
              {{ t("workIntegration.runs.window") }}
              {{ new Date(run.windowStart).toLocaleTimeString() }}–{{ new Date(run.windowEnd).toLocaleTimeString() }}
            </span>
          </div>
          <p class="mt-1 text-[var(--color-mut)]">
            {{ t("workIntegration.runs.scanned", { messages: run.messagesScanned, minutes: run.minutesCount }) }}
            · {{ t("workIntegration.runs.created", { n: run.itemsNew }) }}
            · {{ t("workIntegration.runs.merged", { n: run.itemsMerged }) }}
            <!-- 只表达「任务项被跳过」；来源级跳过在各来源行里显示 -->
            <template v-if="run.itemsSkipped > 0">
              · {{ t("workIntegration.runs.skipped", { n: run.itemsSkipped }) }}
            </template>
          </p>
          <ul
            v-if="run.sources?.length"
            class="mt-2 flex flex-col gap-0.5 border-t border-[var(--color-line-soft)] pt-2"
            :aria-label="t('workIntegration.runs.sourcesTitle')"
          >
            <li
              v-for="source in run.sources"
              :key="source.id"
              class="flex flex-wrap items-center gap-x-2"
              :data-source="source.id"
            >
              <!-- 多链接来源自带 label；内置来源用固定枚举文案 -->
              <span class="text-[var(--color-mut)]">
                {{ source.label || t(`workIntegration.runs.sources.${source.id}`) }}
              </span>
              <span :class="sourceTone(source.status)">
                {{
                  source.status === "ok"
                    ? t("workIntegration.runs.sourceStatus.ok", { n: source.count })
                    : t(`workIntegration.runs.sourceStatus.${source.status}`)
                }}
              </span>
              <span v-if="source.reason" class="text-[var(--color-dim)]">{{ sourceReason(source.reason) }}</span>
            </li>
          </ul>
          <p v-if="run.error" class="mt-1 text-[var(--color-del)]">
            {{ t(`workIntegration.runs.errors.${run.error}`, run.error) }}
          </p>
        </article>
      </div>

      <!-- 设置 -->
      <div v-else class="flex max-w-[720px] flex-col gap-5">
        <section class="flex flex-col gap-2">
          <label class="flex items-center gap-2 text-[13px] text-[var(--color-txt)]">
            <input
              type="checkbox"
              :checked="settings?.enabled"
              @change="store.setSettings({ enabled: ($event.target as HTMLInputElement).checked })"
            />
            {{ t("workIntegration.settings.enabled") }}
          </label>
          <div class="flex items-center gap-2 text-[12px] text-[var(--color-mut)]">
            <span>{{ t("workIntegration.settings.interval") }}</span>
            <select
              class="rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-transparent px-2 py-1"
              :value="settings?.intervalMinutes"
              @change="store.setSettings({ intervalMinutes: Number(($event.target as HTMLSelectElement).value) })"
            >
              <option v-for="minutes in [15, 30, 60, 180, 360]" :key="minutes" :value="minutes">
                {{ minutes }} min
              </option>
            </select>
            <span>{{ t("workIntegration.settings.intervalHint") }}</span>
          </div>
          <div class="flex items-center gap-2 text-[12px] text-[var(--color-mut)]">
            <span>{{ t("workIntegration.settings.dayPolicy") }}</span>
            <select
              data-setting="access-day-policy"
              class="rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-transparent px-2 py-1"
              :aria-label="t('workIntegration.settings.dayPolicy')"
              :value="settings?.accessDayPolicy"
              @change="onDayPolicyChange"
            >
              <option v-for="policy in WORK_ACCESS_DAY_POLICIES" :key="policy" :value="policy">
                {{ t(`workIntegration.settings.dayPolicyOptions.${policy}`) }}
              </option>
            </select>
          </div>
          <p class="text-[12px] text-[var(--color-mut)]">{{ t("workIntegration.settings.dayPolicyHint") }}</p>
          <!-- 受限提示（不是报错）：例如年度法定日期数据未覆盖时自动收集被暂停 -->
          <p
            v-if="status?.dayPolicyNote"
            data-day-policy-note
            class="text-[12px] text-[var(--color-accent-2)]"
          >
            {{ status.dayPolicyNote }}
          </p>
        </section>

        <section class="flex flex-col gap-2">
          <label class="flex items-center gap-2 text-[13px] text-[var(--color-txt)]">
            <input
              type="checkbox"
              :checked="settings?.autoAdvance"
              :disabled="!settings?.workspacePath"
              @change="store.setSettings({ autoAdvance: ($event.target as HTMLInputElement).checked })"
            />
            {{ t("workIntegration.settings.autoAdvance") }}
          </label>
          <p class="text-[12px] text-[var(--color-mut)]">{{ t("workIntegration.settings.autoAdvanceHint") }}</p>
          <div class="flex items-center gap-2 text-[12px]">
            <span class="text-[var(--color-mut)]">{{ t("workIntegration.settings.workspace") }}:</span>
            <span class="truncate text-[var(--color-txt)]">
              {{ settings?.workspacePath || t("workIntegration.settings.workspaceEmpty") }}
            </span>
            <Button variant="outline" size="sm" @click="onPickWorkspace">
              {{ t("workIntegration.settings.pickWorkspace") }}
            </Button>
          </div>
        </section>

        <!-- 飞书项目空间：从列表里选项目；列表是「最近访问」口径，缺项时手填 simple_name 兜底 -->
        <section data-settings="project" class="flex flex-col gap-2">
          <p class="text-[13px] text-[var(--color-txt)]">{{ t("workIntegration.project.title") }}</p>
          <p class="text-[12px] text-[var(--color-mut)]">{{ t("workIntegration.project.hint") }}</p>
          <div class="flex flex-wrap items-center gap-2">
            <NativeSelect
              v-if="projectMode === 'select'"
              v-model="projectSelected"
              data-project-select
              size="sm"
              class="min-w-[240px] flex-1"
              :aria-label="t('workIntegration.project.title')"
            >
              <NativeSelectOption value="">{{ t("workIntegration.project.selectPlaceholder") }}</NativeSelectOption>
              <NativeSelectOption v-for="project in projects" :key="project.key" :value="projectValueOf(project)">
                {{ project.name }}（{{ projectValueOf(project) }}）
              </NativeSelectOption>
              <!-- 已配置但不在列表里（改名 / 最近访问未覆盖）：保留原值，不静默丢配置 -->
              <NativeSelectOption v-if="settings?.projectKey && !currentProjectInList" :value="settings.projectKey">
                {{ settings.projectName || settings.projectKey }}（{{ settings.projectKey }}）
              </NativeSelectOption>
            </NativeSelect>
            <Input
              v-else
              :model-value="projectManual"
              data-project-field="manual-key"
              class="h-8 min-w-[240px] flex-1 font-[family-name:var(--font-mono)] text-[12px]"
              :aria-label="t('workIntegration.project.manualLabel')"
              :placeholder="t('workIntegration.project.manualPlaceholder')"
              @update:model-value="(value) => (projectManual = String(value))"
            />
            <Button
              size="sm"
              variant="outline"
              data-action="save-project"
              :disabled="!canSaveProject"
              @click="onSaveProject"
            >
              {{ t("workIntegration.actions.save") }}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-action="clear-project"
              :disabled="projectSaving || !settings?.projectKey"
              @click="onClearProject"
            >
              {{ t("workIntegration.actions.remove") }}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-action="refresh-projects"
              :disabled="projectsLoading"
              @click="onRefreshProjects"
            >
              {{ t("workIntegration.project.refresh") }}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-action="toggle-manual"
              :aria-pressed="projectMode === 'manual'"
              @click="onToggleProjectMode"
            >
              {{ projectMode === "manual" ? t("workIntegration.project.useList") : t("workIntegration.project.manual") }}
            </Button>
          </div>
          <p v-if="manualError" data-project-manual-error class="text-[12px] text-[var(--color-del)]">
            {{ manualError }}
          </p>
          <p v-if="projectsLoading" data-project-list-loading class="text-[12px] text-[var(--color-mut)]">
            {{ t("workIntegration.project.loading") }}
          </p>
          <!-- 列表失败按真实原因码显示（CLI 缺失 / 未登录 / 查询失败）+ 后端 hint，绝不显示成「没有项目」 -->
          <p
            v-else-if="projectsError"
            :data-project-list-error="projectsError.error"
            class="text-[12px] text-[var(--color-del)]"
          >
            {{ projectListErrorText }}
            <span v-if="projectsError.hint" data-project-list-hint class="text-[var(--color-mut)]">
              {{ projectsError.hint }}
            </span>
          </p>
          <p v-else-if="!projects.length" data-project-list-empty class="text-[12px] text-[var(--color-mut)]">
            {{ t("workIntegration.project.empty") }}
          </p>
          <p :data-project-status="projectState" class="text-[12px]" :class="projectTone">
            {{ projectStatusText }}
          </p>
          <p v-if="projectOutcome?.hint" data-project-hint class="text-[12px] text-[var(--color-mut)]">
            {{ projectOutcome.hint }}
          </p>
          <p v-if="projectError" data-project-error class="text-[12px] text-[var(--color-del)]">
            {{ projectError }}
          </p>
        </section>

        <!-- 飞书文档地址：多条，各自独立间隔与扫描结果 -->
        <section data-settings="links" class="flex flex-col gap-2">
          <div class="flex items-center gap-2">
            <p class="text-[13px] text-[var(--color-txt)]">{{ t("workIntegration.links.title") }}</p>
            <span data-link-count class="text-[11px] tabular-nums text-[var(--color-mut)]">
              {{ t("workIntegration.links.count", { n: docSources.length, max: MAX_WORK_LINK_SOURCES }) }}
            </span>
            <span class="flex-1" />
            <Button variant="outline" size="sm" data-action="add-link" :disabled="!canAddLink" @click="onAddDoc">
              {{ t("workIntegration.links.add") }}
            </Button>
          </div>
          <p class="text-[12px] text-[var(--color-mut)]">{{ t("workIntegration.links.hint") }}</p>
          <p class="text-[12px] text-[var(--color-dim)]">{{ t("workIntegration.links.isolationHint") }}</p>
          <p v-if="linkError" data-link-error class="text-[12px] text-[var(--color-del)]">{{ linkError }}</p>
          <p v-if="!docSources.length && !linkDraft" class="py-3 text-[12px] text-[var(--color-mut)]">
            {{ t("workIntegration.links.empty") }}
          </p>
          <article
            v-for="link in docSources"
            :key="link.id"
            :data-link-id="link.id"
            class="flex flex-col gap-2 rounded-[var(--radius-md)] border border-[var(--color-line-soft)] p-3"
          >
            <div class="flex flex-wrap items-center gap-2">
              <Input
                :model-value="link.label"
                data-link-field="label"
                class="h-8 w-[160px]"
                :aria-label="t('workIntegration.links.label')"
                :placeholder="t('workIntegration.links.labelPlaceholder')"
                @change="onDocText(link, 'label', $event)"
              />
              <Input
                :model-value="link.url"
                data-link-field="url"
                class="h-8 min-w-[240px] flex-1 font-[family-name:var(--font-mono)] text-[12px]"
                :aria-label="t('workIntegration.links.url')"
                placeholder="https://"
                @change="onDocText(link, 'url', $event)"
              />
            </div>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--color-mut)]">
              <label class="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  data-link-field="enabled"
                  :checked="link.enabled"
                  @change="onDocEnabled(link, $event)"
                />
                {{ t("workIntegration.links.enabled") }}
              </label>
              <span class="flex items-center gap-1">
                <span>{{ t("workIntegration.links.interval") }}</span>
                <select
                  data-link-field="interval"
                  class="rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-transparent px-1.5 py-0.5"
                  :aria-label="t('workIntegration.links.interval')"
                  :value="link.intervalMinutes"
                  @change="onDocInterval(link, $event)"
                >
                  <option v-for="minutes in INTERVALS" :key="minutes" :value="minutes">
                    {{ minutes }} min
                  </option>
                </select>
              </span>
              <span :data-link-status="linkStatusKey(link)" :class="linkStatusTone(link)">
                {{ linkStatusLabel(link) }}
              </span>
              <span v-if="store.linkOutcome(link.id)?.reason" class="text-[var(--color-dim)]">
                {{ linkReason(store.linkOutcome(link.id)!.reason!) }}
              </span>
              <span v-if="link.lastScannedAt" class="text-[var(--color-dim)]">
                {{ new Date(link.lastScannedAt).toLocaleString() }}
              </span>
              <span class="flex-1" />
              <Button size="sm" variant="ghost" data-action="remove-link" @click="onRemoveDoc(link)">
                {{ t("workIntegration.actions.remove") }}
              </Button>
            </div>
          </article>

          <!-- 草稿行：先展开、填好再保存；未保存不落盘，失败保留输入 -->
          <article
            v-if="linkDraft"
            data-link-draft
            class="flex flex-col gap-2 rounded-[var(--radius-md)] border border-dashed border-[var(--color-line)] p-3"
          >
            <div class="flex flex-wrap items-center gap-2">
              <Input
                :model-value="linkDraft.label"
                data-link-draft-field="label"
                class="h-8 w-[160px]"
                :aria-label="t('workIntegration.links.label')"
                :placeholder="t('workIntegration.links.labelPlaceholder')"
                @update:model-value="(value) => onDraftText('label', String(value))"
              />
              <Input
                :model-value="linkDraft.url"
                data-link-draft-field="url"
                class="h-8 min-w-[240px] flex-1 font-[family-name:var(--font-mono)] text-[12px]"
                :aria-label="t('workIntegration.links.url')"
                placeholder="https://"
                @update:model-value="(value) => onDraftText('url', String(value))"
              />
            </div>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--color-mut)]">
              <label class="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  data-link-draft-field="enabled"
                  :checked="linkDraft.enabled"
                  @change="onDraftEnabled"
                />
                {{ t("workIntegration.links.enabled") }}
              </label>
              <span class="flex items-center gap-1">
                <span>{{ t("workIntegration.links.interval") }}</span>
                <select
                  data-link-draft-field="interval"
                  class="rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-transparent px-1.5 py-0.5"
                  :aria-label="t('workIntegration.links.interval')"
                  :value="linkDraft.intervalMinutes"
                  @change="onDraftInterval"
                >
                  <option v-for="minutes in INTERVALS" :key="minutes" :value="minutes">
                    {{ minutes }} min
                  </option>
                </select>
              </span>
              <span v-if="draftUrlError" data-link-draft-error class="text-[var(--color-accent-2)]">
                {{ draftUrlError }}
              </span>
              <span v-else class="text-[var(--color-dim)]">{{ t("workIntegration.links.draftHint") }}</span>
              <span class="flex-1" />
              <Button size="sm" variant="ghost" data-action="cancel-link-draft" :disabled="linkSaving" @click="onCancelDocDraft">
                {{ t("workIntegration.actions.cancel") }}
              </Button>
              <Button
                size="sm"
                variant="outline"
                data-action="save-link-draft"
                :disabled="!canSaveDraft"
                @click="onSaveDocDraft"
              >
                {{ t("workIntegration.actions.save") }}
              </Button>
            </div>
          </article>
        </section>

        <p class="text-[12px] text-[var(--color-dim)]">{{ t("workIntegration.settings.privacy") }}</p>
      </div>
    </div>

    <!-- 删除二次确认：默认不删关联执行会话 -->
    <Dialog :open="!!deleteTarget" @update:open="(next) => !next && (deleteTarget = null)">
      <DialogContent
        data-delete-dialog
        class="w-[min(420px,calc(100vw-48px))] gap-1.5 border border-[var(--color-line)] bg-[var(--color-popover)] p-4 shadow-[var(--shadow-pop)]"
        :show-close-button="false"
      >
        <DialogTitle class="m-0 text-[14px] font-semibold text-[var(--color-txt-strong)]">
          {{ t("workIntegration.delete.title") }}
        </DialogTitle>
        <DialogDescription class="m-0 truncate text-[12px] text-[var(--color-mut)]">
          {{ deleteTarget?.title }}
        </DialogDescription>
        <p class="m-0 text-[12px] text-[var(--color-mut)]">{{ t("workIntegration.delete.hint") }}</p>
        <p class="m-0 text-[12px] text-[var(--color-dim)]">{{ t("workIntegration.delete.keepSession") }}</p>
        <p v-if="deleteError" data-delete-error class="m-0 text-[12px] text-[var(--color-del)]">
          {{ deleteError }}
        </p>
        <div class="mt-2 flex justify-end gap-1.5">
          <Button variant="ghost" size="sm" data-action="delete-cancel" @click="deleteTarget = null">
            {{ t("workIntegration.actions.cancel") }}
          </Button>
          <Button
            variant="destructive"
            size="sm"
            data-action="delete-confirm"
            :disabled="deleting"
            @click="onConfirmDelete"
          >
            {{ t("workIntegration.actions.delete") }}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  </section>
</template>
