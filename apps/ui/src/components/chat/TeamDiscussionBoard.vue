<script setup lang="ts">
import { ArrowRight, ArrowUpRight, MessagesSquare } from "@lucide/vue";
import { useIntervalFn } from "@vueuse/core";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import robotGlyph from "@/assets/figma-expert-robot.svg";
import { discussionRoundCount } from "@/components/chat/discussion-cards";
import { DISCUSSION_STATUS_META, isActiveDiscussion } from "@/components/session/discussion-draft";
import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/tag";
import { userScrollBehavior } from "@/lib/motion";
import { fmtTime } from "@/lib/tasks";
import { formatDuration } from "@/lib/trace/format";
import { useLayoutStore } from "@/stores/layout";
import { useRightPanelStore } from "@/stores/right-panel";

import type { DiscussionSummary } from "@vela/shared";

const props = defineProps<{ summary: DiscussionSummary; pendingAsks?: number }>();
const { t } = useI18n();
const panel = useRightPanelStore();
const layout = useLayoutStore();
const selected = computed(() => {
  const target = panel.discussionTarget;
  if (layout.rightCollapsed || panel.activeTab?.kind !== "discussion" ||
    target?.sessionId !== props.summary.sessionId || target.discussionId !== props.summary.id) return;
  return target;
});

const running = computed(() => isActiveDiscussion(props.summary.status));
const currentRound = computed(() => discussionRoundCount(props.summary));
const meta = computed(() => DISCUSSION_STATUS_META[props.summary.status]);
const statusLabel = computed(() => t(`shell.discussion.status.${meta.value.key}`));

// 历史画板不启动计时器，终态冻结在真实结束时间。
const now = ref(Date.now());
const timer = useIntervalFn(() => { now.value = Date.now(); }, 1000, { immediate: false, immediateCallback: true });
watch(running, active => active ? timer.resume() : timer.pause(), { immediate: true });
const elapsed = computed(() => {
  const end = running.value ? now.value : props.summary.finishedAt;
  return end == null ? "" : formatDuration(Math.max(0, Math.floor((end - props.summary.createdAt) / 1000) * 1000));
});

function position(index: number, count: number) {
  const angle = count === 2 ? Math.PI * (1 - index) : Math.PI * (2 * index / count - 0.5);
  return { x: 50 + 38 * Math.cos(angle), y: 50 + 37 * Math.sin(angle) };
}

const experts = computed(() => props.summary.members.map((member, index) => {
  const state = props.summary.memberStates?.find(item => item.memberId === member.id);
  const status = state?.status ?? (running.value ? "waiting" : "done");
  return { ...member, status, error: state?.error, position: position(index, props.summary.members.length) };
}));

const history = computed(() => {
  const summary = props.summary;
  const records = new Map(summary.roundSummaries?.map(item => [item.round, item]));
  return Array.from({ length: currentRound.value }, (_, index) => {
    const round = index + 1;
    const record = records.get(round);
    const start = index ? records.get(index)?.createdAt : summary.createdAt;
    return {
      round,
      text: record?.summary || (round > summary.completedRounds
        ? summary.error || t("chat.teamBoard.awaitingRound")
        : undefined),
      duration: record && start != null && record.createdAt > start ? formatDuration(record.createdAt - start) : "",
      state: round <= summary.completedRounds ? t("chat.teamBoard.roundFinished") : statusLabel.value,
    };
  });
});

function open(memberId?: string, round?: number) {
  panel.openDiscussion({ sessionId: props.summary.sessionId, discussionId: props.summary.id, memberId, round });
}

function showAsks() {
  const card = document.querySelector<HTMLElement>('[data-testid="team-ask-card"]');
  card?.scrollIntoView({ block: "nearest", behavior: userScrollBehavior() });
  card?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled)')?.focus({ preventScroll: true });
}
</script>

<template>
  <section class="team-board" :data-tone="meta.tone" data-testid="team-discussion-board">
    <header class="team-board-head">
      <Tag size="compact" variant="outline" class="team-board-kind">{{ t("chat.teamBoard.meeting") }}</Tag>
      <strong>{{ t("chat.teamBoard.collaboration") }}</strong>
      <span class="team-board-count">{{ t("chat.teamBoard.memberCount", { count: summary.members.length }) }}</span>
    </header>

    <div
      class="team-board-stage" role="group" :aria-label="t('chat.teamBoard.experts')"
      :class="{ dense: experts.length > 6, wide: experts.length < 6, pair: experts.length === 2 }"
    >
      <svg class="team-board-links" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <line
          v-for="expert in experts" :key="expert.id" :data-state="expert.status"
          x1="50" y1="50" :x2="expert.position.x" :y2="expert.position.y" vector-effect="non-scaling-stroke"
        />
      </svg>
      <div class="team-board-hub">
        <span class="team-board-progress" role="status" data-testid="discussion-card-status">
          <span class="team-board-progress-dot" aria-hidden="true" />
          <span>
            <template v-if="currentRound">{{ t("chat.teamBoard.roundProgress", { done: currentRound, total: summary.rounds }) }} · </template>{{ statusLabel }}
          </span>
        </span>
        <strong :title="summary.topic">{{ summary.topic }}</strong>
        <div class="team-board-meta" data-testid="discussion-card-meta" :title="fmtTime(summary.finishedAt)">
          <span><MessagesSquare class="size-3" aria-hidden="true" />{{ t("chat.teamBoard.posts", { count: summary.postCount }) }}</span>
          <span v-if="elapsed">{{ t("chat.band.elapsed", { value: elapsed }) }}</span>
        </div>
      </div>
      <Button
        v-for="expert in experts" :key="expert.id" type="button" variant="ghost" size="xs"
        class="team-expert" :data-state="expert.status"
        :style="{ left: expert.position.x + '%', top: expert.position.y + '%' }"
        :aria-current="selected?.memberId === expert.id ? 'true' : undefined"
        :aria-label="t('chat.teamBoard.openExpert', { name: expert.name, status: t('chat.teamBoard.state.' + expert.status) })"
        :title="[expert.name, expert.error || expert.role].filter(Boolean).join(' · ')"
        @click="open(expert.id)"
      >
        <span class="team-expert-ring">
          <span class="team-expert-avatar"><img :src="robotGlyph" alt="" width="13" height="13" /></span>
        </span>
        <span class="team-expert-label">
          <span class="team-expert-name">{{ expert.name }}</span>
          <span class="team-expert-state">{{ t("chat.teamBoard.state." + expert.status) }}</span>
        </span>
      </Button>
    </div>

    <div v-if="history.length" role="group" :aria-label="t('chat.teamBoard.rounds')">
      <div class="team-board-history-head">
        <strong>{{ t("chat.teamBoard.history") }}</strong>
        <span>{{ t("chat.teamBoard.historyHint") }}</span>
      </div>
      <div class="team-board-rounds">
        <Button
          v-for="item in history" :key="item.round" type="button" variant="ghost" size="xs" class="team-round"
          :aria-current="selected?.round === item.round ? 'true' : undefined"
          :aria-label="t('chat.teamBoard.openRound', { round: item.round })"
          :title="item.text" @click="open(undefined, item.round)"
        >
          <span class="team-round-head">
            <span class="team-round-index">{{ t("chat.teamBoard.roundLabel", { round: item.round }) }}</span>
            <span v-if="item.duration">{{ item.duration }}</span>
          </span>
          <span v-if="item.text" class="team-round-summary">{{ item.text }}</span>
          <span class="team-round-foot">
            <span>{{ item.state }}</span>
            <span>{{ t("chat.teamBoard.details") }}<ArrowRight class="size-3" aria-hidden="true" /></span>
          </span>
        </Button>
      </div>
    </div>

    <slot name="preview" />
    <footer class="team-board-foot">
      <slot name="toggle" />
      <Button v-if="running && pendingAsks" type="button" variant="ghost" size="xs" class="team-board-asks" @click="showAsks">
        {{ t("chat.teamBoard.pendingAsks", { count: pendingAsks }) }}
      </Button>
      <Button type="button" variant="ghost" size="xs" class="team-board-detail" @click="open()">
        {{ t("chat.teamBoard.allDetails") }}<ArrowUpRight class="size-3" aria-hidden="true" />
      </Button>
    </footer>
  </section>
</template>

<style scoped>
.team-board {
  --status: var(--agent-success);
  container-type: inline-size;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
  min-width: 0;
  padding: clamp(10px, 2%, 16px);
  border: 1px solid var(--color-line);
  border-radius: var(--radius-lg);
  background: var(--color-main-bg);
  color: var(--color-txt);
  font-size: var(--font-size-xs);
}
.team-board[data-tone="err"] { --status: var(--agent-danger); }
.team-board[data-tone="warn"] { --status: var(--agent-approval); }
.team-board[data-tone="muted"] { --status: var(--color-dim); }
.team-board-head, .team-board-history-head, .team-board-foot, .team-round-head, .team-round-foot {
  display: flex;
  align-items: center;
  gap: 8px;
}
.team-board-head strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--font-size-sm); }
.team-board-kind, .team-board-progress {
  border: 1px solid color-mix(in srgb, var(--status) 26%, transparent);
  background: color-mix(in srgb, var(--status) 10%, var(--color-main-bg));
  color: var(--status);
  font-weight: 600;
}
.team-board-count { flex: none; margin-left: auto; color: var(--color-mut); }

.team-board-stage {
  position: relative;
  height: 330px;
  overflow: hidden;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-sunken);
}
.team-board-stage.dense { height: 400px; }
@container (min-width: 476px) {
  .team-board-stage.pair { height: 210px; }
  .team-board-stage.pair .team-board-hub { height: 78%; }
}
.team-board-links { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
[data-state="thinking"], [data-state="done"] { --node: var(--agent-success); }
[data-state="exchanging"] { --node: var(--agent-thinking); }
[data-state="failed"] { --node: var(--agent-danger); }
[data-state="waiting"] { --node: var(--color-dim); }
.team-board-links line { stroke: var(--node); stroke-dasharray: 4 4; opacity: 0.36; }
.team-board-links line[data-state="thinking"] { stroke-dasharray: none; opacity: 0.56; }
.team-board-hub, .team-expert {
  position: absolute;
  transform: translate(-50%, -50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
}
.team-board-hub {
  left: 50%;
  top: 50%;
  width: min(40%, 340px);
  height: 46%;
  gap: 7px;
  padding: 12px 3%;
  text-align: center;
  border: 1px dashed color-mix(in srgb, var(--status) 42%, var(--color-line));
  border-radius: 50%;
  background: var(--color-main-bg);
}
@container (min-width: 476px) {
  .wide .team-board-hub { width: min(46%, 340px); }
}
.team-board-progress {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 3px 9px;
  line-height: 1.35;
  border-radius: 999px;
  overflow-wrap: anywhere;
}
.team-board-progress-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.team-board-hub strong, .team-round-summary {
  display: -webkit-box;
  overflow: hidden;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.team-board-hub strong { font-size: var(--font-size-sm); line-height: 1.4; color: var(--color-txt-strong); }
.team-board-meta, .team-board-meta span, .team-round-foot span:last-child { display: inline-flex; gap: 4px; align-items: center; }
.team-board-meta { flex-wrap: wrap; justify-content: center; gap: 2px 10px; color: var(--color-dim); font-size: 11px; font-variant-numeric: tabular-nums; line-height: 1.4; }

.team-expert { width: min(22%, 136px); height: auto; gap: 4px; padding: 1px; border: none; background: transparent; }
.team-expert-ring, .team-expert-avatar { display: grid; place-items: center; border-radius: 50%; }
.team-expert-ring { position: relative; width: 38px; height: 38px; }
.team-expert-ring::before {
  content: "";
  position: absolute;
  inset: 0;
  border: 1px dashed color-mix(in srgb, var(--node) 60%, transparent);
  border-radius: inherit;
}
.team-expert-avatar { width: 24px; height: 24px; background: color-mix(in srgb, var(--node) 65%, var(--color-main-bg)); }
.team-expert[data-state="thinking"] .team-expert-avatar { box-shadow: 0 0 12px color-mix(in srgb, var(--node) 34%, transparent); }
.dark .team-expert-avatar { background: var(--node); }
.team-expert-label {
  display: flex;
  max-width: 100%;
  align-items: center;
  gap: 4px;
  padding: 3px 6px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-xs);
  background: var(--color-main-bg);
  line-height: 1.35;
  font-size: 11px;
}
.team-expert-name { max-width: 100%; overflow: hidden; text-overflow: ellipsis; color: var(--color-txt); font-weight: 600; }
.team-expert-label:lang(en) { flex-direction: column; gap: 0; }
.dense .team-expert-ring { width: 30px; height: 30px; }
.dense .team-expert-label { padding-block: 1px; line-height: 1.25; }
.team-expert-state { flex: none; color: var(--node); }
.team-expert:is(:hover, :focus-visible, [aria-current]) .team-expert-label { border-color: var(--node); }
.team-expert[aria-current] .team-expert-ring::before { border-style: solid; border-color: var(--node); }

.team-board-history-head { justify-content: space-between; margin-bottom: 7px; color: var(--color-mut); }
.team-board-history-head span { color: var(--color-dim); font-size: 11px; }
.team-board-rounds { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.team-round {
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  min-width: 0;
  height: auto;
  padding: 9px 10px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-sunken);
  color: var(--color-dim);
  font-size: 11px;
  font-weight: 400;
  line-height: 1.4;
  text-align: left;
  white-space: normal;
  transition: border-color var(--motion-fast), background-color var(--motion-fast);
}
.team-round:is(:hover, :focus-visible) { border-color: var(--color-line-strong); background: var(--color-menu-hover); }
.team-round[aria-current] { background: color-mix(in srgb, var(--agent-success) 8%, transparent); border-color: var(--agent-success); }
.team-round-head, .team-round-foot { flex-wrap: wrap; justify-content: space-between; gap: 2px 4px; font-variant-numeric: tabular-nums; }
.team-round-index { color: var(--agent-success); font-weight: 600; }
.team-round-summary { color: var(--color-txt); font-size: var(--font-size-xs); font-weight: 500; }
.team-round-foot { margin-top: auto; padding-top: 4px; border-top: 1px solid var(--color-line); }
.team-round-foot span:last-child, .team-board-detail { color: var(--agent-thinking); }
.team-board-foot { flex-wrap: wrap; gap: 4px; padding-top: 8px; border-top: 1px solid var(--color-line); }
.team-board-asks { color: var(--agent-approval); }
.team-board-detail { margin-left: auto; }

@media (prefers-reduced-motion: no-preference) {
  .team-board[data-tone="run"] .team-board-progress-dot { animation: team-pulse 1.8s ease-in-out infinite; }
  .team-board[data-tone="run"] .team-expert[data-state="thinking"] .team-expert-ring::before { animation: team-spin 10s linear infinite; }
}
@keyframes team-pulse { 50% { opacity: 0.45; } }
@keyframes team-spin { to { transform: rotate(1turn); } }

/* 按消息列宽度重排。标签过长时分两行，窄栏保留同一组可点成员。 */
@container (max-width: 560px) {
  .team-board-rounds { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .team-board-history-head span { display: none; }
}
@container (max-width: 475px) {
  .team-board-stage, .team-board-stage.dense {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(108px, 100%), 1fr));
    height: auto;
    gap: 8px;
    padding: 10px;
  }
  .team-board-links { display: none; }
  .team-board-hub, .team-expert { position: static; transform: none; min-width: 0; width: 100%; }
  .team-board-hub { grid-column: 1/-1; height: auto; border-radius: var(--radius-lg); }
  .team-expert-label { flex-direction: column; gap: 0; }
}
@container (max-width: 340px) {
  .team-board-rounds { grid-template-columns: minmax(0, 1fr); }
  .team-board-head strong { display: none; }
}
</style>
