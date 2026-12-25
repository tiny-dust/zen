<script setup lang="ts">
import {
  IconAlertTriangle as AlertTriangle,
  IconArchive as Archive,
  IconArchiveOff as ArchiveOff,
  IconArrowBackUp as SendBack,
  IconCheck as Check,
  IconExternalLink as ExternalLink,
  IconGitBranch as GitBranch,
  IconPlayerPause as Pause,
  IconPlayerPlay as Play,
  IconShield as Shield,
  IconX as X,
} from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import TaskRunSummary from "./TaskRunSummary.vue";
import TaskPlanPanel from "@/components/tasks/TaskPlanPanel.vue";
import { Tag } from "@/components/ui/tag";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  attemptStatusLabel,
  blockerText,
  canArchive,
  canRedo,
  executorLabel,
  fmtDuration,
  fmtTime,
  grantLevelLabel,
  planGateText,
  planVisible,
  redoViaCancel,
  runBlocker,
  stageOf,
  statusLabel,
  toolLabel,
  triggerLabel,
} from "@/lib/tasks";
import { openSessionById } from "@/lib/open-session";
import { useGitStore } from "@/stores/git";
import { useRightPanelStore } from "@/stores/right-panel";
import { useTasksStore } from "@/stores/tasks";

import type { Task } from "@vela/shared";

/**
 * 任务详情抽屉（右侧 400px，随内容区排布、不盖住列表滚动）。
 * 数据与操作都走 tasks store：宿主只负责「选中/关闭」，详情内部的动作直接落库。
 */
const emit = defineEmits<{
  close: [];
}>();

const store = useTasksStore();
const { selected, selectedAttempts, selectedJournal, selectedQueue, selectedPlanState } =
  storeToRefs(store);
const { t } = useI18n();

const tab = ref("progress");
const actionError = ref("");
const reply = ref("");
const rejectOpen = ref(false);
const rejectFeedback = ref("");
const saving = ref(false);
const saved = ref(false);
const revokeOpen = ref(false);

const task = computed(() => selected.value);
/** 任务锚会话（worktree 归属会话）：空串 = 还没执行过 */
const anchorSessionId = computed(() => task.value?.anchorSessionId ?? "");

const drafts = reactive({ title: "", goal: "", doneWhen: "" });

/** 换任务才回到「进度与对话」；落库（updatedAt 变化）只同步草稿，不打断当前 tab */
watch(
  () => task.value?.id,
  () => {
    reply.value = "";
    rejectFeedback.value = "";
    rejectOpen.value = false;
    actionError.value = "";
    tab.value = "progress";
  },
  { immediate: true },
);

watch(
  () => [task.value?.id, task.value?.updatedAt] as const,
  () => {
    const current = task.value;
    if (!current) {
      return;
    }
    drafts.title = current.title;
    drafts.goal = current.goal;
    drafts.doneWhen = current.executor.kind === "agent" ? (current.executor.doneWhen ?? "") : "";
  },
  { immediate: true },
);

const banner = computed<"waiting" | "accept" | "failed" | "idle" | "running" | null>(() => {
  const status = task.value?.status;
  if (!status) {
    return null;
  }
  if (status === "waiting_user") {
    return "waiting";
  }
  if (status === "awaiting_accept") {
    return "accept";
  }
  if (status === "failed") {
    return "failed";
  }
  if (status === "idle" || status === "queued") {
    return "idle";
  }
  return status === "running" || status === "needs_reconcile" ? "running" : null;
});

const waitHint = computed(() => {
  const wait = task.value?.wait;
  if (!wait) {
    return "";
  }
  const key = wait.kind === "input" ? "tasks.detail.waitInput" : wait.kind === "approval" ? "tasks.detail.waitApproval" : "tasks.detail.waitGrant";
  return t(key, { detail: wait.detail ?? "" });
});

const latestSummary = computed(() => selectedAttempts.value[0]?.result?.summary ?? "");

const failureText = computed(
  () => task.value?.lastError?.message ?? selectedAttempts.value[0]?.error?.message ?? "",
);

const grant = computed(() => task.value?.grant ?? null);
const grantRevoked = computed(() => Boolean(grant.value?.revokedAt));

const stage = computed(() => (task.value ? stageOf(task.value.status) : "todo"));

const acceptance = computed<Task["acceptance"]>({
  get: () => task.value?.acceptance ?? "user",
  set: (value) => void save({ acceptance: value }),
});

const priority = computed<Task["priority"]>({
  get: () => task.value?.priority ?? "medium",
  set: (value) => void save({ priority: value }),
});

const category = computed<Task["category"]>({
  get: () => task.value?.category ?? "coding",
  set: (value) => void save({ category: value }),
});

const PRIORITIES = ["urgent", "high", "medium", "low"] as const;
const CATEGORIES = ["coding", "review", "research", "writing", "monitor", "chore"] as const;

async function act(run: () => Promise<string | null>): Promise<void> {
  actionError.value = "";
  const error = await run();
  if (error) {
    actionError.value = error;
  }
}

function runNow(): void {
  const id = task.value?.id;
  if (id) {
    void act(() => store.runNow(id));
  }
}

function pause(): void {
  const id = task.value?.id;
  if (id) {
    void act(() => store.pause(id));
  }
}

function cancel(): void {
  const id = task.value?.id;
  if (id) {
    void act(() => store.cancel(id));
  }
}

function ack(): void {
  const id = task.value?.id;
  if (id) {
    void act(() => store.ack(id));
  }
}

function accept(): void {
  const id = task.value?.id;
  if (id) {
    void act(() => store.accept(id));
  }
}

function submitReply(): void {
  const id = task.value?.id;
  if (!id) {
    return;
  }
  void act(async () => {
    const error = await store.decide(id, true, reply.value.trim() || undefined);
    if (!error) {
      reply.value = "";
    }
    return error;
  });
}

function giveUp(): void {
  const id = task.value?.id;
  if (id) {
    void act(() => store.decide(id, false));
  }
}

function submitReject(): void {
  const id = task.value?.id;
  if (!id) {
    return;
  }
  void act(async () => {
    const error = await store.reject(id, rejectFeedback.value.trim());
    if (!error) {
      rejectOpen.value = false;
      rejectFeedback.value = "";
    }
    return error;
  });
}

function archive(): void {
  const id = task.value?.id;
  if (!id) {
    return;
  }
  void act(async () => (task.value?.archivedAt ? store.unarchive(id) : store.archive(id)));
}

async function save(patch: Parameters<typeof store.update>[1]): Promise<void> {
  const id = task.value?.id;
  if (!id) {
    return;
  }
  saving.value = true;
  actionError.value = "";
  const error = await store.update(id, patch);
  saving.value = false;
  if (error) {
    actionError.value = error;
    return;
  }
  saved.value = true;
  window.setTimeout(() => {
    saved.value = false;
  }, 1600);
}

function saveRules(): void {
  const current = task.value;
  if (!current) {
    return;
  }
  const patch: Parameters<typeof store.update>[1] = {
    title: drafts.title.trim(),
    goal: drafts.goal.trim(),
    acceptance: current.acceptance,
    priority: current.priority,
    category: current.category,
  };
  if (current.executor.kind === "agent") {
    patch.executor = { ...current.executor, doneWhen: drafts.doneWhen.trim() };
  }
  void save(patch);
}

/** 撤销授权：接口没有单独的 revoke，按 TaskInput.grant（Omit<TaskGrant,"grantedAt">）传已撤销的 grant */
function revokeGrant(): void {
  const current = task.value;
  if (!current) {
    return;
  }
  const { level, paths, expiresAt } = current.grant;
  revokeOpen.value = false;
  void save({ grant: { level, paths, expiresAt, revokedAt: Date.now() } });
}

async function openSession(sessionId: string): Promise<void> {
  const opened = await openSessionById(sessionId);
  if (!opened) {
    actionError.value = t("tasks.detail.sessionMissing");
  }
}

function durationOf(startedAt: number, endedAt?: number): string {
  return fmtDuration((endedAt ?? Date.now()) - startedAt);
}

const canArchiveNow = computed(() => (task.value ? canArchive(task.value) : false));

// ---------- 计划状态 / 依赖门禁 / 重做 ----------

/** 计划状态来自主进程（store.selectedPlanState），前端不按 plan.gen 推断 */
const planState = computed(() => selectedPlanState.value);

/** 等待类型：approval 显示计划卡，input 保持答复框，grant 沿用答复框 */
const waitKind = computed(() => task.value?.wait?.kind ?? null);

/** 验收 / 退回的门禁原因直接用后端 blockedReason 透出，不在前端复述规则 */
const planBlockedReason = computed(() => {
  const text = planGateText(planState.value?.blockedReason);
  return text ? t(text.key, text.params ?? {}) : "";
});

/** 计划区常驻位：等待批准时计划卡在横幅里，not_required / 未取到状态不占位 */
const planSectionVisible = computed(
  () => waitKind.value !== "approval" && planVisible(planState.value),
);

/** 换任务时补取一次计划状态（选中即取，卡片/详情都以主进程为准） */
watch(
  () => task.value?.id,
  (id) => {
    if (id) {
      void store.refreshPlanState(id);
    }
  },
  { immediate: true },
);

function titleOf(id: string): string {
  return store.tasks.find((item) => item.id === id)?.title ?? id;
}

/** 归档 / 暂停 / 依赖：与主进程 startBlocker 同源，按钮禁用并说明原因 */
const runBlockerInfo = computed(() =>
  task.value ? runBlocker(task.value, store.tasks) : null,
);

const runBlockedReason = computed(() => {
  if (!runBlockerInfo.value) {
    return "";
  }
  const text = blockerText(runBlockerInfo.value, titleOf);
  return t(text.key, text.params ?? {});
});

/** 重做入口：结束态直接可重做；验收中先取消再重做（后端 redo 只接受结束态） */
const redoState = computed<"ok" | "blocked" | null>(() => {
  const current = task.value;
  if (!current) {
    return null;
  }
  const terminal =
    current.status === "done" || current.status === "failed" || current.status === "cancelled";
  if (!terminal && !redoViaCancel(current)) {
    return null;
  }
  return canRedo(current) || redoViaCancel(current) ? "ok" : "blocked";
});

const redoBlockedReason = computed(() => {
  const current = task.value;
  if (!current || redoState.value !== "blocked") {
    return "";
  }
  return t(current.archivedAt ? "tasks.gate.archived" : "tasks.gate.paused");
});

function approvePlan(): void {
  const id = task.value?.id;
  if (id) {
    void act(() => store.approvePlan(id));
  }
}

function redoTask(): void {
  const id = task.value?.id;
  if (id) {
    void act(() => store.redo(id));
  }
}

/** 复用右侧 Git 面板看任务 worktree 的改动：切到任务会话（worktree 归属会话）后打开 Git tab */
async function openWorktree(sessionId: string): Promise<void> {
  actionError.value = "";
  const opened = await openSessionById(sessionId);
  if (!opened) {
    actionError.value = t("tasks.detail.sessionMissing");
    return;
  }
  useRightPanelStore().ensureTab("git");
  const gitStore = useGitStore();
  try {
    const worktree = await window.vela?.session?.worktree?.(sessionId);
    if (worktree?.path) {
      await gitStore.selectRepository(worktree.path);
    } else {
      await gitStore.refreshRepositories();
    }
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error);
  }
}

// ---------- 前置任务编辑 ----------

/** 可选前置任务：排除自己与已归档任务；成环由后端在启动时拒绝，这里只避免自依赖 */
const dependencyOptions = computed(() =>
  store.tasks
    .filter((item) => item.id !== task.value?.id && !item.archivedAt)
    .sort((a, b) => a.title.localeCompare(b.title)),
);

const dependencyDraft = ref<string[]>([]);

watch(
  () => [task.value?.id, task.value?.updatedAt] as const,
  () => {
    dependencyDraft.value = [...(task.value?.dependsOn ?? [])];
  },
  { immediate: true },
);

function toggleDependency(id: string): void {
  const next = dependencyDraft.value.includes(id)
    ? dependencyDraft.value.filter((item) => item !== id)
    : [...dependencyDraft.value, id];
  dependencyDraft.value = next;
  // 空数组 = 清空：update 的 JSON 序列化会丢掉 undefined，必须显式传 []
  void save({ dependsOn: next });
}
</script>

<template>
  <aside
    v-if="task"
    class="flex h-full min-w-0 max-w-full w-[400px] flex-none flex-col border-l border-[var(--color-line)] bg-[var(--color-panel)]"
    :aria-label="t('tasks.detail.tabProgress')"
    data-testid="task-detail"
  >
    <header class="flex flex-none flex-col gap-1.5 border-b border-[var(--color-line-soft)] px-4 py-3">
      <div class="flex min-w-0 items-start gap-1.5">
        <div class="min-w-0 flex-1">
          <h3 class="m-0 text-[14px] font-semibold wrap-anywhere text-[var(--color-txt-strong)]">{{ task.title }}</h3>
          <div class="mt-1">
            <Tag size="compact" v-if="task.archivedAt" variant="outline">{{ t("tasks.archived") }}</Tag>
            <Tag size="compact" v-else variant="secondary" :data-testid="`task-detail-status-${stage}`">
              {{ t(statusLabel(task.status).key) }}
            </Tag>
          </div>
        </div>
        <Button
          v-if="task.archivedAt || canArchiveNow"
          variant="ghost"
          size="icon-xs"
          class="flex-none"
          :title="task.archivedAt ? t('tasks.detail.unarchive') : t('tasks.detail.archive')"
          :aria-label="task.archivedAt ? t('tasks.detail.unarchive') : t('tasks.detail.archive')"
          @click="archive"
        >
          <ArchiveOff v-if="task.archivedAt" class="size-3.5" aria-hidden="true" />
          <Archive v-else class="size-3.5" aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          class="flex-none"
          :title="t('tasks.detail.close')"
          :aria-label="t('tasks.detail.close')"
          data-testid="task-detail-close"
          @click="emit('close')"
        >
          <X class="size-3.5" aria-hidden="true" />
        </Button>
      </div>

      <dl class="m-0 grid grid-cols-[auto_minmax(0,1fr)] wrap-anywhere gap-x-2 gap-y-0.5 text-[11px]">
        <dt class="text-[var(--color-mut)]">{{ t("tasks.detail.metaExecutor") }}</dt>
        <dd class="m-0 text-[var(--color-txt)]">
          {{ t(executorLabel(task.executor).key) }}
          <TaskRunSummary v-if="task.executor.kind === 'agent'" :selection="task.executor" />
        </dd>
        <dt class="text-[var(--color-mut)]">{{ t("tasks.detail.metaTrigger") }}</dt>
        <dd class="m-0 truncate text-[var(--color-txt)]">
          {{ t(triggerLabel(task.trigger).key, triggerLabel(task.trigger).params ?? {}) }}
        </dd>
      </dl>
      <div v-if="anchorSessionId" class="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          variant="link"
          size="xs"
          class="h-auto px-0 text-[11px]"
          data-testid="task-anchor-session"
          @click="openSession(anchorSessionId)"
        >
          {{ t("tasks.detail.openAnchorSession") }}<ExternalLink class="size-3" aria-hidden="true" />
        </Button>
        <Button
          variant="link"
          size="xs"
          class="h-auto px-0 text-[11px]"
          data-testid="task-open-worktree"
          @click="openWorktree(anchorSessionId)"
        >
          <GitBranch class="size-3" aria-hidden="true" />{{ t("tasks.detail.openWorktree") }}
        </Button>
      </div>
      <p v-if="task.dependsOn?.length" class="m-0 text-[11px] break-words text-[var(--color-mut)]" data-testid="task-deps-summary">
        {{ t("tasks.depend.summary", { tasks: task.dependsOn.map(titleOf).join(", ") }) }}
      </p>
      <p v-if="selectedQueue" class="m-0 text-[11px] text-[var(--color-mut)]">
        {{ t("tasks.detail.queue", {
          position: selectedQueue.position,
          active: selectedQueue.activeCount,
          max: selectedQueue.maxConcurrent,
        }) }}
        <span v-if="selectedQueue.retryAt">{{ t("tasks.detail.retryAt", { time: fmtTime(selectedQueue.retryAt) }) }}</span>
      </p>
    </header>

    <div class="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <!-- 行动横幅：按状态只给当下该做的一件事 -->
      <section v-if="banner" class="flex flex-none flex-col gap-2 border-b border-[var(--color-line-soft)] px-4 py-3">
        <template v-if="banner === 'waiting'">
          <div class="flex items-center gap-1.5 text-[12px] font-medium text-[var(--agent-approval)]">
            <AlertTriangle class="size-3.5" aria-hidden="true" />
            {{ t("tasks.banner.waitingTitle") }}
          </div>
          <p v-if="waitHint" class="m-0 text-[11px] text-[var(--color-mut)]">{{ waitHint }}</p>
          <!-- wait.kind=approval：展示计划卡，不走答复框 -->
          <template v-if="waitKind === 'approval'">
            <TaskPlanPanel :state="planState" @approve="approvePlan" />
          </template>
          <template v-else>
            <Textarea v-model="reply" class="min-h-16 text-[12px]" :placeholder="t('tasks.banner.waitingPlaceholder')" />
            <div class="flex items-center gap-1.5">
              <Button size="sm" data-testid="task-reply-submit" @click="submitReply">
                {{ t("tasks.banner.submit") }}
              </Button>
              <Button variant="ghost" size="sm" @click="giveUp">
                {{ t("tasks.banner.giveUp") }}
              </Button>
            </div>
          </template>
        </template>

        <template v-else-if="banner === 'accept'">
          <div class="flex items-center gap-1.5 text-[12px] font-medium text-[var(--color-txt-strong)]">
            <Check class="size-3.5 text-[var(--color-ok)]" aria-hidden="true" />
            {{ t("tasks.banner.acceptTitle") }}
          </div>
          <p class="m-0 text-[11px] leading-normal text-[var(--color-mut)]">{{ t("tasks.banner.acceptDesc") }}</p>
          <p v-if="latestSummary" class="m-0 line-clamp-3 rounded-[var(--radius-sm)] bg-[var(--color-sunken)] p-2 text-[11px] text-[var(--color-txt)]">
            {{ latestSummary }}
          </p>
          <p v-if="planBlockedReason" class="m-0 text-[11px] text-[var(--color-mut)]" data-testid="task-accept-plan-blocked">
            {{ planBlockedReason }}
          </p>
          <div v-if="!rejectOpen" class="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              :disabled="Boolean(planBlockedReason)"
              :title="planBlockedReason"
              data-testid="task-accept"
              @click="accept"
            >
              {{ t("tasks.banner.accept") }}
            </Button>
            <Button
              variant="outline"
              size="sm"
              :disabled="Boolean(planBlockedReason)"
              :title="planBlockedReason"
              data-testid="task-followup"
              @click="rejectOpen = true"
            >
              <SendBack class="size-3.5" aria-hidden="true" />{{ t("tasks.banner.reject") }}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              :disabled="redoState === 'blocked'"
              :title="redoBlockedReason"
              data-testid="task-redo-button"
              @click="redoTask"
            >
              {{ t("tasks.actions.redo") }}
            </Button>
          </div>
          <template v-else>
            <Textarea
              v-model="rejectFeedback"
              class="min-h-16 text-[12px]"
              :placeholder="t('tasks.banner.rejectPlaceholder')"
            />
            <div class="flex items-center gap-1.5">
              <Button variant="destructive" size="sm" @click="submitReject">{{ t("tasks.banner.rejectSubmit") }}</Button>
              <Button variant="ghost" size="sm" @click="rejectOpen = false">{{ t("tasks.form.cancel") }}</Button>
            </div>
          </template>
        </template>

        <template v-else-if="banner === 'failed'">
          <div class="flex items-center gap-1.5 text-[12px] font-medium text-[var(--color-err)]">
            <AlertTriangle class="size-3.5" aria-hidden="true" />
            {{ t("tasks.banner.failedTitle") }}
          </div>
          <p v-if="failureText" class="m-0 text-[11px] break-words text-[var(--color-mut)]">{{ failureText }}</p>
          <div class="flex items-center gap-1.5">
            <Button v-if="!task.ackedAt" variant="outline" size="sm" @click="ack">{{ t("tasks.banner.ack") }}</Button>
            <Button
              size="sm"
              :disabled="!!runBlockerInfo"
              :title="runBlockedReason"
              data-testid="task-run"
              @click="runNow"
            >
              {{ t("tasks.banner.run") }}
            </Button>
          </div>
        </template>

        <template v-else>
          <div class="flex items-center gap-1.5 text-[12px] font-medium text-[var(--color-txt-strong)]">
            <Play class="size-3.5" aria-hidden="true" />
            {{ t("tasks.banner.idleTitle") }}
          </div>
          <div class="flex items-center gap-1.5">
            <Button
              v-if="banner === 'idle' || task.status === 'needs_reconcile'"
              size="sm"
              :disabled="!!runBlockerInfo"
              :title="runBlockedReason"
              data-testid="task-run"
              @click="runNow"
            >
              {{ t("tasks.banner.run") }}
            </Button>
            <Button variant="outline" size="sm" @click="pause">
              <Pause class="size-3.5" aria-hidden="true" />{{ t("tasks.banner.pause") }}
            </Button>
            <Button v-if="task.status === 'running'" variant="ghost" size="sm" @click="cancel">
              {{ t("tasks.banner.cancel") }}
            </Button>
          </div>
        </template>
        <p
          v-if="runBlockedReason && (banner === 'idle' || banner === 'failed')"
          class="m-0 text-[11px] break-words text-[var(--color-mut)]"
          data-testid="task-run-blocked"
        >
          {{ runBlockedReason }}
        </p>
      </section>

      <!-- 执行计划：未在等待批准横幅里展示时常驻在动作区下方（not_required 不占位） -->
      <section
        v-if="planSectionVisible"
        class="flex flex-none border-b border-[var(--color-line-soft)] px-4 py-3"
      >
        <TaskPlanPanel :state="planState" class="w-full" @approve="approvePlan" />
      </section>

      <!-- 重做：结束态可重做；验收中会先取消这一次再重做 -->
      <!-- 验收中的重做按钮在验收横幅里，这里只给结束态，避免同一按钮出现两次 -->
      <section
        v-if="redoState && banner !== 'accept'"
        class="flex flex-none items-center gap-2 border-b border-[var(--color-line-soft)] px-4 py-2"
        data-testid="task-redo"
      >
        <Button
          variant="outline"
          size="sm"
          :disabled="redoState === 'blocked'"
          :title="redoBlockedReason"
          data-testid="task-redo-button"
          @click="redoTask"
        >
          {{ t("tasks.actions.redo") }}
        </Button>
        <span class="text-[10px] text-[var(--color-mut)]">
          {{ redoState === "blocked" ? redoBlockedReason : t("tasks.actions.redoHint") }}
        </span>
      </section>

      <p v-if="actionError" class="m-0 flex-none bg-[var(--color-danger-bg)] px-4 py-2 text-[11px] text-[var(--color-danger-fg)]">
        {{ t("tasks.error", { error: actionError }) }}
      </p>

      <Tabs v-model="tab" class="flex min-h-0 flex-1 flex-col">
        <TabsList class="mx-4 mt-2 flex-none">
          <TabsTrigger value="progress" class="text-[12px]">{{ t("tasks.detail.tabProgress") }}</TabsTrigger>
          <TabsTrigger value="rules" class="text-[12px]">{{ t("tasks.detail.tabRules") }}</TabsTrigger>
        </TabsList>

        <TabsContent value="progress" class="flex flex-col gap-3 px-4 py-3">
          <section>
            <h4 class="m-0 mb-1.5 text-[11px] font-medium text-[var(--color-mut)]">{{ t("tasks.detail.attempts") }}</h4>
            <p v-if="!selectedAttempts.length" class="m-0 text-[11px] text-[var(--color-dim)]">
              {{ t("tasks.detail.noAttempts") }}
            </p>
            <ul v-else class="m-0 flex list-none flex-col gap-1.5 p-0">
              <li
                v-for="attempt in selectedAttempts"
                :key="attempt.id"
                class="flex flex-col gap-1 rounded-[var(--radius-sm)] border border-[var(--color-line)] px-2 py-1.5"
              >
                <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
                  <Tag size="compact" variant="outline">{{ t(attemptStatusLabel(attempt.status).key) }}</Tag>
                  <span class="text-[var(--color-mut)]">{{ fmtTime(attempt.startedAt) }}</span>
                  <span class="text-[var(--color-dim)]">{{ t("tasks.detail.duration", { value: durationOf(attempt.startedAt, attempt.endedAt) }) }}</span>
                  <Button
                    v-if="attempt.sessionId"
                    variant="link"
                    size="xs"
                    class="ml-auto h-auto px-0 text-[11px]"
                    @click="openSession(attempt.sessionId)"
                  >
                    {{ t("tasks.detail.openSession") }}<ExternalLink class="size-3" aria-hidden="true" />
                  </Button>
                </div>
                <TaskRunSummary v-if="attempt.selection" :selection="attempt.selection" :usage="attempt.usage" />
                <p v-if="attempt.result?.summary" class="m-0 line-clamp-4 text-[11px] text-[var(--color-txt)]">
                  {{ attempt.result.summary }}
                </p>
                <p v-if="attempt.error" class="m-0 text-[11px] break-words text-[var(--color-err)]">
                  {{ attempt.error.message }}
                </p>
              </li>
            </ul>
          </section>

          <Separator />

          <section>
            <h4 class="m-0 mb-1.5 text-[11px] font-medium text-[var(--color-mut)]">{{ t("tasks.detail.journal") }}</h4>
            <p v-if="!selectedJournal.length" class="m-0 text-[11px] text-[var(--color-dim)]">{{ t("tasks.detail.noJournal") }}</p>
            <ul v-else class="m-0 flex list-none flex-col gap-1 p-0">
              <li
                v-for="entry in selectedJournal"
                :key="entry.seq"
                class="flex min-w-0 items-baseline gap-2 text-[11px] text-[var(--color-mut)]"
              >
                <span class="flex-none text-[10px] tabular-nums text-[var(--color-dim)]">{{ fmtTime(entry.at) }}</span>
                <span class="min-w-0 break-words text-[var(--color-txt)]">
                  <template v-if="entry.from && entry.to">
                    {{ t(statusLabel(entry.from).key) }} → {{ t(statusLabel(entry.to).key) }}
                  </template>
                  <template v-else>{{ entry.summary ?? entry.type }}</template>
                </span>
              </li>
            </ul>
          </section>
        </TabsContent>

        <TabsContent value="rules" class="flex flex-col gap-3 px-4 py-3">
          <section class="flex flex-col gap-1.5">
            <h4 class="m-0 text-[11px] font-medium text-[var(--color-mut)]">{{ t("tasks.detail.rulesTitle") }}</h4>
            <Input v-model="drafts.title" class="h-8 text-[12px]" :aria-label="t('tasks.detail.titleField')" />
            <Textarea v-model="drafts.goal" class="min-h-24 text-[12px]" :aria-label="t('tasks.detail.goal')" />
            <template v-if="task.executor.kind === 'agent'">
              <Textarea
                v-model="drafts.doneWhen"
                class="min-h-16 text-[12px]"
                :placeholder="t('tasks.detail.doneWhenPlaceholder')"
                :aria-label="t('tasks.detail.doneWhen')"
              />
            </template>

            <div class="grid grid-cols-3 gap-1.5">
              <Select v-model="acceptance">
                <SelectTrigger size="sm" class="w-full text-[11px]" :aria-label="t('tasks.detail.acceptance')">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">{{ t("tasks.detail.acceptanceAuto") }}</SelectItem>
                  <SelectItem value="user">{{ t("tasks.detail.acceptanceUser") }}</SelectItem>
                </SelectContent>
              </Select>
              <Select v-model="priority">
                <SelectTrigger size="sm" class="w-full text-[11px]" :aria-label="t('tasks.priority.label')">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="item in PRIORITIES" :key="item" :value="item">
                    {{ t(`tasks.priority.${item}`) }}
                  </SelectItem>
                </SelectContent>
              </Select>
              <Select v-model="category">
                <SelectTrigger size="sm" class="w-full text-[11px]" :aria-label="t('tasks.category.label')">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="item in CATEGORIES" :key="item" :value="item">
                    {{ t(`tasks.category.${item}`) }}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div class="flex items-center gap-2">
              <Button size="sm" :disabled="saving" @click="saveRules">{{ t("tasks.detail.save") }}</Button>
              <span v-if="saved" class="text-[11px] text-[var(--color-ok)]">{{ t("tasks.detail.saved") }}</span>
            </div>
          </section>

          <Separator />

          <section class="flex flex-col gap-1.5" data-testid="task-deps-editor">
            <h4 class="m-0 flex items-center gap-1 text-[11px] font-medium text-[var(--color-mut)]">
              <GitBranch class="size-3.5" aria-hidden="true" />{{ t("tasks.depend.title") }}
            </h4>
            <p v-if="!dependencyOptions.length" class="m-0 text-[11px] text-[var(--color-dim)]">
              {{ t("tasks.depend.none") }}
            </p>
            <div v-else class="flex max-h-40 flex-col gap-1 overflow-y-auto">
              <label
                v-for="item in dependencyOptions"
                :key="item.id"
                class="flex min-w-0 items-center gap-1.5 text-[12px] text-[var(--color-txt)]"
              >
                <Checkbox
                  :model-value="dependencyDraft.includes(item.id)"
                  @update:model-value="toggleDependency(item.id)"
                />
                <span class="min-w-0 truncate">{{ item.title }}</span>
                <span class="flex-none text-[10px] text-[var(--color-dim)]">{{ t(statusLabel(item.status).key) }}</span>
              </label>
            </div>
            <p class="m-0 text-[10px] leading-normal text-[var(--color-dim)]">{{ t("tasks.depend.hint") }}</p>
          </section>

          <Separator />

          <section class="flex flex-col gap-1.5">
            <h4 class="m-0 flex items-center gap-1 text-[11px] font-medium text-[var(--color-mut)]">
              <Shield class="size-3.5" aria-hidden="true" />{{ t("tasks.grant.title") }}
            </h4>
            <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--color-txt)]">
              <Tag size="compact" variant="outline">{{ t(grantLevelLabel(grant?.level ?? 0).key) }}</Tag>
              <template v-if="task.executor.kind === 'agent'">
                <Tag
            size="compact"
            variant="secondary"
                  v-for="tool in task.executor.tools"
                  :key="tool"
                  class="bg-[var(--color-chip-bg)] text-[var(--color-chip-text)]"
                >{{ t(toolLabel(tool).key) }}</Tag>
              </template>
              <span v-if="grantRevoked" class="text-[var(--color-err)]">{{ t("tasks.grant.revoked") }}</span>
              <span v-else-if="grant?.expiresAt" class="text-[var(--color-mut)]">
                {{ t("tasks.grant.expires", { time: fmtTime(grant.expiresAt) }) }}
              </span>
              <span v-else class="text-[var(--color-mut)]">{{ t("tasks.grant.noExpiry") }}</span>
            </div>
            <div v-if="grant?.paths.length" class="flex flex-col gap-0.5">
              <span class="text-[10px] text-[var(--color-mut)]">{{ t("tasks.grant.paths") }}</span>
              <code
                v-for="path in grant.paths"
                :key="path"
                class="block truncate rounded-[var(--radius-xs)] bg-[var(--color-sunken)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-txt)]"
              >{{ path }}</code>
            </div>
            <span v-else class="text-[11px] text-[var(--color-dim)]">{{ t("tasks.grant.noPaths") }}</span>
            <Button
              v-if="!grantRevoked"
              variant="outline"
              size="xs"
              class="w-fit"
              data-testid="task-revoke-grant"
              @click="revokeOpen = true"
            >
              {{ t("tasks.grant.revoke") }}
            </Button>
          </section>

          <p class="m-0 text-[10px] leading-normal text-[var(--color-dim)]">
            {{ task.archivedAt ? t("tasks.detail.archivedHint") : t("tasks.detail.autoArchiveHint") }}
          </p>
        </TabsContent>
      </Tabs>
    </div>

    <ConfirmDialog
      :open="revokeOpen"
      :title="t('tasks.grant.revokeTitle')"
      :description="t('tasks.grant.revokeDesc')"
      :confirm-label="t('tasks.grant.revoke')"
      @update:open="(next) => (revokeOpen = next)"
      @confirm="revokeGrant"
    />
  </aside>
</template>
