<script setup lang="ts">
import { IconArrowUpRight as ArrowUpRight, IconRotate as RotateCcw } from "@tabler/icons-vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { discussionRoundCount } from "@/components/chat/discussion-cards";
import {
  DISCUSSION_STATUS_META,
  discussionToneClass,
  groupPostsByRound,
} from "@/components/session/discussion-draft";
import { Button } from "@/components/ui/button";

import type { Discussion } from "@vela/shared";

/**
 * 一场讨论的展开内容：状态/主持人、逐轮发言、结论卡、操作按钮。
 * 只渲染主进程返回的数据，不推断、不补写；按钮可用性由状态决定。
 */
const props = defineProps<{
  discussion: Discussion;
  /** 在途操作：同一时刻只允许一个（重复点击不会发第二次请求） */
  pending: "" | "cancel" | "finish" | "retry";
  actionError: string;
  /** 会话面板处理进程控制，时间线可转任务。三处都可重试已失败的总结。 */
  presentation?: "timeline" | "panel";
}>();

const emit = defineEmits<{
  finish: [];
  cancel: [];
  retry: [];
  toTask: [];
}>();

const { t } = useI18n();

const meta = computed(() => DISCUSSION_STATUS_META[props.discussion.status]);
const currentRound = computed(() => discussionRoundCount(props.discussion));
const rounds = computed(() => groupPostsByRound(props.discussion.posts).map(round => ({
  ...round,
  summary: props.discussion.roundSummaries?.find(item => item.round === round.round)?.summary,
})));
const hasOkPost = computed(() =>
  props.discussion.posts.some((post) => post.status === "ok" && post.text.trim()),
);
const active = computed(
  () => props.discussion.status === "running" || props.discussion.status === "summarizing",
);
const canFinish = computed(() => !props.presentation && props.discussion.status === "running" && hasOkPost.value);
const canCancel = computed(() => !props.presentation && active.value);
const retrying = ref(false);
const retryError = ref("");
watch(() => [props.discussion.id, props.discussion.generation, props.discussion.status], () => {
  retrying.value = false;
  retryError.value = "";
});

// 会话面板已有统一操作入口。时间线和右栏由各自的 discussion_updated 订阅刷新详情。
async function retrySummary() {
  if (props.pending || retrying.value || props.discussion.status !== "summary_failed") return;
  if (!props.presentation) return emit("retry");
  const { id, generation } = props.discussion;
  const bridge = window.vela?.discussions;
  if (!bridge?.retrySummary) return;
  retrying.value = true;
  retryError.value = "";
  try {
    await bridge.retrySummary(id);
  } catch (cause) {
    if (props.discussion.id === id && props.discussion.generation === generation) {
      retryError.value = t("shell.discussion.actionFailed", { error: cause instanceof Error ? cause.message : String(cause) });
    }
  } finally {
    if (props.discussion.id === id && props.discussion.generation === generation) retrying.value = false;
  }
}
const canRetry = computed(() => !props.presentation || !!window.vela?.discussions?.retrySummary);
const canToTask = computed(() => props.presentation !== "panel" && Boolean(props.discussion.conclusion));
</script>

<template>
  <div
    class="flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere]"
    :class="presentation !== 'panel' && 'rounded-[var(--radius-sm)] border border-[var(--color-line)] bg-[var(--color-code-bg)] p-2'"
    data-testid="discussion-detail"
  >
    <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--color-mut)]">
      <span :class="discussionToneClass(meta.tone)">{{ t(`shell.discussion.status.${meta.key}`) }}</span>
      <span v-if="currentRound">{{ t("shell.discussion.roundsProgress", { done: currentRound, total: discussion.rounds }) }}</span>
      <span class="truncate">
        {{ t("shell.discussion.hostLine", { host: discussion.members.find((item) => item.id === discussion.hostId)?.name ?? discussion.hostId }) }}
      </span>
    </div>

    <p
      v-if="discussion.status === 'failed'"
      class="m-0 break-words px-0 text-[11px] text-[var(--color-err)]"
      role="status"
    >
      {{ t("shell.discussion.failedReason", { error: discussion.error ?? "" }) }}
    </p>
    <div v-else-if="discussion.status === 'summary_failed'" class="flex flex-wrap items-center gap-2">
      <span class="min-w-0 break-words text-xs text-[var(--color-mut)]" role="status">
        {{ t("shell.discussion.summaryFailedReason", { error: discussion.error ?? "" }) }}
      </span>
      <Button v-if="canRetry" type="button" variant="outline" size="xs" class="gap-1"
        :disabled="!!pending || retrying" data-testid="discussion-retry" @click="retrySummary">
        <RotateCcw class="size-3" aria-hidden="true" />
        {{ retrying || pending === "retry" ? t("shell.discussion.retrying") : t("shell.discussion.retrySummary") }}
      </Button>
      <span v-if="retryError || actionError" class="w-full text-xs text-[var(--color-err)]" role="alert">
        {{ retryError || actionError }}
      </span>
    </div>
    <p
      v-else-if="discussion.status === 'interrupted'"
      class="m-0 break-words text-[11px] text-[var(--agent-approval)]"
      role="status"
    >
      {{ t("shell.discussion.interrupted") }}
    </p>

    <p v-if="!rounds.length && active" class="m-0 text-[11px] text-[var(--color-dim)]">
      {{ t("shell.discussion.postsEmpty") }}
    </p>

    <div v-for="round in rounds" :key="round.round" class="flex flex-col gap-1.5">
      <p class="m-0 text-[10px] font-medium tracking-wide text-[var(--color-dim)]">
        {{ t("shell.discussion.roundTitle", { round: round.round }) }}
      </p>
      <p v-if="round.summary" class="m-0 whitespace-pre-wrap break-words text-xs leading-relaxed text-[var(--color-txt)]">
        {{ round.summary }}
      </p>
      <div
        v-for="post in round.posts"
        :key="post.id"
        class="flex flex-col gap-0.5 border-l border-[var(--color-line)] pl-2"
      >
        <span class="text-[11px] font-medium text-[var(--color-txt)]">
          {{ post.memberName }}
        </span>
        <p
          v-if="post.status === 'ok'"
          class="m-0 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-[var(--color-mut)]"
        >
          {{ post.text }}
        </p>
        <p v-if="post.status === 'failed'" class="m-0 break-words text-[11px] text-[var(--color-err)]">
          {{ t("shell.discussion.postFailed", { error: post.error ?? "" }) }}
        </p>
        <p v-if="post.truncated" class="m-0 text-[10px] text-[var(--color-dim)]">
          {{ t("shell.discussion.postTruncated") }}
        </p>
      </div>
    </div>

    <div
      v-if="discussion.conclusion"
      class="flex flex-col gap-1.5 rounded-[var(--radius-sm)] border border-[var(--color-line)] p-2"
      data-testid="discussion-conclusion"
    >
      <div class="flex min-w-0 flex-wrap items-center justify-between gap-1">
        <span class="text-[11px] font-semibold text-[var(--color-txt-strong)]">
          {{ t("shell.discussion.conclusion.title") }}
        </span>
        <span class="text-[10px] text-[var(--color-dim)]">
          {{
            t("shell.discussion.conclusion.coveredRounds", {
              done: discussion.conclusion.coveredRounds,
              total: discussion.rounds,
            })
          }}
        </span>
      </div>

      <div v-if="discussion.conclusion.consensus.length" class="flex flex-col gap-0.5">
        <span class="text-[10px] font-medium text-[var(--color-dim)]">
          {{ t("shell.discussion.conclusion.consensus") }}
        </span>
        <p
          v-for="(item, index) in discussion.conclusion.consensus"
          :key="`consensus-${index}`"
          class="m-0 break-words text-[11px] leading-relaxed text-[var(--color-mut)]"
        >
          · {{ item }}
        </p>
      </div>

      <div v-if="discussion.conclusion.disagreements.length" class="flex flex-col gap-1">
        <span class="text-[10px] font-medium text-[var(--color-dim)]">
          {{ t("shell.discussion.conclusion.disagreements") }}
        </span>
        <div
          v-for="(item, index) in discussion.conclusion.disagreements"
          :key="`disagreement-${index}`"
          class="flex flex-col gap-0.5"
        >
          <span class="break-words text-[11px] text-[var(--color-txt)]">{{ item.topic }}</span>
          <p
            v-for="(position, positionIndex) in item.positions"
            :key="`position-${index}-${positionIndex}`"
            class="m-0 break-words pl-2 text-[11px] leading-relaxed text-[var(--color-mut)]"
          >
            {{
              t("shell.discussion.conclusion.positionLine", {
                name: position.memberName,
                stance: position.stance,
              })
            }}
          </p>
        </div>
      </div>

      <div v-if="discussion.conclusion.actions.length" class="flex flex-col gap-0.5">
        <span class="text-[10px] font-medium text-[var(--color-dim)]">
          {{ t("shell.discussion.conclusion.actions") }}
        </span>
        <p
          v-for="(item, index) in discussion.conclusion.actions"
          :key="`action-${index}`"
          class="m-0 break-words text-[11px] leading-relaxed text-[var(--color-mut)]"
        >
          · {{ item }}
        </p>
      </div>

      <div v-if="discussion.conclusion.openQuestions.length" class="flex flex-col gap-0.5">
        <span class="text-[10px] font-medium text-[var(--color-dim)]">
          {{ t("shell.discussion.conclusion.openQuestions") }}
        </span>
        <p
          v-for="(item, index) in discussion.conclusion.openQuestions"
          :key="`question-${index}`"
          class="m-0 break-words text-[11px] leading-relaxed text-[var(--color-mut)]"
        >
          · {{ item }}
        </p>
      </div>

      <div class="flex flex-col gap-0.5">
        <span class="text-[10px] font-medium text-[var(--color-dim)]">
          {{ t("shell.discussion.conclusion.participation") }}
        </span>
        <p
          v-for="item in discussion.conclusion.participation.present"
          :key="`present-${item.memberId}`"
          class="m-0 break-words text-[11px] leading-relaxed text-[var(--color-mut)]"
        >
          {{
            t("shell.discussion.conclusion.presentLine", {
              name: item.memberName,
              posts: item.posts,
            })
          }}
        </p>
        <p
          v-for="item in discussion.conclusion.participation.absent"
          :key="`absent-${item.memberId}`"
          class="m-0 break-words text-[11px] leading-relaxed text-[var(--color-err)]"
        >
          {{
            t("shell.discussion.conclusion.absentLine", {
              name: item.memberName,
              reason: item.reason,
            })
          }}
        </p>
      </div>
    </div>

    <p v-if="actionError && discussion.status !== 'summary_failed'" class="m-0 break-words text-[11px] text-[var(--color-err)]" role="alert">
      {{ actionError }}
    </p>

    <div v-if="canFinish || canCancel || canToTask" class="flex flex-wrap items-center gap-1">
      <Button
        v-if="canFinish"
        variant="outline"
        size="xs"
        class="text-[11px]"
        :disabled="pending === 'finish'"
        data-testid="discussion-finish"
        @click="emit('finish')"
      >
        {{ pending === "finish" ? t("shell.discussion.finishing") : t("shell.discussion.finish") }}
      </Button>
      <Button
        v-if="canCancel"
        variant="ghost"
        size="xs"
        class="text-[11px] text-[var(--color-mut)] hover:text-[var(--color-danger-fg)]"
        :disabled="pending === 'cancel'"
        data-testid="discussion-cancel"
        @click="emit('cancel')"
      >
        {{ pending === "cancel" ? t("shell.discussion.cancelling") : t("shell.discussion.cancel") }}
      </Button>
      <Button
        v-if="canToTask"
        variant="secondary"
        size="xs"
        class="gap-1 text-[11px]"
        data-testid="discussion-to-task"
        @click="emit('toTask')"
      >
        <ArrowUpRight class="size-3" aria-hidden="true" />
        {{ t("shell.discussion.toTask") }}
      </Button>
    </div>
  </div>
</template>
