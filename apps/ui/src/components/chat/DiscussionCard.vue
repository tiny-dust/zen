<script setup lang="ts">
import { ChevronDown } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { discussionRoundCount } from "./discussion-cards";
import TeamDiscussionBoard from "@/components/chat/TeamDiscussionBoard.vue";
import DiscussionDetail from "@/components/session/DiscussionDetail.vue";
import { conclusionToTaskPrefill } from "@/components/session/discussion-draft";
import { Button } from "@/components/ui/button";

import type { Discussion, DiscussionSummary } from "@vela/shared";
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
const errorInRound = computed(() => {
  const round = discussionRoundCount(props.summary);
  return !!props.summary.error && round > props.summary.completedRounds
    && !props.summary.roundSummaries?.some(record => record.round === round && record.summary);
});
const detail = ref<Discussion | null>(null);
const loadingDetail = ref(false);
const detailError = ref("");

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

// 固定结果重开时复用。讨论推进后让在途请求失效，仅展开的卡片需要重新读取。
let revision = 0;
watch(
  [() => props.summary.id, () => props.summary.sessionId, () => props.summary.status,
    () => props.summary.postCount, () => props.summary.completedRounds],
  () => {
    revision++;
    detail.value = null;
    loadingDetail.value = false;
    detailError.value = "";
    if (expanded.value) void loadDetail();
  },
);

async function loadDetail() {
  if (detail.value || loadingDetail.value) return;
  const { id, sessionId } = props.summary;
  const request = ++revision;
  loadingDetail.value = true;
  detailError.value = "";
  try {
    const full = await window.vela?.discussions?.get(id);
    if (request !== revision) return;
    if (full?.id === id && full.sessionId === sessionId) detail.value = full;
    else detailError.value = t("chat.teamBoard.missing");
  } catch (err) {
    if (request === revision) {
      detailError.value = t("shell.discussion.loadFailed", { error: err instanceof Error ? err.message : String(err) });
    }
  } finally {
    if (request === revision) loadingDetail.value = false;
  }
}

function toggle() {
  expanded.value = !expanded.value;
  if (expanded.value) void loadDetail();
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
    class="flex flex-col gap-1.5"
    :data-testid="live ? 'team-live-card' : 'discussion-card'"
    :data-discussion-id="summary.id"
  >
    <TeamDiscussionBoard :summary="summary" :pending-asks="pendingAsks">
      <template v-if="!expanded" #preview>
        <div v-if="preview" class="flex min-w-0 items-baseline gap-2 text-xs text-[var(--color-mut)]">
          <strong class="shrink-0 font-semibold text-[var(--color-txt)]">
            {{ t(`shell.discussion.conclusion.${preview.key}`) }}
          </strong>
          <span class="min-w-0 line-clamp-2 break-words" :title="preview.items.join(' · ')">{{ preview.items.join(" · ") }}</span>
          <span v-if="preview.extra > 0" class="shrink-0">{{ t("chat.discussionCard.more", { n: preview.extra }) }}</span>
        </div>
        <p v-else-if="!live && !errorInRound && summary.status !== 'cancelled'" class="m-0 break-words text-xs text-[var(--color-dim)]">
          {{ summary.error || t("chat.discussionCard.emptyConsensus") }}
        </p>
      </template>
      <template #toggle>
        <Button
          type="button" variant="ghost" size="xs" class="text-[var(--color-mut)]"
          :aria-expanded="expanded"
          :aria-controls="`discussion-card-body-${summary.id}`"
          :aria-label="t(expanded ? 'chat.discussionCard.collapse' : 'chat.discussionCard.open', { topic: summary.topic })"
          data-testid="discussion-card-toggle"
          @click="toggle"
        >
          <ChevronDown class="size-3.5" :class="{ 'rotate-180': expanded }" aria-hidden="true" />
          {{ t("chat.discussionCard.kind") }}
        </Button>
      </template>
    </TeamDiscussionBoard>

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
        presentation="timeline"
        pending=""
        action-error=""
        @to-task="onToTask"
      />
    </div>
  </div>
</template>
