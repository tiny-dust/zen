<script setup lang="ts">
import { IconMessages as Messages } from "@tabler/icons-vue";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";

import DiscussionDetail from "@/components/session/DiscussionDetail.vue";
import TeamDiscussionBoard from "@/components/chat/TeamDiscussionBoard.vue";
import {
  DISCUSSION_STATUS_META,
  conclusionToTaskPrefill,
  discussionToneClass,
} from "@/components/session/discussion-draft";
import { fmtTime } from "@/lib/tasks";

import type { Discussion, DiscussionSummary } from "@zen/shared";
import type { TaskPrefill } from "@/lib/tasks";

/**
 * 聊天流里的群聊讨论摘要卡：折叠态给议题、状态、完成时间、轮次与结论前几条；
 * 展开时才按 id 拉整场（逐轮发言 + 结论四段复用 DiscussionDetail）。
 * 卡片只是展示：不写消息、不写模型历史，转任务也只打开预填表单。
 */
const props = defineProps<{
  summary: DiscussionSummary;
  pendingAsks?: number;
  live?: boolean;
}>();

const emit = defineEmits<{
  toTask: [prefill: TaskPrefill];
}>();

const { t } = useI18n();

const expanded = ref(false);
const detail = ref<Discussion | null>(null);
const loadingDetail = ref(false);
const detailError = ref("");

const meta = computed(() => DISCUSSION_STATUS_META[props.summary.status]);
const coveredRounds = computed(
  () => props.summary.conclusion?.coveredRounds ?? props.summary.completedRounds,
);
const metaLine = computed(() =>
  t("chat.discussionCard.meta", {
    members: props.summary.members.length,
    done: coveredRounds.value,
    total: props.summary.rounds,
    time: fmtTime(props.summary.finishedAt),
  }),
);

/** 共识前 3 条；没有共识退化为建议动作前 2 条；都空由模板兜底文案 */
const preview = computed(() => {
  const conclusion = props.summary.conclusion;
  const consensus = conclusion?.consensus ?? [];
  if (consensus.length) {
    return { key: "consensus" as const, items: consensus.slice(0, 3), extra: consensus.length - 3 };
  }
  const actions = conclusion?.actions ?? [];
  if (actions.length) {
    return { key: "actions" as const, items: actions.slice(0, 2), extra: actions.length - 2 };
  }
  return null;
});

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 展开才拉详情，成功一次即缓存；收起不清缓存 */
async function toggle() {
  if (expanded.value) {
    expanded.value = false;
    return;
  }
  expanded.value = true;
  const bridge = window.zen?.discussions;
  if (detail.value || loadingDetail.value || !bridge) {
    return;
  }
  loadingDetail.value = true;
  detailError.value = "";
  try {
    // 详情只认本卡讨论：id 不变才落到卡片，迟到的结果不会串到别的卡
    const id = props.summary.id;
    const full = await bridge.get(id);
    if (props.summary.id === id) {
      detail.value = full ?? null;
    }
  } catch (err) {
    detailError.value = t("shell.discussion.loadFailed", { error: errorText(err) });
  } finally {
    loadingDetail.value = false;
  }
}

/** 结论 → 任务表单：来源=当前会话，触发方式仍是 manual，创建与启动都由用户决定 */
function onToTask() {
  const current = detail.value;
  if (!current?.conclusion) {
    return;
  }
  emit("toTask", {
    ...conclusionToTaskPrefill(current, t),
    originSessionId: current.sessionId,
  });
}
</script>

<template>
  <div
    class="flex flex-col gap-1.5 rounded-[var(--radius-sm)] border border-[var(--color-line)] bg-[var(--color-code-bg)] px-2.5 py-2"
    :data-testid="live ? 'team-live-card' : 'discussion-card'"
    :data-discussion-id="live ? undefined : summary.id"
  >
    <button
      type="button"
      class="flex w-full min-w-0 items-center gap-1.5 text-left"
      :aria-expanded="expanded"
      :aria-controls="`discussion-card-body-${summary.id}`"
      :aria-label="
        t(expanded ? 'chat.discussionCard.collapse' : 'chat.discussionCard.open', {
          topic: summary.topic,
        })
      "
      data-testid="discussion-card-toggle"
      @click="toggle"
    >
      <Messages class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
      <span class="flex-none text-[10px] text-[var(--color-dim)]">
        {{ t("chat.discussionCard.kind") }}
      </span>
      <span class="min-w-0 flex-1 truncate text-[12px] text-[var(--color-txt)]" :title="summary.topic">
        {{ summary.topic }}
      </span>
      <Tag size="compact" variant="outline"
        class="flex-none bg-[var(--color-chip-bg)]"
        :class="discussionToneClass(meta.tone)"
        data-testid="discussion-card-status"
      >
        {{ t(`shell.discussion.status.${meta.key}`) }}
      </Tag>
    </button>

    <p class="m-0 text-[10px] text-[var(--color-dim)]" data-testid="discussion-card-meta">
      {{ metaLine }}
    </p>

    <TeamDiscussionBoard :summary="summary" :pending-asks="pendingAsks" />

    <div v-if="preview" class="flex flex-col gap-0.5">
      <p class="m-0 text-[10px] font-medium text-[var(--color-dim)]">
        {{ t(`shell.discussion.conclusion.${preview.key}`) }}
      </p>
      <p
        v-for="(item, index) in preview.items"
        :key="`preview-${index}`"
        class="m-0 truncate text-[11px] leading-relaxed text-[var(--color-mut)]"
        :title="item"
      >
        · {{ item }}
      </p>
      <p v-if="preview.extra > 0" class="m-0 text-[10px] text-[var(--color-dim)]">
        {{ t("chat.discussionCard.more", { n: preview.extra }) }}
      </p>
    </div>
    <p v-else class="m-0 text-[10px] text-[var(--color-dim)]">
      {{ t("chat.discussionCard.emptyConsensus") }}
    </p>

    <div v-if="expanded" :id="`discussion-card-body-${summary.id}`" class="flex flex-col gap-1">
      <p v-if="detailError" class="m-0 break-words text-[11px] text-[var(--color-err)]" role="alert">
        {{ detailError }}
      </p>
      <p v-else-if="loadingDetail" class="m-0 text-[11px] text-[var(--color-dim)]" role="status">
        {{ t("chat.discussionCard.loadingDetail") }}
      </p>
      <DiscussionDetail
        v-if="detail"
        :discussion="detail"
        pending=""
        action-error=""
        @to-task="onToTask"
      />
    </div>
  </div>
</template>
