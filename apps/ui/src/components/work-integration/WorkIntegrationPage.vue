<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
import { storeToRefs } from "pinia";
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import TimePicker from "@/components/scheduler/TimePicker.vue";
import FeishuLogo from "@/components/brand/FeishuLogo.vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { FieldSelect } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { isUpstreamInactive, upstreamStatusOf } from "@/components/work-integration/upstream";
import WorkItemCard from "@/components/work-integration/WorkItemCard.vue";
import { openSessionById } from "@/lib/open-session";
import { useModelsStore } from "@/stores/models";
import { useWorkIntegrationStore } from "@/stores/work-integration";

import {
  MAX_WORK_LINK_SOURCES,
  normalizeWorkLinkUrl,
  normalizeWorkProjectKey,
  scheduleMinutesOf,
  WORK_MIN_INTERVAL_MINUTES,
  WORK_SCHEDULE_FREQUENCIES,
  WORK_SOURCE_DISABLED_REASON,
} from "@vela/shared";
import type {
  WorkExtractModelSelection,
  WorkIntegrationMemoryEntry,
  WorkItem,
  WorkItemDateField,
  WorkItemStatusGroup,
  WorkLinkSource,
  WorkProjectSummary,
  WorkRepositorySummary,
  WorkSchedule,
  WorkScheduleFrequency,
  WorkSourceStatus,
} from "@vela/shared";
import {
  WORK_DATE_FIELDS,
  WORK_ITEM_TABS,
  WORK_PROJECT_KIND_TABS,
} from "@/stores/work-integration";
import type { WorkRange } from "@/stores/work-integration";

const { t } = useI18n();
const store = useWorkIntegrationStore();
const {
  status, settings, docSources, memory, items, runs, collecting, range, itemFilter, error,
  projectKind, dateField, dateRangeError, nextCursor, itemsLoading, repositories,
} = storeToRefs(store);

const tab = ref<"items" | "memory" | "runs" | "settings">("items");
const advanceError = ref("");
const advanceNotice = ref("");
const linkError = ref("");
const linkSaving = ref(false);
const memoryError = ref("");
const deleteTarget = ref<WorkItem | null>(null);
/** 上游离开允许状态时，手动推进仍可用，但先要一次轻确认 */
const advanceConfirmTarget = ref<WorkItem | null>(null);
/** 已有执行会话时先选：延续已有会话 / 新开会话 */
const sessionChoiceTarget = ref<WorkItem | null>(null);
const pendingAdvanceStrategy = ref<"resume" | "new">("resume");
const deleteError = ref("");
const deleting = ref(false);
let unsubscribe: (() => void) | null = null;

// 切到记忆 Tab 时刷新一次自动仓库记忆（收集/设置变更通知后也能及时看到）
watch(tab, (value) => {
  if (value === "memory") {
    void store.loadRepositories();
  }
});

const auth = computed(() => status.value?.auth ?? null);
const identityText = computed(() => {
  if (!status.value) {
    return t(window.vela?.workIntegration ? "workIntegration.identity.checking" : "workIntegration.identity.desktopOnly");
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

const RANGES: WorkRange[] = ["all", "today", "week", "month"];
const INTERVALS = [WORK_MIN_INTERVAL_MINUTES, 30, 60, 180, 360];
/** 查询间隔沿用同一组候选（都 ≥ 15 分钟下限） */
const intervalOptions = INTERVALS.filter(minutes => minutes >= WORK_MIN_INTERVAL_MINUTES)
  .map(value => ({ value, label: `${value} min` }));
const frequencyOptions = computed(() => WORK_SCHEDULE_FREQUENCIES.map(value => ({
  value,
  label: t(`workIntegration.settings.schedule.frequencyOptions.${value}`),
})));

/* ---------------- 自动查询时段 ----------------
 * 只影响自动收集：时段外不读飞书、不调模型；手动「立即收集」不受限。
 * 草稿只在「保存」时整体提交（setSchedule），非法值本地先拦一次。
 */

const SCHEDULE_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];
const SCHEDULE_MONTH_DAYS = Array.from({ length: 31 }, (_, index) => index + 1);

interface ScheduleDraft {
  frequency: WorkScheduleFrequency;
  weekdays: number[];
  monthDays: number[];
  startTime: string;
  endTime: string;
  intervalMinutes: number;
}

const scheduleDraft = reactive<ScheduleDraft>({
  frequency: "daily",
  weekdays: [1, 2, 3, 4, 5],
  monthDays: [1],
  startTime: "00:00",
  endTime: "23:59",
  intervalMinutes: 60,
});
const scheduleSaving = ref(false);
const scheduleError = ref("");

const scheduleStatus = computed(() => status.value?.schedule ?? null);
/** 受限说明：schedule.note 优先；旧后端只给 dayPolicyNote 时退回它 */
const scheduleNote = computed(() => scheduleStatus.value?.note ?? status.value?.dayPolicyNote ?? null);

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 时间戳 → 时钟：同一天只给 HH:mm，跨天带 MM-DD，避免「下次 09:00」看不出哪一天 */
function formatClock(at: number): string {
  const date = new Date(at);
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  return date.toDateString() === new Date().toDateString()
    ? clock
    : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${clock}`;
}

function formatMoment(at: number): string {
  const date = new Date(at);
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 时段外 / 时段内；下次开始时间拿不到（法定数据未覆盖）时单独说明，不编时间 */
const scheduleWindowText = computed(() => {
  const current = scheduleStatus.value;
  if (!current || current.inWindow) {
    return t("workIntegration.settings.schedule.status.inside");
  }
  return current.nextWindowAt
    ? t("workIntegration.settings.schedule.status.outside", { time: formatClock(current.nextWindowAt) })
    : t("workIntegration.settings.schedule.status.outsideUnknown");
});

const coveredUntilText = computed(() => {
  const at = status.value?.coveredUntil ?? null;
  return at ? t("workIntegration.settings.schedule.status.coveredUntil", { time: formatMoment(at) }) : "";
});

// 草稿跟随已保存配置：换号 / 外部改动后不会被旧草稿覆盖
watch(
  () => settings.value?.schedule,
  (next) => {
    if (!next) {
      return;
    }
    scheduleDraft.frequency = next.frequency;
    scheduleDraft.weekdays = [...(next.weekdays ?? [])];
    scheduleDraft.monthDays = [...(next.monthDays ?? [])];
    scheduleDraft.startTime = next.startTime;
    scheduleDraft.endTime = next.endTime;
    scheduleError.value = "";
  },
  { immediate: true },
);

watch(
  () => settings.value?.intervalMinutes,
  (next) => {
    if (typeof next === "number") {
      scheduleDraft.intervalMinutes = next;
    }
  },
  { immediate: true },
);

/** 结束必须晚于开始（只支持同日）：本地先拦，不把明显非法的值发给主进程 */
const scheduleTimeError = computed(() => {
  const start = scheduleMinutesOf(scheduleDraft.startTime);
  const end = scheduleMinutesOf(scheduleDraft.endTime);
  return start === null || end === null || end <= start
    ? t("workIntegration.settings.schedule.errors.invalid_time")
    : "";
});

const scheduleDaysError = computed(() => {
  if (scheduleDraft.frequency === "weekly" && !scheduleDraft.weekdays.length) {
    return t("workIntegration.settings.schedule.errors.invalid_weekdays");
  }
  if (scheduleDraft.frequency === "monthly" && !scheduleDraft.monthDays.length) {
    return t("workIntegration.settings.schedule.errors.invalid_month_days");
  }
  return "";
});

const canSaveSchedule = computed(
  () => !scheduleSaving.value && !scheduleTimeError.value && !scheduleDaysError.value,
);

/** 行内统一显示：本地校验优先，其次是后端返回的原因码 */
const scheduleErrorText = computed(
  () => scheduleTimeError.value || scheduleDaysError.value || scheduleError.value,
);

function onScheduleFrequency(value: WorkScheduleFrequency) {
  scheduleDraft.frequency = value;
  // 切到每周 / 每月时给一个能直接保存的起点（后端不允许空选择）
  if (scheduleDraft.frequency === "weekly" && !scheduleDraft.weekdays.length) {
    scheduleDraft.weekdays = [1, 2, 3, 4, 5];
  }
  if (scheduleDraft.frequency === "monthly" && !scheduleDraft.monthDays.length) {
    scheduleDraft.monthDays = [1];
  }
  scheduleError.value = "";
}

function onScheduleTime(field: "startTime" | "endTime", value: string) {
  scheduleDraft[field] = value;
  scheduleError.value = "";
}

function onScheduleInterval(value: number) {
  scheduleDraft.intervalMinutes = value;
  scheduleError.value = "";
}

function onToggleWeekday(day: number, checked: boolean) {
  scheduleDraft.weekdays = checked
    ? [...new Set([...scheduleDraft.weekdays, day])].sort((left, right) => left - right)
    : scheduleDraft.weekdays.filter((value) => value !== day);
}

function onToggleMonthDay(day: number, checked: boolean) {
  scheduleDraft.monthDays = checked
    ? [...new Set([...scheduleDraft.monthDays, day])].sort((left, right) => left - right)
    : scheduleDraft.monthDays.filter((value) => value !== day);
}

async function onSaveSchedule() {
  if (!canSaveSchedule.value) {
    return;
  }
  const next: WorkSchedule = {
    frequency: scheduleDraft.frequency,
    startTime: scheduleDraft.startTime,
    endTime: scheduleDraft.endTime,
  };
  // weekdays / monthDays 只在自己的周期下有效，其它周期不传，避免留下无意义的旧值
  if (scheduleDraft.frequency === "weekly") {
    next.weekdays = [...scheduleDraft.weekdays];
  }
  if (scheduleDraft.frequency === "monthly") {
    next.monthDays = [...scheduleDraft.monthDays];
  }
  scheduleSaving.value = true;
  scheduleError.value = "";
  try {
    const result = await store.setSchedule(next, scheduleDraft.intervalMinutes);
    if (!result.ok) {
      scheduleError.value = t(
        `workIntegration.settings.schedule.errors.${result.error ?? "invalid_input"}`,
        t("workIntegration.settings.schedule.errors.invalid_input"),
      );
    }
  } finally {
    scheduleSaving.value = false;
  }
}

/* ---------------- 类型 / 时间筛选 ---------------- */

const customStart = ref("");
const customEnd = ref("");
const dateFieldOptions = computed(() =>
  WORK_DATE_FIELDS.map((value) => ({ value, label: t(`workIntegration.dateField.${value}`) })),
);

async function applyCustomRange() {
  await store.setCustomRange(customStart.value, customEnd.value);
}

async function clearTimeFilter() {
  customStart.value = "";
  customEnd.value = "";
  await store.clearDateRange();
}

async function onSelectDateField(value: unknown) {
  if (typeof value === "string" && (WORK_DATE_FIELDS as string[]).includes(value)) {
    await store.setDateField(value as WorkItemDateField);
  }
}

function formatPlanDay(at: number | null | undefined): string {
  if (at == null) return "—";
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function linksOfRepo(repoId: string) {
  return repositories.value.links.filter((link) => link.repositoryId === repoId && link.enabled);
}

const repoLinkChoice = reactive<Record<string, string>>({});
const repoBusy = ref(false);

async function onRefreshRepositories() {
  if (repoBusy.value) return;
  repoBusy.value = true;
  try {
    await store.refreshRepositories();
  } finally {
    repoBusy.value = false;
  }
}

async function onToggleRepoIgnored(repo: WorkRepositorySummary) {
  await store.updateRepository({ repositoryId: repo.id, ignored: !repo.ignored });
}

async function onUnlinkRepository(repositoryId: string, itemId: string) {
  await store.updateRepository({ repositoryId, itemId, linked: false });
}

async function onLinkRepository(repositoryId: string) {
  const itemId = repoLinkChoice[repositoryId];
  if (!itemId) return;
  const ok = await store.updateRepository({ repositoryId, itemId, linked: true });
  if (ok) repoLinkChoice[repositoryId] = "";
}

function unlinkedItemsOf(repoId: string) {
  const linked = new Set(linksOfRepo(repoId).map((link) => link.itemId));
  return items.value.filter((item) => !linked.has(item.id));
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

/**
 * 来源原因展示：项目来源的原因码与设置区共用一张表（meegle_cli_missing 等），
 * 收集记录里也说人话，不露原始原因码；其余原因走通用表。
 */
function sourceReasonText(source: WorkSourceStatus): string {
  if (source.id === "feishu_project" && source.reason) {
    const state = reasonState(source.reason);
    if (state) {
      return t(`workIntegration.project.status.${state}`);
    }
  }
  return source.reason ? sourceReason(source.reason) : "";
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
    // 已有会话：让用户选延续已有会话还是新开会话（新会话不会删掉旧会话）
    sessionChoiceTarget.value = item;
    return;
  }
  await proceedAdvance(item, "new");
}

async function onChooseSession(strategy: "resume" | "new") {
  const target = sessionChoiceTarget.value;
  sessionChoiceTarget.value = null;
  if (!target) return;
  if (strategy === "resume") {
    await runAdvance(target, "resume");
    return;
  }
  await proceedAdvance(target, "new");
}

/** 上游已离开允许状态：后端仍允许手动推进，先给一句轻确认（不取消会话、不自动完成） */
async function proceedAdvance(item: WorkItem, strategy: "resume" | "new") {
  if (isUpstreamInactive(item)) {
    pendingAdvanceStrategy.value = strategy;
    advanceConfirmTarget.value = item;
    return;
  }
  await runAdvance(item, strategy);
}

/** 轻确认标题：拿不到状态名时用通用说明，不编造状态 */
const advanceConfirmTitle = computed(() => {
  const status = advanceConfirmTarget.value ? upstreamStatusOf(advanceConfirmTarget.value) : null;
  return status
    ? t("workIntegration.upstream.confirmTitle", { status })
    : t("workIntegration.upstream.confirmTitleUnknown");
});

async function onConfirmAdvance() {
  const target = advanceConfirmTarget.value;
  advanceConfirmTarget.value = null;
  if (target) {
    await runAdvance(target, pendingAdvanceStrategy.value);
  }
}

async function runAdvance(item: WorkItem, strategy: "resume" | "new" = "resume") {
  const hadSession = Boolean(item.sessionId);
  const result = await store.advance(item.id, strategy);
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
  // 已有会话的推进（延续或新开）完成后切到目标会话；首次推进保持原行为不自动跳转
  if (result.ok && result.sessionId && hadSession) {
    await openSessionById(result.sessionId);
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

async function onPickWorkspace() {
  const picked = await window.vela?.agent.pickDirectory();
  if (picked) {
    await store.setSettings({ workspacePath: picked });
  }
}

async function onPickItemWorkspace(item: WorkItem) {
  const picked = await window.vela?.agent.pickDirectory();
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
const projectOptions = computed(() => {
  const options = [{ value: "", label: t("workIntegration.project.selectPlaceholder") }];
  const seen = new Set<string>();
  for (const project of projects.value) {
    const value = projectValueOf(project);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    options.push({ value, label: `${project.name}（${value}）` });
  }
  const value = settings.value?.projectKey;
  if (value && !seen.has(value)) {
    options.push({ value, label: `${settings.value?.projectName || value}（${value}）` });
  }
  return options;
});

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
  const picked = await window.vela?.agent.pickDirectory();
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


function onDraftEnabled(enabled: boolean) {
  if (linkDraft.value) {
    linkDraft.value.enabled = enabled;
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

function onDocEnabled(source: WorkLinkSource, enabled: boolean) {
  patchDocSource(source, { enabled });
}

/* ---------------- 整理用模型（只影响飞书任务的整理请求） ----------------
 * 默认跟随全局默认补全模型；指定模型只存 providerId + modelId，密钥与 baseUrl 仍由供应商配置提供。
 * 选项数据复用 models store 的已启用模型（与设置页「阶段模型」同一份来源），不另建通道。
 */
const modelsStore = useModelsStore();
const extractMode = ref<"global" | "custom">("global");
const extractSelected = ref("");
const extractSaving = ref(false);
const extractTesting = ref(false);
const extractTestResult = ref<{
  ok: boolean;
  error?: string;
  provider: string;
  model: string;
} | null>(null);

/** 用 JSON 数组编码供应商和模型，避免模型 id 里的 `/` 被当分隔符 */
function extractModelKey(selection: WorkExtractModelSelection): string {
  return JSON.stringify([selection.providerId, selection.modelId]);
}

function parseExtractModelKey(key: string): WorkExtractModelSelection | null {
  if (!key) {
    return null;
  }
  try {
    const parsed = JSON.parse(key) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) {
      return null;
    }
    const [providerId, modelId] = parsed as [unknown, unknown];
    if (typeof providerId !== "string" || typeof modelId !== "string") {
      return null;
    }
    return providerId && modelId ? { providerId, modelId } : null;
  } catch {
    return null;
  }
}

const savedExtractModel = computed<WorkExtractModelSelection | null>(
  () => settings.value?.extractModel ?? null,
);

const extractModelOptions = computed(() =>
  modelsStore.enabledModels.map(({ provider, model }) => ({
    key: extractModelKey({ providerId: provider.id, modelId: model.id }),
    label: `${provider.name} / ${model.name}`,
  })),
);

/** 已保存但不在当前列表里（模型被删/停用）：保留原值显示，不静默丢配置 */
const extractOptions = computed(() => {
  const options = [
    { value: "", label: t("workIntegration.extractModel.selectPlaceholder") },
    ...extractModelOptions.value.map(({ key, label }) => ({ value: key, label })),
  ];
  const saved = savedExtractModel.value;
  if (saved && !options.some(option => option.value === extractModelKey(saved))) {
    options.push({ value: extractModelKey(saved), label: `${saved.providerId} / ${saved.modelId}` });
  }
  return options;
});

const extractCandidate = computed(() =>
  extractMode.value === "custom" ? parseExtractModelKey(extractSelected.value) : null,
);

/** 与已保存值比较：没改动就不允许提交，避免每次点击都写一遍同样的设置 */
const extractDirty = computed(() => {
  if (extractMode.value === "global") {
    return savedExtractModel.value !== null;
  }
  const candidate = extractCandidate.value;
  if (!candidate) {
    return false;
  }
  const saved = savedExtractModel.value;
  return !saved || saved.providerId !== candidate.providerId || saved.modelId !== candidate.modelId;
});

const canSaveExtractModel = computed(
  () => !extractSaving.value && extractDirty.value && (extractMode.value === "global" || !!extractCandidate.value),
);

const canExtractTestModel = computed(
  () => !extractTesting.value && (extractMode.value === "global" || !!extractCandidate.value),
);

/** 输入跟随已保存值：外部改动（换账号 / 别人改了设置）后不会被旧草稿覆盖 */
watch(
  savedExtractModel,
  (next) => {
    extractMode.value = next ? "custom" : "global";
    extractSelected.value = next ? extractModelKey(next) : "";
    extractTestResult.value = null;
  },
  { immediate: true },
);

function onExtractMode(next: string | number) {
  if (next !== "global" && next !== "custom") return;
  extractMode.value = next;
  // 换选项后旧的测试结论不再对应，直接清掉，避免把别处的成功当成当前可用
  extractTestResult.value = null;
}

// 换了模型后旧结论同样不再对应当前选择，清掉避免误读
watch(extractSelected, () => {
  extractTestResult.value = null;
});

async function onSaveExtractModel() {
  if (!canSaveExtractModel.value) {
    return;
  }
  const candidate = extractMode.value === "custom" ? extractCandidate.value : null;
  if (extractMode.value === "custom" && !candidate) {
    return;
  }
  extractSaving.value = true;
  extractTestResult.value = null;
  try {
    await store.setSettings({ extractModel: candidate });
  } finally {
    extractSaving.value = false;
  }
}

/** 失败原因码 → 文案键；只做分类，不展示上游原文 */
const EXTRACT_TEST_ERROR_KEYS: Record<string, string> = {
  timeout: "timeout",
  http_502: "http502",
  http_401: "credentials",
  http_403: "credentials",
  invalid_input: "invalidInput",
};

function extractTestKey(result: { ok: boolean; error?: string }): string {
  if (result.ok) {
    return "ok";
  }
  return EXTRACT_TEST_ERROR_KEYS[result.error ?? ""] ?? "unknown";
}

const extractTestText = computed(() => {
  const result = extractTestResult.value;
  if (!result) {
    return "";
  }
  const key = extractTestKey(result);
  if (key === "ok") {
    return t("workIntegration.extractModel.testResult.ok", { provider: result.provider, model: result.model });
  }
  return t(`workIntegration.extractModel.testResult.${key}`);
});

const extractTestTone = computed(() => {
  const result = extractTestResult.value;
  if (!result) {
    return "";
  }
  if (result.ok) {
    return "text-[var(--color-ok)]";
  }
  return result.error === "invalid_input" ? "text-[var(--color-accent-2)]" : "text-[var(--color-del)]";
});

async function onTestExtractModel() {
  if (!canExtractTestModel.value) {
    return;
  }
  extractTesting.value = true;
  extractTestResult.value = null;
  try {
    // 跟随全局默认时不传参数（由 main 侧测已保存值 / 全局默认），指定模型时测当前候选
    const result = await store.checkExtractModel(extractCandidate.value ?? undefined);
    extractTestResult.value = result ?? null;
  } finally {
    extractTesting.value = false;
  }
}

/**
 * 设置页打开时确保模型目录已加载（App 启动通常已拉过，这里只在为空时补一次）。
 * 通道缺失（老版本 preload）时直接跳过，不让整页报错。
 */
function ensureModelCatalog() {
  if (!window.vela?.models || modelsStore.providers.length || modelsStore.loading) {
    return;
  }
  void modelsStore.refresh();
}

// 打开设置页时补一次模型目录（App 启动通常已拉过；单独 watch 是因为这里才拿到 modelsStore）
watch(
  tab,
  (next) => {
    if (next === "settings") {
      ensureModelCatalog();
    }
  },
  { immediate: true },
);

onMounted(async () => {
  unsubscribe = store.subscribe();
  await store.refresh();
});

onBeforeUnmount(() => {
  unsubscribe?.();
});
</script>

<template>
  <section class="resource-page">
    <!-- 页头：身份 + 立即收集 -->
    <header class="resource-heading">
      <div class="resource-identity">
        <FeishuLogo class="mt-0.5 size-[28px] shrink-0" />
        <div class="min-w-0 flex-1">
          <h1 class="font-semibold text-[var(--color-txt-strong)]">
            {{ t("workIntegration.title") }}
          </h1>
          <p class="resource-subtitle">{{ t("workIntegration.subtitle") }}</p>
          <p class="mt-0.5 text-[12px] text-[var(--color-dim)]">{{ identityText }}</p>
        </div>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <Button variant="outline" size="sm" :disabled="!canCollect" @click="onRunNow">
          {{ collecting ? t("workIntegration.actions.running") : t("workIntegration.actions.runNow") }}
        </Button>
      </div>
    </header>

    <nav :aria-label="t('workIntegration.title')" class="resource-inset flex flex-none flex-wrap items-center gap-1 border-b border-[var(--color-line-soft)] py-2">
      <Button
        v-for="key in (['items', 'memory', 'runs', 'settings'] as const)"
        :key="key"
        variant="ghost"
        size="sm"
        :data-tab="key"
        :aria-pressed="tab === key"
        :class="tab === key ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]' : 'text-[var(--color-mut)]'"
        @click="tab = key"
      >
        {{ t(`workIntegration.tabs.${key}`) }}
      </Button>
    </nav>

    <!-- 飞书结构化类型页签：全部 / 需求 / 缺陷 / 任务 -->
    <nav
      v-if="tab === 'items'"
      :aria-label="t('workIntegration.tabs.items')"
      class="flex flex-none flex-wrap items-center gap-1 border-b border-[var(--color-line-soft)] resource-inset py-1.5"
    >
      <Button
        v-for="value in WORK_PROJECT_KIND_TABS"
        :key="value"
        variant="ghost"
        size="xs"
        :data-project-kind-filter="value"
        :aria-pressed="projectKind === value"
        :class="
          projectKind === value
            ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
            : 'text-[var(--color-mut)]'
        "
        @click="store.setProjectKind(value)"
      >
        {{ t(`workIntegration.projectKindTab.${value}`) }}
      </Button>
      <span class="flex-1" />
      <Button
        v-for="value in WORK_ITEM_TABS"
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
    </nav>

    <!-- 时间范围：三种口径 + 快捷范围 + 自定义起止日期 + 清除 -->
    <nav
      v-if="tab === 'items'"
      :aria-label="t('workIntegration.dateFilter.label')"
      class="flex flex-none flex-wrap items-center gap-1.5 border-b border-[var(--color-line-soft)] resource-inset py-1.5"
    >
      <FieldSelect
        data-date-field
        class="h-7 w-[170px]"
        :aria-label="t('workIntegration.dateFilter.fieldLabel')"
        :model-value="dateField"
        :options="dateFieldOptions"
        @update:model-value="onSelectDateField"
      />
      <Button
        v-for="value in RANGES"
        :key="value"
        variant="ghost"
        size="xs"
        :data-range="value"
        :aria-pressed="range === value"
        :class="range === value ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]' : 'text-[var(--color-mut)]'"
        @click="store.setRange(value)"
      >
        {{ t(`workIntegration.range.${value}`) }}
      </Button>
      <Input
        v-model="customStart"
        data-date-from
        type="date"
        class="h-7 w-[132px]"
        :aria-label="t('workIntegration.dateFilter.from')"
      />
      <span class="text-[11px] text-[var(--color-dim)]">–</span>
      <Input
        v-model="customEnd"
        data-date-to
        type="date"
        class="h-7 w-[132px]"
        :aria-label="t('workIntegration.dateFilter.to')"
      />
      <Button
        variant="outline"
        size="xs"
        data-date-apply
        :disabled="!customStart || !customEnd"
        @click="applyCustomRange"
      >
        {{ t("workIntegration.dateFilter.apply") }}
      </Button>
      <Button variant="ghost" size="xs" data-date-clear @click="clearTimeFilter">
        {{ t("workIntegration.dateFilter.clear") }}
      </Button>
    </nav>
    <p
      v-if="tab === 'items' && dateRangeError"
      role="alert"
      data-date-error
      class="flex-none resource-inset pt-1 text-[12px] text-[var(--color-del)]"
    >
      {{ t(`workIntegration.dateFilter.${dateRangeError}`, dateRangeError) }}
    </p>

    <p role="alert" v-if="error" class="max-h-20 flex-none overflow-y-auto resource-inset pt-2 text-[12px] text-[var(--color-del)]">
      {{ t(`workIntegration.runs.errors.${error}`, error) }}
    </p>
    <p role="alert" v-if="advanceError" class="max-h-20 flex-none overflow-y-auto resource-inset pt-2 text-[12px] text-[var(--color-del)]">
      {{ advanceError }}
    </p>
    <!-- 材料缺口不阻断推进，只说明缺了什么（缺文档 / 无权限） -->
    <p v-if="advanceNotice" data-advance-gaps class="max-h-20 flex-none overflow-y-auto resource-inset pt-2 text-[12px] text-[var(--color-accent-2)]">
      {{ advanceNotice }}
    </p>

    <div class="min-h-0 flex-1 resource-scroll overflow-y-auto">
      <!-- 任务 -->
      <div v-if="tab === 'items'" class="flex flex-col gap-2">
        <div v-if="!items.length" class="flex flex-col items-center gap-2 py-10">
          <p class="text-center text-[13px] text-[var(--color-mut)]">
            {{ runs.length ? t("workIntegration.item.emptyRange") : t("workIntegration.item.emptyAll") }}
          </p>
          <!-- 未配置项目空间时收集整批失败（project_not_configured），空态直接给出路 -->
          <template v-if="!settings?.projectKey">
            <p data-project-missing class="text-center text-[12px] text-[var(--color-accent-2)]">
              {{ t("workIntegration.item.projectMissing") }}
            </p>
            <Button variant="outline" size="sm" data-action="go-settings" @click="tab = 'settings'">
              {{ t("workIntegration.item.goSettings") }}
            </Button>
          </template>
        </div>

        <!-- 按飞书结构化类型页签展示；不再按日常/代码分组 -->
        <WorkItemCard
          v-for="item in items"
          :key="item.id"
          :item="item"
          :dev-version="versionOf(item)"
          @advance="onAdvance(item)"
          @choose-dir="onPickItemWorkspace(item)"
          @delete="onAskDelete(item)"
        />
        <div v-if="nextCursor" class="flex justify-center py-2">
          <Button variant="outline" size="sm" data-load-more :disabled="itemsLoading" @click="store.loadMore()">
            {{ t("workIntegration.item.loadMore") }}
          </Button>
        </div>
      </div>

      <!-- 记忆 -->
      <div v-else-if="tab === 'memory'" data-panel="memory" class="flex max-w-[720px] flex-col gap-4">
        <!-- 自动仓库记忆：仓库事实 + 工单关联（只读扫描） -->
        <section data-repo-memory class="flex flex-col gap-2 rounded-[var(--radius-md)] border border-[var(--color-line-soft)] p-3">
          <div class="flex flex-wrap items-center gap-2">
            <p class="text-[13px] font-medium text-[var(--color-txt-strong)]">{{ t("workIntegration.memory.repoTitle") }}</p>
            <Tag size="compact" variant="secondary" class="border border-[var(--color-line)] text-[var(--color-mut)]">
              {{ t(`workIntegration.memory.repoScanState.${repositories.scan.state}`) }}
            </Tag>
            <span class="flex-1" />
            <Button
              variant="outline"
              size="sm"
              data-repo-refresh
              :disabled="repoBusy"
              @click="onRefreshRepositories"
            >
              {{ repoBusy ? t("workIntegration.memory.repoScanning") : t("workIntegration.memory.repoRefresh") }}
            </Button>
          </div>
          <p class="text-[12px] text-[var(--color-dim)]">{{ t("workIntegration.memory.repoHint") }}</p>
          <p v-if="!repositories.repositories.length" class="py-3 text-center text-[12px] text-[var(--color-mut)]">
            {{ t("workIntegration.memory.repoEmpty") }}
          </p>
          <article
            v-for="repo in repositories.repositories"
            :key="repo.id"
            :data-repo-id="repo.id"
            :data-repo-ignored="repo.ignored ? 'true' : 'false'"
            class="flex flex-col gap-1.5 rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] p-2.5"
          >
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-[family-name:var(--font-mono)] text-[12px] text-[var(--color-txt-strong)]">{{ repo.relativePath }}</span>
              <Tag v-if="repo.ignored" size="compact" variant="secondary" class="border border-[var(--color-line)] text-[var(--color-mut)]">
                {{ t("workIntegration.memory.repoIgnored") }}
              </Tag>
              <Tag v-if="!repo.available" size="compact" variant="secondary" class="border border-[var(--color-line)] text-[var(--color-mut)]">
                {{ t("workIntegration.memory.repoUnavailable") }}
              </Tag>
              <span class="flex-1" />
              <Button variant="ghost" size="xs" data-repo-ignore @click="onToggleRepoIgnored(repo)">
                {{ repo.ignored ? t("workIntegration.memory.repoUnignore") : t("workIntegration.memory.repoIgnore") }}
              </Button>
            </div>
            <p class="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[var(--color-mut)]">
              <span>{{ t("workIntegration.memory.repoBranch") }}: {{ repo.branch ?? "—" }}</span>
              <span>{{ t("workIntegration.memory.repoHead") }}: {{ repo.head ?? "—" }}</span>
              <span>{{ t("workIntegration.memory.repoTag") }}: {{ repo.tag ?? "—" }}</span>
              <span>{{ t("workIntegration.memory.repoLastCommit") }}: {{ formatPlanDay(repo.lastCommitAt) }}</span>
            </p>
            <div class="flex flex-col gap-1">
              <p class="text-[11px] text-[var(--color-dim)]">{{ t("workIntegration.memory.repoLinkedItems") }}</p>
              <p v-if="!linksOfRepo(repo.id).length" class="text-[11px] text-[var(--color-mut)]">
                {{ t("workIntegration.memory.repoNoItems") }}
              </p>
              <div
                v-for="link in linksOfRepo(repo.id)"
                :key="link.itemId"
                :data-repo-link="link.itemId"
                class="flex flex-wrap items-center gap-2 text-[11px] text-[var(--color-mut)]"
              >
                <span class="truncate text-[var(--color-txt-strong)]">{{ link.title }}</span>
                <span>{{ t("workIntegration.memory.repoBasis." + link.basis) }}</span>
                <span>计划版本: {{ link.planVersion ?? "—" }}</span>
                <span>排期: {{ formatPlanDay(link.planStartAt) }} ~ {{ formatPlanDay(link.planEndAt) }}</span>
                <span class="flex-1" />
                <Button variant="ghost" size="xs" data-repo-unlink @click="onUnlinkRepository(repo.id, link.itemId)">
                  {{ t("workIntegration.memory.repoUnlink") }}
                </Button>
              </div>
              <div class="flex flex-wrap items-center gap-1.5">
                <FieldSelect
                  class="h-6 w-[220px]"
                  :model-value="repoLinkChoice[repo.id] ?? ''"
                  :options="[
                    { value: '', label: t('workIntegration.memory.repoManual') },
                    ...unlinkedItemsOf(repo.id).map((item) => ({ value: item.id, label: item.title })),
                  ]"
                  @update:model-value="(value) => (repoLinkChoice[repo.id] = String(value ?? ''))"
                />
                <Button
                  variant="outline"
                  size="xs"
                  data-repo-link-action
                  :disabled="!repoLinkChoice[repo.id]"
                  @click="onLinkRepository(repo.id)"
                >
                  {{ t("workIntegration.memory.repoManual") }}
                </Button>
              </div>
            </div>
          </article>
        </section>
        <div class="flex flex-col gap-1">
          <p class="text-[12px] text-[var(--color-mut)]">{{ t("workIntegration.memory.hint") }}</p>
          <p class="text-[12px] text-[var(--color-dim)]">{{ t("workIntegration.memory.matchHint") }}</p>
        </div>

        <section class="flex flex-col gap-2 rounded-[var(--radius-md)] border border-[var(--color-line-soft)] p-3">
          <p class="text-[13px] font-medium text-[var(--color-txt-strong)]">
            {{ memoryDraft.id ? t("workIntegration.memory.editTitle") : t("workIntegration.memory.addTitle") }}
          </p>
          <div class="grid grid-cols-[repeat(auto-fit,minmax(min(100%,280px),1fr))] gap-2">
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
              <Checkbox v-model="memoryDraft.enabled" data-memory-field="enabled" />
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
              <Tag
            size="compact"
            variant="secondary"
                :class="
                  entry.enabled
                    ? 'bg-[var(--color-side-hover)] text-[var(--color-ok)]'
                    : 'bg-[var(--color-side-hover)] text-[var(--color-mut)]'
                "
              >
                {{ entry.enabled ? t("workIntegration.memory.enabled") : t("workIntegration.memory.disabled") }}
              </Tag>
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
            {{ t("workIntegration.runs.created", { n: run.itemsNew }) }}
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
              <!-- 历史记录里可能出现旧的已停用来源（skipped + source_disabled） -->
              <span class="text-[var(--color-mut)]">
                {{ source.label || t(`workIntegration.runs.sources.${source.id}`) }}
              </span>
              <span
                v-if="source.status === 'skipped' && source.reason === WORK_SOURCE_DISABLED_REASON"
                data-source-disabled
                class="text-[var(--color-mut)]"
              >
                {{ t("workIntegration.runs.sourceStatus.disabled") }}
              </span>
              <template v-else>
                <span :class="sourceTone(source.status)">
                  {{
                    source.status === "ok"
                      ? t("workIntegration.runs.sourceStatus.ok", { n: source.count })
                      : t(`workIntegration.runs.sourceStatus.${source.status}`)
                  }}
                </span>
                <span v-if="source.reason" class="text-[var(--color-dim)]">{{ sourceReasonText(source) }}</span>
              </template>
            </li>
          </ul>
          <p v-if="run.error" class="mt-1 text-[var(--color-del)]">
            {{ t(`workIntegration.runs.errors.${run.error}`, run.error) }}
          </p>
        </article>
      </div>

      <!-- 设置 -->
      <div v-else class="flex max-w-[720px] flex-col gap-5">
        <section data-settings="schedule" class="flex flex-col gap-2">
          <label class="flex items-center gap-2 text-[13px] text-[var(--color-txt)]">
            <Checkbox
              :model-value="settings?.enabled"
              @update:model-value="store.setSettings({ enabled: $event === true })"
            />
            {{ t("workIntegration.settings.enabled") }}
          </label>
          <p class="text-[13px] font-medium text-[var(--color-txt-strong)]">
            {{ t("workIntegration.settings.schedule.title") }}
          </p>
          <!-- 查询时段状态：时段外不调用模型；停查期间的积压会分段补收 -->
          <p
            v-if="scheduleStatus"
            :data-schedule-window="scheduleStatus.inWindow ? 'inside' : 'outside'"
            class="text-[12px]"
            :class="scheduleStatus.inWindow ? 'text-[var(--color-ok)]' : 'text-[var(--color-accent-2)]'"
          >
            {{ scheduleWindowText }}
          </p>
          <p v-if="scheduleStatus?.catchingUp" data-schedule-catchup class="text-[12px] text-[var(--color-accent-2)]">
            {{ t("workIntegration.settings.schedule.status.catchingUp") }}
          </p>
          <p v-if="coveredUntilText" data-covered-until class="text-[12px] text-[var(--color-mut)]">
            {{ coveredUntilText }}
          </p>
          <!-- 受限说明（不是报错）：例如年度法定日期数据未覆盖时自动收集被暂停 -->
          <p v-if="scheduleNote" data-schedule-note class="text-[12px] text-[var(--color-accent-2)]">
            {{ scheduleNote }}
          </p>

          <div class="flex flex-wrap items-center gap-2 text-[12px] text-[var(--color-mut)]">
            <span>{{ t("workIntegration.settings.schedule.frequency") }}</span>
            <FieldSelect
              size="sm"
              data-schedule-field="frequency"
              :aria-label="t('workIntegration.settings.schedule.frequency')"
              :model-value="scheduleDraft.frequency"
              :options="frequencyOptions"
              @update:model-value="onScheduleFrequency"
            />
          </div>

          <!-- 每周选星期几（周一=1）；每月选几号（短月按月末执行） -->
          <div v-if="scheduleDraft.frequency === 'weekly'" data-schedule-weekdays class="flex flex-col gap-1">
            <span class="text-[12px] text-[var(--color-mut)]">
              {{ t("workIntegration.settings.schedule.weekdays") }}
            </span>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--color-txt)]">
              <label v-for="day in SCHEDULE_WEEKDAYS" :key="day" class="flex items-center gap-1.5">
                <Checkbox
                  :data-schedule-weekday="day"
                  :model-value="scheduleDraft.weekdays.includes(day)"
                  @update:model-value="onToggleWeekday(day, $event === true)"
                />
                {{ t(`workIntegration.settings.schedule.weekdayNames.${day}`) }}
              </label>
            </div>
            <p class="text-[12px] text-[var(--color-dim)]">
              {{ t("workIntegration.settings.schedule.weekdaysHint") }}
            </p>
          </div>
          <div v-if="scheduleDraft.frequency === 'monthly'" data-schedule-monthdays class="flex flex-col gap-1">
            <span class="text-[12px] text-[var(--color-mut)]">
              {{ t("workIntegration.settings.schedule.monthDays") }}
            </span>
            <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-[var(--color-txt)]">
              <label v-for="day in SCHEDULE_MONTH_DAYS" :key="day" class="flex items-center gap-1">
                <Checkbox
                  :data-schedule-monthday="day"
                  :model-value="scheduleDraft.monthDays.includes(day)"
                  @update:model-value="onToggleMonthDay(day, $event === true)"
                />
                {{ day }}
              </label>
            </div>
            <p class="text-[12px] text-[var(--color-dim)]">
              {{ t("workIntegration.settings.schedule.monthDaysHint") }}
            </p>
          </div>

          <div class="flex flex-wrap items-center gap-2 text-[12px] text-[var(--color-mut)]">
            <span>{{ t("workIntegration.settings.schedule.interval") }}</span>
            <FieldSelect
              size="sm"
              data-schedule-field="interval"
              :aria-label="t('workIntegration.settings.schedule.interval')"
              :model-value="scheduleDraft.intervalMinutes"
              :options="intervalOptions"
              @update:model-value="onScheduleInterval"
            />
            <span>{{ t("workIntegration.settings.schedule.intervalHint") }}</span>
          </div>

          <div class="flex flex-wrap items-center gap-2 text-[12px] text-[var(--color-mut)]">
            <span>{{ t("workIntegration.settings.schedule.start") }}</span>
            <div data-schedule-field="start" class="w-24">
              <TimePicker
                :aria-label="t('workIntegration.settings.schedule.start')"
                :model-value="scheduleDraft.startTime"
                @update:model-value="onScheduleTime('startTime', $event)"
              />
            </div>
            <span>{{ t("workIntegration.settings.schedule.end") }}</span>
            <div data-schedule-field="end" class="w-24">
              <TimePicker
                :aria-label="t('workIntegration.settings.schedule.end')"
                :model-value="scheduleDraft.endTime"
                @update:model-value="onScheduleTime('endTime', $event)"
              />
            </div>
            <Button
              size="sm"
              variant="outline"
              data-action="save-schedule"
              :disabled="!canSaveSchedule"
              @click="onSaveSchedule"
            >
              {{ t("workIntegration.actions.save") }}
            </Button>
          </div>
          <p class="text-[12px] text-[var(--color-dim)]">
            {{ t("workIntegration.settings.schedule.timeHint") }}
          </p>
          <p class="text-[12px] text-[var(--color-mut)]">
            {{ t("workIntegration.settings.schedule.catchupHint") }}
          </p>
          <p v-if="scheduleErrorText" data-schedule-error class="text-[12px] text-[var(--color-del)]">
            {{ scheduleErrorText }}
          </p>
        </section>

        <section class="flex flex-col gap-2">
          <label class="flex items-center gap-2 text-[13px] text-[var(--color-txt)]">
            <Checkbox
              :model-value="settings?.autoAdvance"
              :disabled="!settings?.workspacePath"
              @update:model-value="store.setSettings({ autoAdvance: $event === true })"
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
            <FieldSelect
              v-if="projectMode === 'select'"
              v-model="projectSelected"
              data-project-select
              size="sm"
              class="min-w-[240px] flex-1"
              :aria-label="t('workIntegration.project.title')"
              :options="projectOptions"
            />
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

        <!-- 飞书文档参考材料：只作推进时的参考，不再按间隔扫描 -->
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
                <Checkbox
                  data-link-field="enabled"
                  :model-value="link.enabled"
                  @update:model-value="onDocEnabled(link, $event === true)"
                />
                {{ t("workIntegration.links.enabled") }}
              </label>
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
                <Checkbox
                  data-link-draft-field="enabled"
                  :model-value="linkDraft.enabled"
                  @update:model-value="onDraftEnabled($event === true)"
                />
                {{ t("workIntegration.links.enabled") }}
              </label>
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

        <!-- 整理用模型：只影响飞书任务的整理请求，默认跟随全局默认模型 -->
        <section data-settings="extract-model" class="flex flex-col gap-2">
          <p class="text-[13px] text-[var(--color-txt)]">{{ t("workIntegration.extractModel.title") }}</p>
          <Tabs :model-value="extractMode" @update:model-value="onExtractMode">
            <TabsList :aria-label="t('workIntegration.extractModel.title')">
              <TabsTrigger value="global" data-extract-model-mode="global">
                {{ t("workIntegration.extractModel.followGlobal") }}
              </TabsTrigger>
              <TabsTrigger value="custom" data-extract-model-mode="custom">
                {{ t("workIntegration.extractModel.custom") }}
              </TabsTrigger>
            </TabsList>
            <TabsContent value="global" class="pt-2 text-[12px] text-[var(--color-mut)]">
              {{ t("workIntegration.extractModel.hint") }}
            </TabsContent>
            <TabsContent value="custom" class="pt-2">
              <FieldSelect
                v-model="extractSelected"
                data-extract-model-select
                size="sm"
                class="w-full"
                :aria-label="t('workIntegration.extractModel.custom')"
                :options="extractOptions"
              />
            </TabsContent>
          </Tabs>
          <div class="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              data-action="save-extract-model"
              :disabled="!canSaveExtractModel"
              @click="onSaveExtractModel"
            >
              {{ t("workIntegration.actions.save") }}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-action="test-extract-model"
              :disabled="!canExtractTestModel"
              @click="onTestExtractModel"
            >
              {{ extractTesting ? t("workIntegration.extractModel.testing") : t("workIntegration.extractModel.test") }}
            </Button>
          </div>
          <p
            v-if="extractMode === 'custom' && !extractModelOptions.length"
            data-extract-model-empty
            class="text-[12px] text-[var(--color-mut)]"
          >
            {{ t("workIntegration.extractModel.empty") }}
          </p>
          <!-- 结论只给分类文案与目标标识，不显示提示词与响应正文 -->
          <p
            v-if="extractTestResult"
            :data-extract-model-test="extractTestKey(extractTestResult)"
            class="text-[12px]"
            :class="extractTestTone"
          >
            {{ extractTestText }}
          </p>
        </section>

        <p class="text-[12px] text-[var(--color-dim)]">{{ t("workIntegration.settings.privacy") }}</p>
      </div>
    </div>

    <!-- 已有执行会话：选择延续已有会话还是新开会话 -->
    <Dialog :open="!!sessionChoiceTarget" @update:open="(next) => !next && (sessionChoiceTarget = null)">
      <DialogContent
        data-session-choice
        class="w-[min(420px,calc(100vw-48px))] gap-1.5 border border-[var(--color-line)] bg-[var(--color-popover)] p-4 shadow-[var(--shadow-pop)]"
        :show-close-button="false"
      >
        <DialogTitle class="m-0 text-[14px] font-semibold text-[var(--color-txt-strong)]">
          {{ t("workIntegration.sessionChoice.title") }}
        </DialogTitle>
        <DialogDescription class="m-0 truncate text-[12px] text-[var(--color-mut)]">
          {{ sessionChoiceTarget?.title }}
        </DialogDescription>
        <p class="m-0 text-[12px] text-[var(--color-mut)]">{{ t("workIntegration.sessionChoice.hint") }}</p>
        <div class="mt-2 flex flex-wrap justify-end gap-1.5">
          <Button variant="ghost" size="sm" data-action="session-choice-cancel" @click="sessionChoiceTarget = null">
            {{ t("workIntegration.actions.cancel") }}
          </Button>
          <Button variant="outline" size="sm" data-action="advance-new-session" @click="onChooseSession('new')">
            {{ t("workIntegration.sessionChoice.new") }}
          </Button>
          <Button size="sm" data-action="advance-resume-session" @click="onChooseSession('resume')">
            {{ t("workIntegration.sessionChoice.resume") }}
          </Button>
        </div>
      </DialogContent>
    </Dialog>

    <!-- 上游已离开允许状态时的轻确认：手动推进仍可用，只是先说清上游状态 -->
    <Dialog :open="!!advanceConfirmTarget" @update:open="(next) => !next && (advanceConfirmTarget = null)">
      <DialogContent
        data-advance-confirm
        class="w-[min(420px,calc(100vw-48px))] gap-1.5 border border-[var(--color-line)] bg-[var(--color-popover)] p-4 shadow-[var(--shadow-pop)]"
        :show-close-button="false"
      >
        <DialogTitle class="m-0 text-[14px] font-semibold text-[var(--color-txt-strong)]">
          {{ advanceConfirmTitle }}
        </DialogTitle>
        <DialogDescription class="m-0 truncate text-[12px] text-[var(--color-mut)]">
          {{ advanceConfirmTarget?.title }}
        </DialogDescription>
        <p class="m-0 text-[12px] text-[var(--color-mut)]">{{ t("workIntegration.upstream.confirmHint") }}</p>
        <div class="mt-2 flex justify-end gap-1.5">
          <Button variant="ghost" size="sm" data-action="advance-cancel" @click="advanceConfirmTarget = null">
            {{ t("workIntegration.actions.cancel") }}
          </Button>
          <Button variant="outline" size="sm" data-action="advance-confirm" @click="onConfirmAdvance">
            {{ t("workIntegration.upstream.confirm") }}
          </Button>
        </div>
      </DialogContent>
    </Dialog>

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
