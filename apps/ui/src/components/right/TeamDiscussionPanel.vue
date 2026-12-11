<script setup lang="ts">
import { IconArrowLeft, IconGitBranch, IconMessageCircle } from "@tabler/icons-vue";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/tag";
import { useChatStore } from "@/stores/chat";
import { useRightPanelStore } from "@/stores/right-panel";
import type { Discussion, DiscussionMember, DiscussionPost } from "@zen/shared";

const { t } = useI18n();
const chat = useChatStore();
const panel = useRightPanelStore();
const detail = ref<Discussion | null>(null);
const loading = ref(false);
const error = ref("");
let revision = 0;
let unsubscribe: (() => void) | undefined;

const target = computed(() => panel.discussionTarget);
const member = computed<DiscussionMember | undefined>(() =>
  detail.value?.members.find(item => item.id === target.value?.memberId),
);
const rounds = computed(() => {
  const data = detail.value;
  if (!data) return [];
  return Array.from({ length: data.rounds }, (_, index) => index + 1);
});
const visibleRounds = computed(() => target.value?.round ? rounds.value.filter(round => round === target.value?.round) : rounds.value);
function posts(round: number): DiscussionPost[] {
  return (detail.value?.posts ?? []).filter(post => post.round === round && (!target.value?.memberId || post.memberId === target.value.memberId));
}
function summary(round: number): string {
  return detail.value?.roundSummaries?.find(item => item.round === round)?.summary ?? "";
}
async function load() {
  const selected = target.value;
  const request = ++revision;
  detail.value = null;
  error.value = "";
  if (!selected || selected.sessionId !== chat.sessionId) return;
  loading.value = true;
  try {
    const next = await window.zen?.discussions?.get(selected.discussionId);
    if (request === revision) detail.value = next ?? null;
  } catch (cause) {
    if (request === revision) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (request === revision) loading.value = false;
  }
}
watch(() => [target.value?.sessionId, target.value?.discussionId, chat.sessionId], load, { immediate: true });
onMounted(() => {
  unsubscribe = window.zen?.discussions?.onUpdated?.(item => {
    if (item.id === target.value?.discussionId && item.sessionId === chat.sessionId) void load();
  });
});
onUnmounted(() => { revision++; unsubscribe?.(); });

function showAll() {
  if (!target.value) return;
  panel.openDiscussion({ sessionId: target.value.sessionId, discussionId: target.value.discussionId });
}
function showTrace() {
  panel.ensureTab("trace");
}
</script>

<template>
  <section class="team-detail flex h-full min-h-0 flex-col overflow-hidden" :aria-label="t('chat.teamBoard.panelTitle')">
    <header class="flex shrink-0 items-center gap-2 border-b border-[var(--color-line)] px-2 py-2">
      <Button v-if="target?.memberId || target?.round" variant="ghost" size="icon" class="size-7" :aria-label="t('chat.teamBoard.showAll')" @click="showAll"><IconArrowLeft class="size-4" /></Button>
      <div class="min-w-0 flex-1">
        <p class="m-0 text-[10px] text-[var(--color-dim)]">{{ t('chat.teamBoard.panelTitle') }}</p>
        <h2 class="m-0 truncate text-[13px] font-semibold text-[var(--color-txt-strong)]">{{ detail?.topic || t('chat.teamBoard.panelTitle') }}</h2>
      </div>
      <Button variant="ghost" size="icon" class="size-7" :title="t('chat.teamBoard.trace')" :aria-label="t('chat.teamBoard.trace')" @click="showTrace"><IconGitBranch class="size-4" /></Button>
    </header>
    <div class="min-h-0 flex-1 overflow-y-auto px-3 py-3">
      <p v-if="error" class="text-[12px] text-[var(--color-err)]" role="alert">{{ error }}</p>
      <p v-else-if="loading" class="text-[12px] text-[var(--color-mut)]" role="status">{{ t('chat.discussionCard.loadingDetail') }}</p>
      <template v-else-if="detail">
        <div class="mb-3 flex flex-wrap items-center gap-2">
          <Tag size="compact" variant="outline">{{ t(`shell.discussion.status.${detail.status}`) }}</Tag>
          <span class="text-[11px] text-[var(--color-dim)]">{{ t('chat.teamBoard.roundProgress', { done: detail.completedRounds, total: detail.rounds }) }}</span>
        </div>
        <div v-if="member" class="mb-3 rounded-[var(--radius-sm)] border border-[var(--color-line)] bg-[var(--color-code-bg)] p-2">
          <p class="m-0 text-[13px] font-semibold text-[var(--color-txt)]">{{ member.name }}</p>
          <p v-if="member.role" class="m-0 mt-1 text-[11px] leading-5 text-[var(--color-mut)]">{{ member.role }}</p>
          <p class="m-0 mt-1 text-[11px] text-[var(--color-dim)]">{{ t(`chat.teamBoard.state.${detail.memberStates?.find(item => item.memberId === target?.memberId)?.status ?? 'done'}`) }}</p>
        </div>
        <div v-for="round in visibleRounds" :key="round" class="mb-3 rounded-[var(--radius-sm)] border border-[var(--color-line)] bg-[var(--color-code-bg)] p-2">
          <h3 class="m-0 mb-2 text-[12px] font-semibold text-[var(--color-txt)]">{{ t('chat.teamBoard.roundLabel', { round }) }}</h3>
          <p v-if="summary(round)" class="m-0 mb-2 whitespace-pre-wrap text-[11px] leading-5 text-[var(--color-accent)]">{{ summary(round) }}</p>
          <div v-for="post in posts(round)" :key="post.id" class="mb-2 border-l-2 border-[var(--color-line-strong)] pl-2 last:mb-0">
            <p class="m-0 flex items-center gap-1 text-[11px] font-medium text-[var(--color-txt)]"><IconMessageCircle class="size-3" />{{ post.memberName }}</p>
            <p class="m-0 whitespace-pre-wrap break-words text-[11px] leading-5" :class="post.status === 'failed' ? 'text-[var(--color-err)]' : 'text-[var(--color-mut)]'">{{ post.status === 'failed' ? post.error : post.text }}</p>
          </div>
          <p v-if="!posts(round).length && !summary(round)" class="m-0 text-[11px] text-[var(--color-dim)]">{{ t('chat.teamBoard.awaitingRound') }}</p>
        </div>
        <div v-if="detail.conclusion && !target?.memberId && !target?.round" class="rounded-[var(--radius-sm)] border border-[var(--color-line)] p-2">
          <h3 class="m-0 mb-1 text-[12px] font-semibold text-[var(--color-txt)]">{{ t('shell.discussion.conclusion.title') }}</h3>
          <p v-for="(line, index) in detail.conclusion.consensus" :key="index" class="m-0 mb-1 text-[11px] leading-5 text-[var(--color-mut)]">{{ line }}</p>
        </div>
      </template>
    </div>
  </section>
</template>
