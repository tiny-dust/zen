<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
import { IconMessages as Messages } from "@tabler/icons-vue";
import { computed, onBeforeUnmount, onMounted, ref, watch, watchEffect } from "vue";
import { useI18n } from "vue-i18n";

import DiscussionDetail from "@/components/session/DiscussionDetail.vue";
import {
  DISCUSSION_STATUS_META,
  conclusionToTaskPrefill,
  discussionToneClass,
  toDiscussionSummary,
} from "@/components/session/discussion-draft";
import SessionSectionHead from "@/components/session/SessionSectionHead.vue";
import TaskForm from "@/components/tasks/TaskForm.vue";
import { Button } from "@/components/ui/button";
import { fmtTime } from "@/lib/tasks";

import type { Discussion, DiscussionSummary } from "@vela/shared";
import type { TaskPrefill } from "@/lib/tasks";

/**
 * 会话信息面板「讨论」节：多 Agent 群聊只讨论、不执行工具。
 * 列表用主进程推送的精简摘要；展开时才按 id 拉整场（含逐轮发言与结论）。
 * 「转任务」只打开任务表单并预填结论，创建与启动都由用户决定。
 */
const props = defineProps<{
  /** 当前会话：讨论按会话隔离，切会话即换列表 */
  sessionId: string;
  embedded?: boolean;
  hideEmpty?: boolean;
}>();

const emit = defineEmits<{ visibility: [visible: boolean] }>();
const { t } = useI18n();

const open = ref(true);
const rows = ref<DiscussionSummary[]>([]);
const loading = ref(false);
const loadError = ref("");

const expandedId = ref("");
const detail = ref<Discussion | null>(null);
const detailError = ref("");
const pending = ref<"" | "cancel" | "finish" | "retry">("");
const actionError = ref("");

const taskFormOpen = ref(false);
const taskPrefill = ref<TaskPrefill | null>(null);

let unsubscribe: (() => void) | null = null;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function load() {
  const bridge = window.vela?.discussions;
  const sessionId = props.sessionId;
  if (!bridge || !sessionId) {
    rows.value = [];
    loading.value = false;
    return;
  }
  loading.value = true;
  loadError.value = "";
  try {
    const list = await bridge.list(sessionId);
    // 期间切了会话：旧会话结果直接丢弃
    if (sessionId === props.sessionId) {
      rows.value = list;
    }
  } catch (err) {
    if (sessionId === props.sessionId) {
      loadError.value = t("shell.discussion.loadFailed", { error: errorText(err) });
    }
  } finally {
    if (sessionId === props.sessionId) {
      loading.value = false;
    }
  }
}

async function loadDetail(id: string) {
  const bridge = window.vela?.discussions;
  if (!bridge) {
    return;
  }
  try {
    const full = await bridge.get(id);
    if (expandedId.value === id && full) {
      detail.value = full;
      detailError.value = "";
    }
  } catch (err) {
    if (expandedId.value === id) {
      detailError.value = t("shell.discussion.loadFailed", { error: errorText(err) });
    }
  }
}

function toggle(id: string) {
  if (expandedId.value === id) {
    expandedId.value = "";
    detail.value = null;
    detailError.value = "";
    actionError.value = "";
    return;
  }
  expandedId.value = id;
  detail.value = null;
  detailError.value = "";
  actionError.value = "";
  void loadDetail(id);
}

/** 摘要落到列表：新→旧按创建时间排，已存在则原位置替换 */
function upsert(summary: DiscussionSummary) {
  const index = rows.value.findIndex((item) => item.id === summary.id);
  if (index >= 0) {
    const next = [...rows.value];
    next[index] = summary;
    rows.value = next;
    return;
  }
  rows.value = [summary, ...rows.value];
}

/**
 * 状态订阅：只处理本会话的讨论（其它会话的讨论不落到当前列表）。
 * 展开中的那场顺带重拉详情，逐轮发言随之刷新。
 */
function subscribe() {
  const bridge = window.vela?.discussions;
  if (!bridge?.onUpdated) {
    return;
  }
  unsubscribe = bridge.onUpdated((summary) => {
    if (summary.sessionId !== props.sessionId) {
      return;
    }
    upsert(summary);
    if (summary.id === expandedId.value) {
      void loadDetail(summary.id);
    }
  });
}

/**
 * 取消 / 提前结束 / 重试总结：同一时刻只允许一个在途操作。
 * 返回的整场直接顶上，避免慢一步的摘要推送让界面回退。
 */
async function act(kind: "cancel" | "finish" | "retry") {
  const current = detail.value;
  const bridge = window.vela?.discussions;
  if (!current || !bridge || pending.value) {
    return;
  }
  pending.value = kind;
  actionError.value = "";
  try {
    const next =
      kind === "cancel"
        ? await bridge.cancel(current.id)
        : kind === "finish"
          ? await bridge.finish(current.id)
          : await bridge.retrySummary(current.id);
    if (expandedId.value === next.id) {
      detail.value = next;
    }
    upsert(toDiscussionSummary(next));
  } catch (err) {
    actionError.value = t("shell.discussion.actionFailed", { error: errorText(err) });
  } finally {
    pending.value = "";
  }
}

/** 结论 → 任务表单预填（来源=当前会话，触发方式仍是 manual，不自动启动） */
function openTaskForm() {
  const current = detail.value;
  if (!current?.conclusion) {
    return;
  }
  const prefill = conclusionToTaskPrefill(current, t);
  taskPrefill.value = { ...prefill, originSessionId: current.sessionId };
  taskFormOpen.value = true;
}

const memberCount = (summary: DiscussionSummary) => summary.members.length;

const listMeta = (summary: DiscussionSummary) =>
  t("shell.discussion.rowMeta", {
    members: memberCount(summary),
    done: summary.completedRounds,
    total: summary.rounds,
    time: fmtTime(summary.createdAt),
  });

const countLabel = computed(() => (rows.value.length ? String(rows.value.length) : undefined));

onMounted(() => {
  void load();
  subscribe();
});

onBeforeUnmount(() => {
  unsubscribe?.();
  unsubscribe = null;
});

watch(
  () => props.sessionId,
  () => {
    rows.value = [];
    expandedId.value = "";
    detail.value = null;
    detailError.value = "";
    actionError.value = "";
    pending.value = "";
    void load();
  },
);

watchEffect(() => emit("visibility", !!rows.value.length || !!loadError.value));

defineExpose({ reload: load });
</script>

<template>
  <section v-show="!hideEmpty || rows.length || loadError" class="flex flex-col">
    <SessionSectionHead
      v-if="!embedded"
      :icon="Messages"
      :title="t('shell.discussion.title')"
      :open="open"
      :count="countLabel"
      :hint="t('shell.discussion.hint')"
      @toggle="open = !open"
    />

    <div v-if="open" class="mt-1 flex flex-col gap-1">
      <p v-if="loadError" class="m-0 break-words px-1 text-[11px] text-[var(--color-err)]" role="alert">
        {{ loadError }}
      </p>

      <p
        v-if="!hideEmpty && !rows.length && !loading && !loadError"
        class="m-0 px-1 text-[12px] text-[var(--color-mut)]"
      >
        {{ t("shell.discussion.empty") }}
      </p>

      <template v-for="row in rows" :key="row.id">
        <Button
          variant="ghost"
          class="h-auto min-h-7 w-full justify-start gap-2 rounded-[var(--radius-sm)] px-1 py-1 text-left font-normal hover:bg-[var(--color-menu-hover)]"
          :aria-expanded="expandedId === row.id"
          :title="t('shell.discussion.openTitle', { topic: row.topic })"
          :data-testid="`discussion-row-${row.id}`"
          @click="toggle(row.id)"
        >
          <span class="min-w-0 flex-1 truncate text-[12px] text-[var(--color-txt)]">
            {{ row.topic }}
          </span>
          <span class="flex-none text-[10px] text-[var(--color-dim)]">
            {{ listMeta(row) }}
          </span>
          <Tag
            size="compact"
            variant="secondary"
            class="bg-[var(--color-chip-bg)]"
            :class="discussionToneClass(DISCUSSION_STATUS_META[row.status].tone)"
            data-testid="discussion-status"
          >
            {{ t(`shell.discussion.status.${DISCUSSION_STATUS_META[row.status].key}`) }}
          </Tag>
        </Button>

        <div v-if="expandedId === row.id" class="flex flex-col gap-1 px-1">
          <p v-if="detailError" class="m-0 break-words text-[11px] text-[var(--color-err)]" role="alert">
            {{ detailError }}
          </p>
          <DiscussionDetail
            v-if="detail && detail.id === row.id"
            :discussion="detail"
            :pending="pending"
            :action-error="actionError"
            @cancel="act('cancel')"
            @finish="act('finish')"
            @retry="act('retry')"
            @to-task="openTaskForm"
          />
        </div>
      </template>

    </div>

    <TaskForm v-model:open="taskFormOpen" :prefill="taskPrefill" />
  </section>
</template>
