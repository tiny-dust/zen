<script setup lang="ts">
import { ArrowRight, ArrowUpRight, MessagesSquare } from "@lucide/vue";
import { useIntervalFn } from "@vueuse/core";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import robotGlyph from "@/assets/figma-expert-robot.svg";
import { useAskNavigation } from "@/components/chat/ask-navigation";
import { discussionRoundCount } from "@/components/chat/discussion-cards";
import { DISCUSSION_STATUS_META, isActiveDiscussion } from "@/components/session/discussion-draft";
import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/tag";
import { fmtTime } from "@/lib/tasks";
import { formatDuration } from "@/lib/trace/format";
import { useLayoutStore } from "@/stores/layout";
import { useRightPanelStore } from "@/stores/right-panel";

import type { DiscussionSummary } from "@vela/shared";

const props = defineProps<{ summary: DiscussionSummary; pendingAsks?: number }>();
const { t } = useI18n();
const panel = useRightPanelStore();
const layout = useLayoutStore();
const asks = useAskNavigation();
const selected = computed(() => {
  const target = panel.discussionTarget;
  if (layout.rightCollapsed || panel.activeTab?.kind !== "discussion" ||
    target?.sessionId !== props.summary.sessionId || target.discussionId !== props.summary.id) return;
  return target;
});

const running = computed(() => isActiveDiscussion(props.summary.status));
const currentRound = computed(() => discussionRoundCount(props.summary));
const liveRound = computed(() => running.value && currentRound.value > props.summary.completedRounds
  ? currentRound.value : undefined);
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
  // 五人桌底部两席靠近桌心，放到同一基线，为双行状态留出空间。
  const y = count === 5 && (index === 2 || index === 3) ? 86 : 50 + 36 * Math.sin(angle);
  return { x: 50 + 38 * Math.cos(angle), y };
}

const experts = computed(() => props.summary.members.map((member, index) => {
  const state = props.summary.memberStates?.find(item => item.memberId === member.id);
  const status = props.summary.status === "cancelled" && (state?.status !== "done" && (!state?.error || state.error === "讨论已取消"))
    ? "cancelled" : state?.status ?? (running.value ? "waiting" : "done");
  return { ...member, status, error: state?.error, position: position(index, props.summary.members.length) };
}));

const history = computed(() => {
  const summary = props.summary;
  const records = new Map(summary.roundSummaries?.map(item => [item.round, item]));
  // 当前轮从桌心进入。历史倒序，最近结束的一轮始终在第一张。
  const count = currentRound.value - Number(!!liveRound.value);
  return Array.from({ length: count }, (_, index) => {
    const round = count - index;
    const record = records.get(round);
    const start = round > 1 ? records.get(round - 1)?.createdAt : summary.createdAt;
    const error = round > summary.completedRounds ? summary.error : undefined;
    return {
      round,
      text: record?.summary || error?.replace(/^第\s*\d+\s*轮\s*/, ""),
      duration: record && start != null && record.createdAt > start ? formatDuration(record.createdAt - start) : "",
      state: round <= summary.completedRounds ? t("chat.teamBoard.roundFinished") : statusLabel.value,
    };
  });
});

function open(memberId?: string, round?: number) {
  panel.openDiscussion({ sessionId: props.summary.sessionId, discussionId: props.summary.id, memberId, round });
}
</script>

<template>
  <section class="team-board" :data-tone="meta.tone" data-testid="team-discussion-board">
    <header class="team-board-head">
      <Tag size="compact" variant="outline" class="team-board-kind">{{ t("chat.teamBoard.meeting") }}</Tag>
      <span class="team-board-count">{{ t("chat.teamBoard.memberCount", { count: summary.members.length }) }}</span>
      <span class="team-board-meta" data-testid="discussion-card-meta" :title="fmtTime(summary.finishedAt)">
        <span><MessagesSquare class="size-3" aria-hidden="true" />{{ t("chat.teamBoard.posts", { count: Math.max(0, summary.postCount - (summary.failedPostCount ?? 0)) }) }}</span>
        <span v-if="elapsed">{{ t("chat.band.elapsed", { value: elapsed }) }}</span>
      </span>
    </header>

    <div
      class="team-board-stage" role="group" :aria-label="t('chat.teamBoard.experts')"
      :class="{ pair: experts.length === 2 }"
    >
      <svg class="team-board-links" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <line
          v-for="expert in experts" :key="expert.id" :data-state="expert.status"
          x1="50" y1="50" :x2="expert.position.x" :y2="expert.position.y" vector-effect="non-scaling-stroke"
        />
      </svg>
      <Button variant="bare"
        type="button" class="team-board-hub"
        :aria-current="liveRound && selected?.round === liveRound ? 'true' : undefined"
        :title="liveRound ? t('chat.teamBoard.openRound', { round: liveRound }) : t('chat.teamBoard.allDetails')"
        :aria-label="(liveRound ? t('chat.teamBoard.openRound', { round: liveRound }) : t('chat.teamBoard.allDetails')) + ' · ' + summary.topic + ' · ' + statusLabel"
        @click="open(undefined, liveRound)"
      >
        <span class="team-board-progress" role="status" data-testid="discussion-card-status">
          <span class="team-board-progress-dot" aria-hidden="true" />
          <span>
            <template v-if="currentRound">{{ t("chat.teamBoard.roundProgress", { done: currentRound, total: summary.rounds }) }} · </template>{{ statusLabel }}
          </span>
          <ArrowUpRight class="size-3 shrink-0" aria-hidden="true" />
        </span>
        <strong :title="summary.topic">{{ summary.topic }}</strong>
      </Button>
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

    <div v-if="history.length" class="team-board-rounds" role="group" :aria-label="t('chat.teamBoard.rounds')">
      <Button
        v-for="item in history" :key="item.round" type="button" variant="ghost" size="xs" class="team-round"
        :aria-current="selected?.round === item.round ? 'true' : undefined"
        :aria-label="t('chat.teamBoard.openRound', { round: item.round }) + ' · ' + item.state"
        :title="item.text || item.state" @click="open(undefined, item.round)"
      >
        <span class="team-round-index">{{ t("chat.teamBoard.roundLabel", { round: item.round }) }}</span>
        <span class="team-round-summary">{{ item.text || item.state }}</span>
        <span v-if="item.duration">{{ item.duration }}</span>
        <ArrowRight class="size-3" aria-hidden="true" />
      </Button>
    </div>

    <slot name="preview" />
    <footer class="team-board-foot">
      <slot name="toggle" />
      <Button v-if="running && pendingAsks" type="button" variant="ghost" size="xs" class="team-board-asks" @click="asks.emit()">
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
  gap: 8px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-lg);
  background: var(--color-main-bg);
  color: var(--color-txt);
  font-size: var(--font-size-xs);
}
.team-board[data-tone="err"] { --status: var(--agent-danger); }
.team-board[data-tone="warn"] { --status: var(--agent-approval); }
.team-board[data-tone="muted"] { --status: var(--color-dim); }
.team-board-head, .team-board-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
}
.team-board-kind, .team-board-progress {
  border: 1px solid color-mix(in srgb, var(--status) 26%, transparent);
  background: color-mix(in srgb, var(--status) 10%, var(--color-main-bg));
  color: var(--status);
  font-weight: 600;
}
.team-board-head { color: var(--color-mut); font-variant-numeric: tabular-nums; }
.team-board-meta, .team-board-meta span { display: inline-flex; align-items: center; gap: 4px; }
.team-board-meta { margin-inline-start: auto; gap: 4px 10px; flex-wrap: wrap; }

.team-board-stage {
  position: relative;
  height: 220px;
  overflow: hidden;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-lg);
  background: var(--color-sunken);
}
@container (min-width: 476px) {
  .team-board-stage.pair { height: 128px; }
  .team-board-stage.pair .team-board-hub { height: 78%; }
}
.team-board-links { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
[data-state="thinking"], [data-state="done"] { --node: var(--agent-success); }
[data-state="exchanging"] { --node: var(--agent-thinking); }
[data-state="failed"] { --node: var(--agent-danger); }
[data-state="waiting"], [data-state="cancelled"] { --node: var(--color-dim); }
.team-board-links line { stroke: var(--node); stroke-dasharray: 4 4; opacity: 0.36; }
.team-board-links line[data-state="thinking"], .team-board-links line[data-state="exchanging"] { stroke-dasharray: none; opacity: 0.56; }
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
  width: min(42%, 300px);
  height: 44%;
  gap: 4px;
  padding: 6px 4%;
  text-align: center;
  border: 1px dashed color-mix(in srgb, var(--status) 42%, var(--color-line));
  border-radius: 999px;
  cursor: pointer;
  font-size: var(--font-size-xs);
  background: color-mix(in srgb, var(--status) 3%, var(--color-main-bg));
  transition: background-color var(--motion-fast);
}
.team-board-hub:is(:hover, :focus-visible, [aria-current]) {
  border-color: var(--status);
  border-style: solid;
  background: color-mix(in srgb, var(--status) 8%, var(--color-main-bg));
  outline: none;
}
.team-board-progress {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 2px 8px;
  line-height: 1.35;
  border-radius: 999px;
  overflow-wrap: anywhere;
}
.team-board-progress-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.team-board-hub strong {
  display: -webkit-box;
  overflow: hidden;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  font-size: var(--font-size-sm);
  line-height: 1.4;
  color: var(--color-txt-strong);
}

.team-expert {
  flex-direction: row;
  width: min(23%, 142px);
  height: auto;
  gap: 4px;
  padding: 2px;
  border: 1px solid var(--color-line);
  background: var(--color-main-bg);
}
.team-expert:is(:hover, :focus-visible, [aria-current]) { border-color: var(--node); }
.team-expert-ring, .team-expert-avatar { display: grid; place-items: center; border-radius: 50%; }
.team-expert-ring { position: relative; flex: none; width: 30px; height: 30px; }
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
  flex-direction: column;
  min-width: 0;
  text-align: start;
  line-height: 1.3;
  font-size: var(--font-size-xs);
}
.team-expert-name { overflow: hidden; text-overflow: ellipsis; color: var(--color-txt); font-weight: 600; }
.team-expert-state { white-space: normal; overflow-wrap: anywhere; color: var(--node); }
.team-expert[aria-current] .team-expert-ring::before { border-style: solid; border-color: var(--node); }

.team-board-rounds { display: grid; grid-template-columns: minmax(0, 1fr); }
.team-round {
  min-width: 0;
  height: auto;
  min-height: 30px;
  gap: 8px;
  padding: 4px 6px;
  color: var(--color-mut);
  font-size: var(--font-size-xs);
  font-weight: 400;
  font-variant-numeric: tabular-nums;
  text-align: start;
  transition: border-color var(--motion-fast), background-color var(--motion-fast);
}
.team-round:is(:hover, :focus-visible) { border-color: var(--color-line-strong); background: var(--color-menu-hover); }
.team-round[aria-current] { background: color-mix(in srgb, var(--agent-success) 8%, transparent); border-color: var(--agent-success); }
.team-round-index { font-weight: 600; }
.team-round-summary { flex: 1; overflow: hidden; text-overflow: ellipsis; color: var(--color-txt); font-size: var(--font-size-sm); }
.team-board-foot { gap: 4px; padding-top: 4px; border-top: 1px solid var(--color-line); }
.team-board-asks { color: var(--agent-approval); }
.team-board-detail { margin-left: auto; color: var(--agent-thinking); }

@media (prefers-reduced-motion: no-preference) {
  .team-board[data-tone="run"] .team-board-progress-dot { animation: team-pulse 1.8s ease-in-out infinite; }
  .team-board[data-tone="run"] .team-expert[data-state="thinking"] .team-expert-ring::before { animation: team-spin 10s linear infinite; }
}
@keyframes team-pulse { 50% { opacity: 0.45; } }
@keyframes team-spin { to { transform: rotate(1turn); } }

/* 按消息列宽重排，窄栏保留同一组可点成员。 */
@container (max-width: 560px) {
  .team-board-progress { padding-inline: 6px; gap: 4px; }
  .team-board-hub { padding-inline: 3%; }
}
@container (max-width: 475px) {
  .team-board-stage {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(116px, 100%), 1fr));
    height: auto;
    gap: 6px;
    padding: 6px;
  }
  .team-board-links { display: none; }
  .team-board-hub, .team-expert { position: static; transform: none; min-width: 0; width: 100%; }
  .team-board-hub { grid-column: 1/-1; height: auto; border-radius: var(--radius-md); }
  .team-expert { justify-content: flex-start; padding-inline: 4px; }
}
</style>
