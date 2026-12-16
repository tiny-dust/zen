<script setup lang="ts">
import { ArrowLeft, GitBranch, MessageCircle } from "@lucide/vue";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { discussionRoundCount } from "@/components/chat/discussion-cards";
import DiscussionDetail from "@/components/session/DiscussionDetail.vue";
import { DISCUSSION_STATUS_META, isActiveDiscussion } from "@/components/session/discussion-draft";
import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/tag";
import { useChatStore } from "@/stores/chat";
import { useRightPanelStore } from "@/stores/right-panel";

import type { Discussion } from "@vela/shared";

const { t } = useI18n();
const chat = useChatStore();
const panel = useRightPanelStore();
const detail = ref<Discussion | null>(null);
const loading = ref(false);
const error = ref("");
const body = ref<HTMLElement>();
let revision = 0;
let unsubscribe: (() => void) | undefined;

const target = computed(() => panel.discussionTarget?.sessionId === chat.sessionId ? panel.discussionTarget : null);
const filtered = computed(() => !!(target.value?.memberId || target.value?.round));
const member = computed(() => detail.value?.members.find(item => item.id === target.value?.memberId));
const memberState = computed(() => detail.value?.memberStates?.find(item => item.memberId === target.value?.memberId));
const roundCount = computed(() => detail.value ? discussionRoundCount(detail.value) : 0);
const visibleRounds = computed(() => {
  const data = detail.value;
  if (!data) return [];
  const { memberId, round } = target.value ?? {};
  const indices = round ? [round] : Array.from({ length: roundCount.value }, (_, index) => index + 1);
  return indices.map(index => ({
    round: index,
    summary: data.roundSummaries?.find(item => item.round === index)?.summary,
    posts: data.posts.filter(post => post.round === index && (!memberId || post.memberId === memberId)),
  }));
});

async function load() {
  const selected = target.value;
  const request = ++revision;
  error.value = "";
  loading.value = !!selected;
  if (!selected) return;
  try {
    const next = await window.vela?.discussions?.get(selected.discussionId);
    if (request !== revision) return;
    detail.value = next?.id === selected.discussionId && next.sessionId === selected.sessionId ? next : null;
  } catch (cause) {
    if (request === revision) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (request === revision) loading.value = false;
  }
}

// 切换同场的轮次和成员只改变筛选。实时刷新时保留原文与阅读位置。
watch([() => target.value?.sessionId, () => target.value?.discussionId], () => {
  detail.value = null;
  void load();
}, { immediate: true });
watch(target, () => { if (body.value) body.value.scrollTop = 0; });
onMounted(() => {
  unsubscribe = window.vela?.discussions?.onUpdated?.(item => {
    if (item.id === target.value?.discussionId && item.sessionId === chat.sessionId) void load();
  });
});
onUnmounted(() => { revision++; unsubscribe?.(); });

function showAll() {
  if (!target.value) return;
  panel.openDiscussion({ sessionId: target.value.sessionId, discussionId: target.value.discussionId });
}

function showRound(round: number) {
  if (!target.value) return;
  panel.openDiscussion({ sessionId: target.value.sessionId, discussionId: target.value.discussionId, round });
}
</script>

<template>
  <section class="team-detail flex h-full min-h-0 flex-col overflow-hidden" :aria-label="t('chat.teamBoard.panelTitle')">
    <header class="flex shrink-0 items-center gap-2 border-b border-[var(--color-line)] px-2 py-2">
      <Button v-if="filtered" variant="ghost" size="icon-sm" :aria-label="t('chat.teamBoard.showAll')" @click="showAll">
        <ArrowLeft class="size-4" />
      </Button>
      <div class="min-w-0 flex-1">
        <p v-if="detail" class="m-0 text-xs text-[var(--color-dim)]">{{ t("chat.teamBoard.panelTitle") }}</p>
        <h2 class="m-0 truncate text-[13px] font-semibold text-[var(--color-txt-strong)]" :title="detail?.topic">
          {{ detail?.topic || t("chat.teamBoard.panelTitle") }}
        </h2>
      </div>
      <Button variant="ghost" size="icon-sm" :title="t('chat.teamBoard.trace')" :aria-label="t('chat.teamBoard.trace')" @click="panel.ensureTab('trace')">
        <GitBranch class="size-4" />
      </Button>
    </header>
    <nav v-if="target?.round && roundCount > 1" :aria-label="t('chat.teamBoard.rounds')" class="round-nav">
      <Button
        v-for="n in roundCount" :key="n" variant="ghost" size="sm"
        :aria-current="target.round === n ? 'true' : undefined" @click="showRound(n)"
      >
        {{ t("chat.teamBoard.roundLabel", { round: n }) }}
      </Button>
    </nav>
    <div ref="body" class="min-h-0 flex-1 overflow-y-auto p-3 text-[length:var(--font-size-sm)] leading-relaxed [overflow-wrap:anywhere]">
      <div v-if="error" role="alert">
        <p class="text-[var(--color-err)]">{{ t("shell.discussion.loadFailed", { error }) }}</p>
        <Button variant="outline" size="sm" @click="load">{{ t("common.retry") }}</Button>
      </div>
      <p v-if="!detail && loading" class="text-[var(--color-mut)]" role="status">{{ t("chat.discussionCard.loadingDetail") }}</p>
      <p v-else-if="!detail && !error" class="text-[var(--color-mut)]" role="status">{{ t("chat.teamBoard.missing") }}</p>
      <DiscussionDetail v-else-if="detail && !filtered" :discussion="detail" presentation="panel" pending="" action-error="" />
      <template v-else-if="detail">
        <div class="mb-3 flex flex-wrap items-center gap-2">
          <Tag size="compact" variant="outline">{{ t(`shell.discussion.status.${DISCUSSION_STATUS_META[detail.status].key}`) }}</Tag>
          <span v-if="roundCount && !target?.round" class="text-[var(--color-dim)]">
            {{ t("chat.teamBoard.roundProgress", { done: roundCount, total: detail.rounds }) }}
          </span>
        </div>
        <div v-if="member" class="mb-3 rounded-[var(--radius-sm)] border border-[var(--color-line)] bg-[var(--color-sunken)] p-2">
          <p class="m-0 text-[13px] font-semibold text-[var(--color-txt)]">{{ member.name }}</p>
          <p v-if="member.role" class="m-0 mt-1 text-[var(--color-mut)]">{{ member.role }}</p>
          <p v-if="memberState" class="m-0 mt-1 text-[var(--color-dim)]">
            {{ t("chat.teamBoard.state." + memberState.status) }}
            <span v-if="memberState.error" class="text-[var(--color-err)]">{{ memberState.error }}</span>
          </p>
        </div>
        <article v-for="item in visibleRounds" :key="item.round" class="mb-4 flex flex-col gap-2">
          <h3 v-if="!target?.round || roundCount < 2" class="m-0 text-[13px] font-semibold text-[var(--color-txt)]">{{ t("chat.teamBoard.roundLabel", { round: item.round }) }}</h3>
          <p v-if="item.summary" class="round-summary">{{ item.summary }}</p>
          <div v-for="post in item.posts" :key="post.id" class="team-post">
            <p class="m-0 flex items-center gap-1 font-medium text-[var(--color-txt)]">
              <MessageCircle class="size-3 shrink-0" />{{ post.memberName }}
            </p>
            <p class="m-0 whitespace-pre-wrap" :class="post.status === 'failed' ? 'text-[var(--color-err)]' : 'text-[var(--color-mut)]'">
              {{ post.status === "failed" ? t("shell.discussion.postFailed", { error: post.error ?? "" }) : post.text }}
            </p>
            <span v-if="post.truncated" class="text-[var(--color-dim)]">{{ t("shell.discussion.postTruncated") }}</span>
          </div>
          <p v-if="!item.posts.length && !item.summary" class="m-0 text-[var(--color-dim)]">
            {{ isActiveDiscussion(detail.status) ? t("chat.teamBoard.awaitingRound") : detail.error || t("chat.teamBoard.missing") }}
          </p>
        </article>
      </template>
    </div>
  </section>
</template>

<style scoped>
.round-nav {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 8px 12px;
  background: var(--color-sunken);
  border-bottom: 1px solid var(--color-line);
  color: var(--color-mut);
}
.round-nav [aria-current] {
  background: color-mix(in srgb, var(--agent-success) 10%, var(--color-main-bg));
  border-color: color-mix(in srgb, var(--agent-success) 40%, var(--color-line));
  color: var(--agent-success);
}
.round-summary {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--color-line);
  background: var(--color-sunken);
  color: var(--color-txt);
  white-space: pre-wrap;
}
.team-post {
  display: grid;
  gap: 4px;
  padding: 4px 2px;
}
.team-post + .team-post { border-top: 1px solid var(--color-line-soft); padding-top: 12px; }
</style>
