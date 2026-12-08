<script setup lang="ts">
import type { RemoteWorkAutoAdvance, RemoteWorkMemoryList } from "@zen/shared";
import { IconChevronRight as ChevronRight, IconRefresh as RefreshCw } from "@tabler/icons-vue";
import { computed, shallowRef, useTemplateRef, watch } from "vue";

import { Button } from "@/components/ui/button";
import { remoteCopy } from "./copy";
import RemoteWorkMemory from "./RemoteWorkMemory.vue";
import type {
  RemotePlanState,
  RemoteTaskDetail,
  RemoteTaskSummary,
  RemoteWorkFilter,
  RemoteWorkItem,
  RemoteWorkItemDetailView,
  RemoteWorkMemoryInput,
} from "./useRemote";

/**
 * 任务页：列表与详情都只渲染中继（最终来自桌面）返回的结果。
 * 普通任务：只读设备能看计划状态，但不出现启动/验收入口；操作门禁始终以服务端 409 原文为准。
 * 飞书收集：可写设备能在详情里完成 / 纠正分类 / 删除，并在同层切到「记忆」子页；只读设备只给说明。
 */
const props = defineProps<{
  tasks: RemoteTaskSummary[];
  detail: RemoteTaskDetail | null;
  selectedId: string | null;
  loading: boolean;
  busy: boolean;
  error: string;
  online: boolean;
  readOnly: boolean;
  /** 桌面档位还没同步到：只读提示要说「未同步完成」而不是「确实是只读」。 */
  accessUnknown?: boolean;
  workItems: RemoteWorkItem[];
  workDetail: RemoteWorkItemDetailView | null;
  workSelectedId: string | null;
  workLoading: boolean;
  workMoreLoading: boolean;
  workError: string;
  /** 中继错误码：区分「桌面飞书未登录」和普通读取失败。 */
  workErrorCode: string;
  workNextCursor: string | null;
  workAuto: RemoteWorkAutoAdvance | null;
  workFilter: RemoteWorkFilter;
  /** 操作后的普通提示（已完成 / 分类已更新 / 已删除）。 */
  workNotice: string;
  workBusy: boolean;
  workMemory: RemoteWorkMemoryList | null;
  workMemoryLoading: boolean;
  workMemoryBusy: boolean;
  workMemoryError: string;
  workMemorySaved: number;
  /** 关联会话在本机列表里可见；不可见时不给跳转按钮，只给说明。 */
  workSessionAvailable: boolean;
}>();

const emit = defineEmits<{
  refresh: [];
  open: [id: string];
  back: [];
  start: [id: string];
  accept: [id: string];
  "refresh-work": [];
  "load-more-work": [];
  "filter-work": [filter: RemoteWorkFilter];
  "open-work": [id: string];
  "back-work": [];
  "open-session": [id: string];
  "complete-work": [id: string];
  "set-work-kind": [id: string, kind: "code" | "daily"];
  "delete-work": [id: string];
  "refresh-memory": [];
  "save-memory": [input: RemoteWorkMemoryInput, done: (ok: boolean) => void];
  "remove-memory": [id: string];
}>();

const copy = remoteCopy.tasks;
const workCopy = copy.feishu;
/** 页内两段：普通任务 / 飞书收集。切换分类只改本地视图，不新增导航层级。 */
const mode = shallowRef<"tasks" | "feishu">("tasks");
/** 飞书收集里的两个子页：任务列表与项目记忆并列，不新增底部 Tab。 */
const feishuPage = shallowRef<"list" | "memory">("list");
const workFilters: RemoteWorkFilter[] = ["all", "advancing", "pending_confirm", "done"];
const deleteConfirm = shallowRef(false);
const detailTask = computed(() => props.detail?.task ?? null);
const planState = computed<RemotePlanState | null>(() => props.detail?.planState ?? null);
const awaitingAccept = computed(() => detailTask.value?.status === "awaiting_accept");
const actionLabel = computed(() => (awaitingAccept.value ? copy.accept : copy.start));
const actionBusyLabel = computed(() => (awaitingAccept.value ? copy.accepting : copy.starting));
/** 进入规划阶段：计划还没批准，不能显示成「已开始执行」。 */
const planning = computed(() => planState.value?.status === "pending" || planState.value?.status === "generating");

const workItem = computed(() => props.workDetail?.item ?? null);
const workSession = computed(() => props.workDetail?.session ?? null);
/** 列表空态按原因分流：未登录 / 读取失败 / 离线 / 确实没有。 */
const workEmptyTitle = computed(() => {
  if (props.workErrorCode === "lark_not_logged_in") return workCopy.notLoggedIn;
  if (props.workError) return workCopy.readFailed;
  if (!props.online) return workCopy.offline;
  return workCopy.empty;
});
const workEmptyHint = computed(() => {
  if (props.workErrorCode === "lark_not_logged_in") return workCopy.notLoggedInHint;
  // 读取失败的具体原因在上方提示条里，这里不重复
  if (props.workError || !props.online) return workEmptyTitle.value === workCopy.empty ? workCopy.emptyHint : "";
  return workCopy.emptyHint;
});
/** 飞书未登录是可解释状态，不用红色错误条重复提示。 */
const workAlert = computed(() => props.workError && props.workErrorCode !== "lark_not_logged_in" ? props.workError : "");
const autoLastRun = computed(() => {
  const auto = props.workAuto;
  if (!auto) return "";
  const run = auto.lastRun;
  if (!run) return workCopy.auto.neverRun;
  const time = timeText(run.at);
  return run.ok
    ? workCopy.auto.lastRun.replace("{time}", time).replace("{n}", String(run.itemsNew))
    : workCopy.auto.lastRunFailed.replace("{time}", time).replace("{code}", run.error || workCopy.auto.failed);
});
/** 对话/记忆子页的切换不改列表数据；详情只属于当前页。 */
const memoryEntries = computed(() => props.workMemory?.entries ?? []);
const memoryRoots = computed(() => props.workMemory?.roots ?? []);
const kindLabel = computed(() => kindText(workItem.value?.kind ?? null));
/** 待确认项必须说明原因：桌面没给原因码时退回状态本身，不空着。 */
const confirmReasonLabel = computed(() => reasonText(workItem.value));
/** 代码任务才给「查看会话」：日常任务没有推进会话，状态以列表为准。 */
const showSessionAction = computed(() => Boolean(workSession.value) && workItem.value?.kind !== "daily");

watch(() => props.workSelectedId, () => { deleteConfirm.value = false; });

function statusText(status: string) {
  return (copy.status as Record<string, string>)[status] ?? status;
}

function planText(state: RemotePlanState | null) {
  return state ? copy.plan[state.status] : "—";
}

function gateText(state: RemotePlanState | null) {
  const reason = state?.blockedReason;
  return reason ? copy.gate[reason] : "";
}

function workStatusText(status: string) {
  return (workCopy.status as Record<string, string>)[status] ?? status;
}

/** 未知会话状态必须显示「状态未同步」，不能落到「进行中」之类的默认文案。 */
function workSessionStateText(state: string | null | undefined) {
  const states = workCopy.sessionState as Record<string, string>;
  return (state ? states[state] : undefined) ?? workCopy.sessionState.unknown;
}

function workBlockedText(reason: string) {
  return (workCopy.blocked as Record<string, string>)[reason] ?? reason;
}

/**
 * 上游（飞书项目工单）徽标：只有桌面读到工单状态才显示。
 * 离开允许状态只换描边/文字色，不写成「完成」或「失败」；手机端没有推进动作。
 */
function upstreamBadgeText(status: string | null | undefined) {
  return status ? workCopy.upstream.badge.replace("{status}", status) : "";
}

function sourceKindText(kind: string) {
  return kind === "minutes" ? workCopy.sourceMinutes : workCopy.sourceChat;
}

function kindText(kind: string | null) {
  const kinds = workCopy.kinds as Record<string, string>;
  return (kind ? kinds[kind] : undefined) ?? workCopy.kinds.unclassified;
}

/** 待确认项显示具体原因；其它状态不显示原因文案。 */
function reasonText(item: { status: string; confirmReason: string | null } | null) {
  if (!item || item.status !== "pending_confirm") return "";
  const reasons = workCopy.confirmReason as Record<string, string>;
  return (item.confirmReason ? reasons[item.confirmReason] : undefined) ?? workCopy.status.pending_confirm;
}

function timeText(value?: number | null) {
  if (typeof value !== "number") return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function runAction() {
  const task = detailTask.value;
  if (!task || props.busy) return;
  if (awaitingAccept.value) emit("accept", task.id);
  else emit("start", task.id);
}

function switchMode(next: "tasks" | "feishu") {
  if (mode.value === next) return;
  mode.value = next;
  // 进入飞书收集才拉数据：普通任务页不看就不发请求。
  if (next === "feishu") emit("refresh-work");
}

function switchFeishuPage(next: "list" | "memory") {
  if (feishuPage.value === next) return;
  feishuPage.value = next;
  // 记忆条目只在打开记忆页时回读：列表页不必多发一次请求。
  if (next === "memory") emit("refresh-memory");
}

function completeWork() {
  const item = workItem.value;
  if (!item || props.workBusy) return;
  emit("complete-work", item.id);
}

function setKind(kind: "code" | "daily") {
  const item = workItem.value;
  if (!item || props.workBusy) return;
  emit("set-work-kind", item.id, kind);
}

function confirmDelete() {
  const item = workItem.value;
  if (!item || props.workBusy) return;
  emit("delete-work", item.id);
  deleteConfirm.value = false;
}

// 下拉刷新：只在列表顶部起手，松手超过阈值才发请求，避免滚动时误触。
const threshold = 56;
const scroller = useTemplateRef<HTMLElement>("scroller");
const pull = shallowRef(0);
let startY: number | null = null;

function atListTop() {
  return (scroller.value?.scrollTop ?? 0) === 0;
}

function onTouchStart(event: TouchEvent) {
  if (props.selectedId || props.workSelectedId || !atListTop()) return;
  startY = event.touches[0]?.clientY ?? null;
}

function onTouchMove(event: TouchEvent) {
  if (startY === null) return;
  const y = event.touches[0]?.clientY ?? startY;
  pull.value = Math.min(Math.max(y - startY, 0), 72);
}

function onTouchEnd() {
  const triggered = pull.value >= threshold;
  startY = null;
  pull.value = 0;
  if (!triggered || props.busy) return;
  if (mode.value === "feishu") {
    if (!props.workLoading) emit("refresh-work");
  } else if (!props.loading) emit("refresh");
}
</script>

<template>
  <!-- 列表：普通任务与飞书收集共用滚动容器与下拉刷新 -->
  <div
    v-if="!selectedId && !workSelectedId"
    ref="scroller"
    class="remote-tasks"
    :aria-label="mode === 'feishu' ? '飞书任务列表' : '任务列表'"
    @touchstart.passive="onTouchStart"
    @touchmove.passive="onTouchMove"
    @touchend="onTouchEnd"
    @touchcancel="onTouchEnd"
  >
    <div class="remote-pull" :style="{ height: `${pull}px` }" aria-hidden="true">
      <span v-if="pull > 0">{{ pull >= threshold ? copy.release : copy.pull }}</span>
    </div>

    <div class="remote-switch" role="group" aria-label="任务分类">
      <Button
        size="sm"
        class="remote-switch-item"
        :variant="mode === 'tasks' ? 'secondary' : 'ghost'"
        :aria-pressed="mode === 'tasks'"
        @click="switchMode('tasks')"
      >{{ copy.plainTab }}</Button>
      <Button
        size="sm"
        class="remote-switch-item"
        :variant="mode === 'feishu' ? 'secondary' : 'ghost'"
        :aria-pressed="mode === 'feishu'"
        @click="switchMode('feishu')"
      >{{ workCopy.tab }}</Button>
    </div>

    <template v-if="mode === 'tasks'">
      <div class="remote-context">
        <div class="remote-context-copy">
          <p class="remote-context-eyebrow">{{ copy.eyebrow }}</p>
          <h2 class="remote-context-title">{{ copy.listTitle }}</h2>
          <p class="remote-context-meta">{{ copy.count.replace("{n}", String(tasks.length)) }}</p>
        </div>
        <Button variant="ghost" size="icon-lg" :aria-label="copy.refresh" :disabled="loading || busy" @click="emit('refresh')">
          <RefreshCw aria-hidden="true" />
        </Button>
      </div>

      <p v-if="error" class="remote-tasks-error" role="alert">{{ error }}</p>

      <p v-if="loading && !tasks.length" class="remote-empty" role="status">{{ copy.loading }}</p>
      <div v-else-if="!tasks.length" class="remote-empty">
        <p class="remote-tasks-empty-title">{{ online ? copy.empty : copy.offline }}</p>
        <p v-if="online" class="remote-tasks-empty-hint">{{ copy.emptyHint }}</p>
      </div>
      <ul v-else class="remote-task-list">
        <li v-for="task in tasks" :key="task.id">
          <Button variant="ghost" class="remote-task" @click="emit('open', task.id)">
            <span class="remote-task-copy">
              <span class="remote-task-title">{{ task.title || copy.untitled }}</span>
              <span class="remote-task-meta">
                <span class="remote-task-status">{{ statusText(task.status) }}</span>
                <template v-if="timeText(task.updatedAt)">
                  <span aria-hidden="true">·</span>
                  <span class="remote-task-time">{{ timeText(task.updatedAt) }}</span>
                </template>
              </span>
            </span>
            <ChevronRight class="remote-task-chevron" aria-hidden="true" />
          </Button>
        </li>
      </ul>
    </template>

    <template v-else>
      <div class="remote-switch" role="group" aria-label="飞书收件箱视图">
        <Button
          size="sm"
          class="remote-switch-item"
          :variant="feishuPage === 'list' ? 'secondary' : 'ghost'"
          :aria-pressed="feishuPage === 'list'"
          @click="switchFeishuPage('list')"
        >{{ workCopy.listTab }}</Button>
        <Button
          size="sm"
          class="remote-switch-item"
          :variant="feishuPage === 'memory' ? 'secondary' : 'ghost'"
          :aria-pressed="feishuPage === 'memory'"
          @click="switchFeishuPage('memory')"
        >{{ workCopy.memoryTab }}</Button>
      </div>

      <RemoteWorkMemory
        v-if="feishuPage === 'memory'"
        :entries="memoryEntries"
        :roots="memoryRoots"
        :loading="workMemoryLoading"
        :busy="workMemoryBusy"
        :error="workMemoryError"
        :read-only="readOnly"
        :online="online"
        :saved="workMemorySaved"
        @refresh="emit('refresh-memory')"
        @save="(input, done) => emit('save-memory', input, done)"
        @remove="(id) => emit('remove-memory', id)"
      />

      <template v-else>
        <div class="remote-context">
          <div class="remote-context-copy">
            <p class="remote-context-eyebrow">{{ workCopy.eyebrow }}</p>
            <h2 class="remote-context-title">{{ workCopy.listTitle }}</h2>
            <p class="remote-context-meta">{{ workCopy.count.replace("{n}", String(workItems.length)) }}</p>
          </div>
          <Button variant="ghost" size="icon-lg" :aria-label="workCopy.refresh" :disabled="workLoading" @click="emit('refresh-work')">
            <RefreshCw aria-hidden="true" />
          </Button>
        </div>

        <section v-if="workAuto" class="remote-work-auto" aria-label="自动化概况">
          <p class="remote-work-auto-title">{{ workCopy.auto.title }}</p>
          <p class="remote-work-auto-line">
            {{ workAuto.autoAdvance ? workCopy.auto.on : workCopy.auto.off }}
            <span aria-hidden="true">·</span>
            {{ workAuto.hasWorkspace ? workCopy.auto.workspaceReady : workCopy.auto.workspaceMissing }}
            <span aria-hidden="true">·</span>
            {{ workAuto.collecting ? workCopy.auto.collecting : workCopy.auto.idle }}
          </p>
          <p class="remote-work-auto-line">{{ autoLastRun }}</p>
          <p v-if="workAuto.dayPolicyNote" class="remote-work-auto-note">{{ workAuto.dayPolicyNote }}</p>
        </section>

        <!-- 状态 Tab：切换即带 status 重拉，服务端筛选，不做本地假过滤 -->
        <div class="remote-switch remote-work-tabs" role="group" :aria-label="workCopy.filterLabel">
          <Button
            v-for="filter in workFilters"
            :key="filter"
            size="sm"
            class="remote-switch-item"
            :variant="workFilter === filter ? 'secondary' : 'ghost'"
            :aria-pressed="workFilter === filter"
            :disabled="workLoading"
            @click="emit('filter-work', filter)"
          >{{ workCopy.tabs[filter] }}</Button>
        </div>

        <p v-if="workNotice" class="remote-work-notice" role="status">{{ workNotice }}</p>
        <p v-if="workAlert" class="remote-tasks-error" role="alert">{{ workAlert }}</p>

        <p v-if="workLoading && !workItems.length" class="remote-empty" role="status">{{ workCopy.loading }}</p>
        <div v-else-if="!workItems.length" class="remote-empty">
          <p class="remote-tasks-empty-title">{{ workEmptyTitle }}</p>
          <p v-if="workEmptyHint" class="remote-tasks-empty-hint">{{ workEmptyHint }}</p>
        </div>
        <template v-else>
          <ul class="remote-task-list">
            <li v-for="item in workItems" :key="item.id">
              <Button variant="ghost" class="remote-task remote-work-item" @click="emit('open-work', item.id)">
                <span class="remote-task-copy">
                  <span class="remote-task-title">{{ item.title || workCopy.untitled }}</span>
                  <span class="remote-task-meta">
                    <span class="remote-work-status">{{ workStatusText(item.status) }}</span>
                    <span class="remote-work-kind">{{ kindText(item.kind) }}</span>
                    <!-- 上游状态：读到工单状态才显示；离开允许状态只换颜色，不写成完成/失败 -->
                    <span
                      v-if="upstreamBadgeText(item.upstreamStatus)"
                      class="remote-work-upstream"
                      :class="{ 'is-inactive': item.upstreamActive === false }"
                      data-upstream-status
                      :data-upstream-active="item.upstreamActive === false ? 'false' : item.upstreamActive === true ? 'true' : 'unknown'"
                    >{{ upstreamBadgeText(item.upstreamStatus) }}</span>
                    <template v-if="item.ownerName">
                      <span aria-hidden="true">·</span>
                      <span>{{ item.ownerName }}</span>
                    </template>
                    <template v-if="timeText(item.dueAt)">
                      <span aria-hidden="true">·</span>
                      <span>{{ workCopy.dueLabel }} {{ timeText(item.dueAt) }}</span>
                    </template>
                  </span>
                  <span v-if="reasonText(item)" class="remote-work-reason">
                    {{ workCopy.confirmReasonLabel }}：{{ reasonText(item) }}
                  </span>
                  <span class="remote-task-meta">
                    <span>{{ workCopy.collectedLabel }} {{ timeText(item.updatedAt) }}</span>
                    <span aria-hidden="true">·</span>
                    <span class="remote-work-session-flag">{{ item.hasSession ? workCopy.hasSession : workCopy.noSession }}</span>
                  </span>
                </span>
                <ChevronRight class="remote-task-chevron" aria-hidden="true" />
              </Button>
            </li>
          </ul>
          <Button
            v-if="workNextCursor"
            variant="ghost"
            class="remote-work-more"
            :disabled="workMoreLoading"
            @click="emit('load-more-work')"
          >{{ workMoreLoading ? workCopy.loadingMore : workCopy.loadMore }}</Button>
        </template>
      </template>
    </template>
  </div>

  <!-- 普通任务详情 -->
  <div v-else-if="selectedId" class="remote-tasks remote-task-detail" aria-label="任务详情">
    <p v-if="error" class="remote-tasks-error" role="alert">{{ error }}</p>

    <p v-if="!detailTask" class="remote-empty" role="status">{{ loading ? copy.loading : copy.unavailable }}</p>

    <template v-else>
      <header class="remote-task-detail-head">
        <p class="remote-context-eyebrow">{{ copy.detailTitle }}</p>
        <h2 class="remote-task-detail-title">{{ detailTask.title || copy.untitled }}</h2>
        <div class="remote-task-badges">
          <span class="remote-task-badge">{{ statusText(detailTask.status) }}</span>
          <span class="remote-task-badge">{{ copy.planLabel }}：{{ planText(planState) }}</span>
        </div>
      </header>

      <p v-if="gateText(planState)" class="remote-task-gate" role="status">{{ gateText(planState) }}</p>
      <p v-if="planning" class="remote-task-gate" role="status">{{ copy.pendingHint }}</p>
      <p v-if="detailTask.dependsOn.length" class="remote-task-note">{{ copy.dependsHint }}</p>

      <dl class="remote-task-facts">
        <div>
          <dt>{{ copy.goalLabel }}</dt>
          <dd>{{ detailTask.goal || copy.noGoal }}</dd>
        </div>
        <div>
          <dt>{{ copy.acceptanceLabel }}</dt>
          <dd>{{ detailTask.acceptance === "auto" ? copy.acceptanceAuto : copy.acceptanceUser }}</dd>
        </div>
        <div v-if="timeText(detailTask.updatedAt)">
          <dt>{{ copy.updated }}</dt>
          <dd class="remote-task-time">{{ timeText(detailTask.updatedAt) }}</dd>
        </div>
      </dl>

      <p v-if="readOnly" class="remote-task-readonly">{{ accessUnknown ? remoteCopy.app.accessTasksUnknown : copy.readOnly }}</p>
      <div v-else class="remote-task-actions">
        <Button size="lg" class="remote-task-action" :disabled="busy || !online" @click="runAction">
          {{ busy ? actionBusyLabel : actionLabel }}
        </Button>
      </div>
    </template>

    <Button variant="ghost" class="remote-task-back" @click="emit('back')">{{ copy.back }}</Button>
  </div>

  <!-- 飞书任务详情：完成 / 纠正分类 / 删除只在可写档位出现 -->
  <div v-else class="remote-tasks remote-work-detail" aria-label="飞书任务详情">
    <p v-if="workNotice" class="remote-work-notice" role="status">{{ workNotice }}</p>
    <p v-if="workAlert" class="remote-tasks-error" role="alert">{{ workAlert }}</p>

    <p v-if="!workItem" class="remote-empty" role="status">{{ workLoading ? workCopy.loading : workCopy.unavailable }}</p>

    <template v-else>
      <header class="remote-task-detail-head">
        <p class="remote-context-eyebrow">{{ workCopy.detailTitle }}</p>
        <h2 class="remote-task-detail-title">{{ workItem.title || workCopy.untitled }}</h2>
        <div class="remote-task-badges">
          <span class="remote-task-badge">{{ workStatusText(workItem.status) }}</span>
          <span class="remote-task-badge">{{ workCopy.kindLabel }}：{{ kindLabel }}</span>
          <span
            v-if="upstreamBadgeText(workItem.upstreamStatus)"
            class="remote-task-badge remote-work-upstream"
            :class="{ 'is-inactive': workItem.upstreamActive === false }"
            data-upstream-status
            :data-upstream-active="workItem.upstreamActive === false ? 'false' : workItem.upstreamActive === true ? 'true' : 'unknown'"
          >{{ upstreamBadgeText(workItem.upstreamStatus) }}</span>
          <span v-if="workSession" class="remote-task-badge remote-work-session-state">{{ workSessionStateText(workSession.state) }}</span>
        </div>
      </header>

      <p v-if="confirmReasonLabel" class="remote-task-gate" role="status">
        {{ workCopy.confirmReasonLabel }}：{{ confirmReasonLabel }}
      </p>
      <p v-if="workItem.blockedReason" class="remote-task-gate" role="status">
        {{ workCopy.blockedLabel }}：{{ workBlockedText(workItem.blockedReason) }}
      </p>

      <dl class="remote-task-facts">
        <div>
          <dt>{{ workCopy.goalLabel }}</dt>
          <dd>{{ workItem.goal || workCopy.noGoal }}</dd>
        </div>
        <div>
          <dt>{{ workCopy.ownerLabel }}</dt>
          <dd>{{ workItem.ownerName || workCopy.noOwner }}</dd>
        </div>
        <div v-if="timeText(workItem.dueAt)">
          <dt>{{ workCopy.dueLabel }}</dt>
          <dd class="remote-task-time">{{ timeText(workItem.dueAt) }}</dd>
        </div>
        <div>
          <dt>{{ workCopy.collectedLabel }}</dt>
          <dd class="remote-task-time">{{ timeText(workItem.updatedAt) }}</dd>
        </div>
      </dl>

      <section class="remote-work-sources" aria-label="来源摘要">
        <p class="remote-context-eyebrow">{{ workCopy.sourcesLabel }}</p>
        <p v-if="!workItem.sources.length" class="remote-task-note">{{ workCopy.noSources }}</p>
        <ul v-else class="remote-work-source-list">
          <li v-for="(source, index) in workItem.sources" :key="index" class="remote-work-source">
            <p class="remote-work-source-head">
              <span class="remote-task-badge remote-work-source-kind">{{ sourceKindText(source.kind) }}</span>
              <span class="remote-work-source-name">{{ source.name }}</span>
              <span v-if="timeText(source.sentAt)" class="remote-task-time">{{ timeText(source.sentAt) }}</span>
            </p>
            <p v-if="source.authorName" class="remote-work-source-author">{{ source.authorName }}</p>
            <p class="remote-work-source-excerpt">{{ source.excerpt }}</p>
          </li>
        </ul>
      </section>

      <section class="remote-work-session" aria-label="关联会话">
        <p class="remote-context-eyebrow">{{ workCopy.sessionLabel }}</p>
        <p v-if="!workSession" class="remote-task-note">{{ workCopy.sessionNone }}</p>
        <template v-else>
          <p class="remote-work-session-line">
            <span class="remote-task-badge remote-work-session-state">{{ workSessionStateText(workSession.state) }}</span>
            <span v-if="workSession.title" class="remote-work-session-title">{{ workSession.title }}</span>
            <span v-if="timeText(workSession.lastActivityAt)" class="remote-task-time">{{ timeText(workSession.lastActivityAt) }}</span>
          </p>
          <p v-if="workSession.note" class="remote-task-note">{{ workCopy.sessionNoteLabel }}：{{ workSession.note }}</p>
          <Button
            v-if="showSessionAction && workSessionAvailable"
            variant="outline"
            size="sm"
            class="remote-work-session-open"
            @click="emit('open-session', workSession.sessionId)"
          >{{ workCopy.openSession }}</Button>
          <p v-else-if="showSessionAction" class="remote-task-note">{{ workCopy.sessionUnavailable }}</p>
        </template>
      </section>

      <section v-if="!readOnly" class="remote-work-manage" aria-label="任务操作">
        <p class="remote-context-eyebrow">{{ workCopy.actions.kindTitle }}</p>
        <div class="remote-task-actions">
          <Button size="lg" class="remote-task-action" :disabled="workBusy || !online || workItem.status === 'done'" @click="completeWork">
            {{ workBusy ? workCopy.actions.completing : workCopy.actions.complete }}
          </Button>
        </div>
        <div class="remote-work-kind" role="group" :aria-label="workCopy.actions.kindTitle">
          <Button
            size="sm"
            :variant="workItem.kind === 'code' ? 'secondary' : 'ghost'"
            :aria-pressed="workItem.kind === 'code'"
            :disabled="workBusy || !online"
            @click="setKind('code')"
          >{{ workCopy.kinds.code }}</Button>
          <Button
            size="sm"
            :variant="workItem.kind === 'daily' ? 'secondary' : 'ghost'"
            :aria-pressed="workItem.kind === 'daily'"
            :disabled="workBusy || !online"
            @click="setKind('daily')"
          >{{ workCopy.kinds.daily }}</Button>
        </div>
        <Button variant="ghost" class="remote-work-delete" :disabled="workBusy || !online" @click="deleteConfirm = true">
          {{ workCopy.actions.delete }}
        </Button>
      </section>
      <p v-else class="remote-task-readonly">{{ workCopy.readOnly }}</p>
    </template>

    <Button variant="ghost" class="remote-task-back" @click="emit('back-work')">{{ workCopy.back }}</Button>

    <!-- 删除二次确认：写明保留关联会话，取消不做任何请求 -->
    <div
      v-if="deleteConfirm"
      class="remote-work-confirm"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="remote-work-delete-title"
      aria-describedby="remote-work-delete-body"
    >
      <div class="remote-work-confirm-copy">
        <p id="remote-work-delete-title" class="remote-work-confirm-title">{{ workCopy.actions.deleteTitle }}</p>
        <p class="remote-work-confirm-name">{{ workItem?.title || workCopy.untitled }}</p>
        <p id="remote-work-delete-body" class="remote-work-confirm-body">{{ workCopy.actions.deleteBody }}</p>
      </div>
      <div class="remote-work-confirm-actions">
        <Button size="sm" :disabled="workBusy" @click="confirmDelete">
          {{ workBusy ? workCopy.actions.deleting : workCopy.actions.confirmDelete }}
        </Button>
        <Button variant="ghost" size="sm" :disabled="workBusy" @click="deleteConfirm = false">
          {{ workCopy.actions.cancel }}
        </Button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.remote-tasks { display: flex; flex: 1; flex-direction: column; gap: 12px; overflow: auto; min-height: 0; width: 100%; max-width: 720px; margin: 0 auto; padding: 16px 16px calc(112px + env(safe-area-inset-bottom)); overscroll-behavior: contain; }
.remote-pull { display: flex; flex: none; align-items: flex-end; justify-content: center; overflow: hidden; color: var(--color-mut); font-size: 12px; transition: height var(--motion-fast) var(--ease-out); }
/* 语境区与空态沿用会话列表的观感，样式随组件自带，不依赖父组件的 scoped 规则 */
.remote-context { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 16px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); }
.remote-context-copy { min-width: 0; }
.remote-context-eyebrow { margin: 0 0 4px; color: var(--color-mut); font-size: 11px; font-weight: 600; letter-spacing: .08em; }
.remote-context-title { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-txt-strong); font-size: 20px; font-weight: 650; letter-spacing: -.02em; }
.remote-context-meta { margin: 6px 0 0; color: var(--color-mut); font-size: 12px; }
.remote-switch { display: flex; flex: none; gap: 6px; }
.remote-switch-item { flex: 1; }
.remote-empty { margin: 16px 0; padding: 40px 18px; border: 1px dashed var(--color-line); border-radius: var(--radius-lg); color: var(--color-mut); text-align: center; font-size: 13px; }
.remote-tasks-error { margin: 0; padding: 10px 14px; border: 1px solid var(--color-danger-fg); border-radius: var(--radius-lg); background: var(--color-danger-bg); color: var(--color-danger-fg); font-size: 13px; line-height: 1.6; }
.remote-tasks-empty-title { margin: 0; color: var(--color-txt-strong); font-size: 14px; font-weight: 550; }
.remote-tasks-empty-hint { margin: 8px 0 0; color: var(--color-mut); font-size: 12px; line-height: 1.6; }
.remote-task-list { display: flex; flex-direction: column; gap: 10px; margin: 0; padding: 0; list-style: none; }
.remote-task { width: 100%; height: auto; min-height: 72px; justify-content: space-between; gap: 10px; padding: 12px 14px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); text-align: left; white-space: normal; }
.remote-task:hover { border-color: var(--color-line-strong); background: var(--color-side-hover); }
.remote-task:active { background: var(--color-menu-active); }
.remote-task-copy { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.remote-task-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-txt-strong); font-size: 14px; font-weight: 600; }
.remote-task-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; color: var(--color-mut); font-size: 12px; font-weight: 400; }
.remote-task-status { color: var(--color-mut); }
.remote-task-time { font-family: var(--font-mono); }
.remote-task-chevron { flex: none; width: 18px; height: 18px; color: var(--color-dim); }
.remote-task-detail-head { display: flex; flex-direction: column; gap: 6px; }
.remote-task-detail-title { margin: 0; color: var(--color-txt-strong); font-size: 19px; font-weight: 650; letter-spacing: -.02em; line-height: 1.4; }
.remote-task-badges { display: flex; flex-wrap: wrap; gap: 6px; }
.remote-task-badge { display: inline-flex; align-items: center; min-height: 24px; padding: 2px 10px; border: 1px solid var(--color-line); border-radius: 999px; color: var(--color-mut); font-size: 12px; }
.remote-task-gate { margin: 0; padding: 10px 14px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); color: var(--color-txt-strong); font-size: 13px; line-height: 1.6; }
.remote-task-note { margin: 0; color: var(--color-mut); font-size: 12px; }
.remote-task-facts { display: flex; flex-direction: column; gap: 10px; margin: 0; padding: 14px 16px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); }
.remote-task-facts dt { margin: 0 0 4px; color: var(--color-mut); font-size: 11px; font-weight: 600; letter-spacing: .06em; }
.remote-task-facts dd { margin: 0; color: var(--color-txt-strong); font-size: 13px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; }
.remote-task-readonly { margin: 0; color: var(--color-mut); font-size: 12px; line-height: 1.6; }
.remote-task-actions { display: flex; gap: 8px; }
.remote-task-action { min-height: 48px; }
.remote-task-back { align-self: flex-start; color: var(--color-mut); font-size: 12px; }
/* 飞书收集：自动化概况、来源与关联会话 */
.remote-work-auto { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 12px 14px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); }
.remote-work-auto-title { margin: 0; color: var(--color-txt-strong); font-size: 12px; font-weight: 600; letter-spacing: .04em; }
.remote-work-auto-line { margin: 0; color: var(--color-mut); font-size: 12px; line-height: 1.6; }
.remote-work-auto-note { margin: 2px 0 0; color: var(--color-accent-2); font-size: 12px; line-height: 1.6; }
.remote-work-status { color: var(--color-mut); }
.remote-work-kind { display: inline-flex; align-items: center; min-height: 20px; padding: 0 8px; border: 1px solid var(--color-line); border-radius: 999px; color: var(--color-mut); font-size: 11px; }
/* 上游状态徽标：默认沿用普通徽标色；离开允许状态只换描边与文字色，不说成完成/失败 */
.remote-work-upstream { display: inline-flex; align-items: center; min-height: 20px; padding: 0 8px; border: 1px solid var(--color-line); border-radius: 999px; color: var(--color-mut); font-size: 11px; }
.remote-task-badge.remote-work-upstream { min-height: 24px; padding: 2px 10px; font-size: 12px; }
.remote-work-upstream.is-inactive { border-color: var(--color-accent-2); color: var(--color-accent-2); }
.remote-work-reason { color: var(--color-accent-2); font-size: 12px; }
.remote-work-session-flag { color: var(--color-mut); }
.remote-work-more { align-self: center; color: var(--color-mut); font-size: 12px; }
.remote-work-notice { margin: 0; padding: 10px 14px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side-sel); color: var(--color-txt-strong); font-size: 12px; line-height: 1.6; }
.remote-work-tabs { flex-wrap: wrap; }
.remote-work-manage { display: flex; flex-direction: column; gap: 10px; margin: 0; padding: 14px 16px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); }
.remote-work-manage > .remote-context-eyebrow { margin: 0; }
.remote-work-delete { align-self: flex-start; color: var(--color-danger-fg); font-size: 12px; }
.remote-work-confirm { position: fixed; left: 12px; right: 12px; bottom: calc(16px + env(safe-area-inset-bottom)); z-index: 30; display: flex; flex-direction: column; gap: 12px; padding: 16px; border: 1px solid var(--color-line-strong); border-radius: var(--radius-lg); background: var(--color-side); box-shadow: 0 12px 32px rgb(0 0 0 / 28%); }
.remote-work-confirm-copy { display: flex; flex-direction: column; gap: 4px; }
.remote-work-confirm-title { margin: 0; color: var(--color-txt-strong); font-size: 14px; font-weight: 600; }
.remote-work-confirm-name { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-txt-strong); font-size: 13px; }
.remote-work-confirm-body { margin: 0; color: var(--color-mut); font-size: 12px; line-height: 1.6; }
.remote-work-confirm-actions { display: flex; gap: 8px; }
.remote-work-sources, .remote-work-session { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 14px 16px; border: 1px solid var(--color-line); border-radius: var(--radius-lg); background: var(--color-side); }
.remote-work-sources > .remote-context-eyebrow, .remote-work-session > .remote-context-eyebrow { margin: 0; }
.remote-work-source-list { display: flex; flex-direction: column; gap: 10px; margin: 0; padding: 0; list-style: none; }
.remote-work-source { display: flex; flex-direction: column; gap: 4px; }
.remote-work-source-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 0; }
.remote-work-source-name { color: var(--color-txt-strong); font-size: 13px; font-weight: 550; }
.remote-work-source-author { margin: 0; color: var(--color-mut); font-size: 11px; }
.remote-work-source-excerpt { margin: 0; color: var(--color-txt); font-size: 13px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; }
.remote-work-session-line { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 0; }
.remote-work-session-title { color: var(--color-txt-strong); font-size: 13px; font-weight: 550; }
.remote-work-session-open { align-self: flex-start; }
</style>
