<script setup lang="ts">
import { IconArrowUpRight, IconMessages, IconSparkles } from "@tabler/icons-vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import { Tag } from "@/components/ui/tag";
import { useRightPanelStore } from "@/stores/right-panel";
import robotGlyph from "@/assets/figma-expert-robot.svg";
import type { DiscussionSummary } from "@zen/shared";

const props = defineProps<{ summary: DiscussionSummary; pendingAsks?: number }>();
const { t } = useI18n();
const panel = useRightPanelStore();

const running = computed(() => props.summary.status === "running" || props.summary.status === "summarizing");
const currentRound = computed(() => Math.min(props.summary.rounds, props.summary.completedRounds + (running.value ? 1 : 0)));
const statusLabel = computed(() => t(`shell.discussion.status.${props.summary.status}`));

function position(index: number, count: number): { x: number; y: number } {
  if (count === 1) return { x: 50, y: 18 };
  if (count === 2) return { x: index === 0 ? 19 : 81, y: 50 };
  const angle = (-90 + index * 360 / count) * Math.PI / 180;
  return { x: 50 + 35 * Math.cos(angle), y: 50 + 35 * Math.sin(angle) };
}

const experts = computed(() => props.summary.members.map((member, index) => {
  const explicit = props.summary.memberStates?.find(item => item.memberId === member.id);
  const status = explicit?.status ?? (running.value ? "waiting" : "done");
  return { ...member, status, error: explicit?.error, position: position(index, props.summary.members.length) };
}));

function open(memberId?: string, round?: number) {
  panel.openDiscussion({ sessionId: props.summary.sessionId, discussionId: props.summary.id, memberId, round });
}

function showAsks() {
  const card = document.querySelector<HTMLElement>('[data-testid="team-ask-card"]');
  card?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  card?.querySelector<HTMLElement>('button, input, textarea')?.focus();
}
</script>

<template>
  <section class="team-board" :class="{ 'team-board-active': running }" data-testid="team-discussion-board">
    <header class="team-board-head">
      <div class="team-board-title"><Tag size="compact" variant="outline" class="team-board-kind">{{ t('chat.teamBoard.meeting') }}</Tag><strong>{{ t('chat.teamBoard.collaboration') }}</strong></div>
      <Tag size="compact" variant="outline" class="team-board-count">{{ t('chat.teamBoard.memberCount', { count: summary.members.length }) }}</Tag>
    </header>

    <div class="team-board-stage" role="group" :aria-label="t('chat.teamBoard.experts')">
      <svg class="team-board-links" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <ellipse cx="50" cy="50" rx="26.5" ry="29" />
        <line v-for="expert in experts" :key="expert.id" x1="50" y1="50" :x2="expert.position.x" :y2="expert.position.y" />
      </svg>
      <div class="team-board-hub">
        <span class="team-board-progress"><span class="team-board-progress-dot" />{{ t('chat.teamBoard.roundProgress', { done: currentRound, total: summary.rounds }) }} · {{ statusLabel }}</span>
        <strong :title="summary.topic">{{ summary.topic }}</strong>
        <span>{{ t('chat.teamBoard.hubMeta', { members: summary.members.length, posts: summary.postCount }) }}</span>
      </div>
      <button v-for="expert in experts" :key="expert.id" type="button" class="team-expert" :class="`team-expert-${expert.status}`" :style="{ left: `${expert.position.x}%`, top: `${expert.position.y}%` }" :aria-label="t('chat.teamBoard.openExpert', { name: expert.name, status: t(`chat.teamBoard.state.${expert.status}`) })" :title="expert.error || expert.role || expert.name" @click="open(expert.id)">
        <span class="team-expert-ring"><span class="team-expert-avatar"><img :src="robotGlyph" alt="" width="10" height="10" /></span></span>
        <span class="team-expert-label"><span class="team-expert-name">{{ expert.name }}</span><span class="team-expert-state">{{ t(`chat.teamBoard.state.${expert.status}`) }}</span></span>
      </button>
    </div>

    <div class="team-board-history-head"><span>{{ t('chat.teamBoard.history') }}</span><span>{{ t('chat.teamBoard.historyHint') }}</span></div>
    <div class="team-board-rounds" role="group" :aria-label="t('chat.teamBoard.rounds')">
      <button v-for="round in summary.rounds" :key="round" type="button" class="team-round" :class="{ 'team-round-current': round === currentRound, 'team-round-done': round <= summary.completedRounds }" :aria-label="t('chat.teamBoard.openRound', { round })" @click="open(undefined, round)">
        <span class="team-round-index">{{ t('chat.teamBoard.roundLabel', { round }) }}</span>
        <span class="team-round-summary">{{ summary.roundSummaries?.find(item => item.round === round)?.summary || t(round <= summary.completedRounds ? 'chat.teamBoard.roundFinished' : 'chat.teamBoard.awaitingRound') }}</span>
        <span class="team-round-foot"><span>{{ round <= summary.completedRounds ? t('chat.teamBoard.roundFinished') : t('chat.teamBoard.awaitingRound') }}</span><IconArrowUpRight class="size-3" aria-hidden="true" /></span>
      </button>
    </div>

    <footer class="team-board-foot">
      <span><IconMessages class="size-3.5" aria-hidden="true" />{{ t('chat.teamBoard.posts', { count: summary.postCount }) }}</span>
      <button v-if="pendingAsks" type="button" class="team-board-asks" :aria-label="t('chat.teamBoard.pendingAsks', { count: pendingAsks })" @click="showAsks">{{ t('chat.teamBoard.pendingAsks', { count: pendingAsks }) }}</button>
      <button type="button" class="team-board-detail" @click="open()"><IconSparkles class="size-3.5" aria-hidden="true" />{{ t('chat.teamBoard.allDetails') }}<IconArrowUpRight class="size-3" aria-hidden="true" /></button>
    </footer>
  </section>
</template>

<style scoped>
.team-board { overflow:hidden; min-width:0; border:1px solid var(--color-line); border-radius:var(--radius-md); background:var(--color-main-bg); color:var(--color-txt); }
.team-board-head { display:flex; align-items:center; justify-content:space-between; gap:12px; min-height:48px; padding:12px 16px; border-bottom:1px solid var(--color-line); }
.team-board-title { display:flex; min-width:0; align-items:center; gap:9px; font-size:12px; }
.team-board-title strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; }
.team-board-kind { color:var(--color-ok); border-color:color-mix(in srgb,var(--color-ok) 38%,var(--color-line)); background:color-mix(in srgb,var(--color-ok) 9%,transparent); }
.team-board-count { color:var(--color-dim); }
.team-board-stage { position:relative; height:330px; margin:0 12px; overflow:hidden; border:1px solid var(--color-line); border-radius:var(--radius-sm); background:radial-gradient(ellipse at center,color-mix(in srgb,var(--color-ok) 16%,transparent),transparent 70%),var(--color-code-bg); }
.team-board-links { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; }
.team-board-links ellipse { fill:color-mix(in srgb,var(--color-main-bg) 76%,transparent); stroke:color-mix(in srgb,var(--color-ok) 24%,var(--color-line)); stroke-width:.25; stroke-dasharray:.7 1; }
.team-board-links line { stroke:color-mix(in srgb,var(--color-ok) 35%,var(--color-line)); stroke-width:.22; stroke-dasharray:.8 1.1; }
.team-board-active .team-board-links line { animation:team-flow 5s linear infinite; }
.team-board-hub { position:absolute; z-index:1; left:50%; top:50%; display:flex; width:53%; max-width:340px; height:190px; transform:translate(-50%,-50%); flex-direction:column; align-items:center; justify-content:center; gap:9px; padding:16px; border:1px dashed color-mix(in srgb,var(--color-ok) 25%,var(--color-line)); border-radius:999px; background:radial-gradient(ellipse at center,var(--color-code-bg),color-mix(in srgb,var(--color-main-bg) 80%,transparent)); box-shadow:inset 0 0 36px color-mix(in srgb,var(--color-main-bg) 60%,transparent); text-align:center; }
.team-board-progress { display:inline-flex; align-items:center; gap:5px; padding:4px 8px; border:1px solid color-mix(in srgb,var(--color-ok) 30%,var(--color-line)); border-radius:var(--radius-sm); background:color-mix(in srgb,var(--color-ok) 12%,var(--color-main-bg)); color:var(--color-ok); font-size:10px; white-space:nowrap; }
.team-board-progress-dot { width:6px; height:6px; border-radius:50%; background:var(--color-ok); box-shadow:0 0 8px var(--color-ok); }
.team-board-hub strong { width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-txt-strong); font-size:12px; font-weight:600; }
.team-board-hub > span:last-child { color:var(--color-dim); font-size:10px; }
.team-expert { --team-node-color:var(--color-ok); position:absolute; z-index:2; display:flex; width:105px; transform:translate(-50%,-50%); flex-direction:column; align-items:center; gap:5px; padding:3px; border:0; background:transparent; color:var(--color-txt); cursor:pointer; }
.team-expert:hover,.team-expert:focus-visible { transform:translate(-50%,-54%); color:var(--team-node-color); outline:none; }
.team-expert-ring { display:grid; width:40px; height:40px; place-items:center; border:1px dashed color-mix(in srgb,var(--team-node-color) 65%,transparent); border-radius:50%; }
.team-expert-avatar { display:grid; width:22px; height:22px; place-items:center; border-radius:7px; background:radial-gradient(circle at 35% 30%,color-mix(in srgb,var(--team-node-color) 45%,var(--color-txt-strong)),var(--team-node-color)); box-shadow:0 0 12px color-mix(in srgb,var(--team-node-color) 38%,transparent); }
.team-expert-avatar img { display:block; }
.team-expert-label { display:flex; max-width:100%; align-items:center; gap:3px; padding:3px 5px; border:1px solid var(--color-line); border-radius:var(--radius-xs); background:var(--color-main-bg); font-size:10px; white-space:nowrap; }
.team-expert-name { overflow:hidden; text-overflow:ellipsis; }
.team-expert-state { flex:none; color:var(--team-node-color); }
.team-expert-thinking .team-expert-ring,.team-expert-exchanging .team-expert-ring { animation:team-pulse 1.8s ease-in-out infinite; }
.team-expert-exchanging { --team-node-color:var(--agent-thinking); }
.team-expert-failed { --team-node-color:var(--color-err); }
.team-expert-waiting { --team-node-color:var(--color-dim); }
.team-board-history-head { display:flex; justify-content:space-between; gap:8px; padding:13px 14px 8px; color:var(--color-dim); font-size:10px; }
.team-board-history-head span:last-child { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.team-board-rounds { display:grid; grid-auto-columns:max(180px,calc((100% - 16px)/3)); grid-auto-flow:column; gap:8px; overflow-x:auto; padding:0 12px 11px; scrollbar-width:thin; }
.team-round { display:flex; min-width:0; height:76px; flex-direction:column; gap:5px; padding:7px 9px; border:1px solid var(--color-line); border-radius:var(--radius-sm); background:var(--color-code-bg); color:var(--color-dim); text-align:left; cursor:pointer; }
.team-round:hover,.team-round:focus-visible { border-color:var(--color-ok); outline:none; }
.team-round-current { border-color:color-mix(in srgb,var(--color-ok) 40%,var(--color-line)); }
.team-round-index { color:var(--color-ok); font-size:10px; }
.team-round-summary { display:-webkit-box; overflow:hidden; color:var(--color-txt); font-size:10px; line-height:1.4; -webkit-box-orient:vertical; -webkit-line-clamp:2; }
.team-round-foot { display:flex; align-items:center; justify-content:space-between; gap:4px; margin-top:auto; font-size:9px; }
.team-round-foot svg { color:var(--agent-thinking); }
.team-board-foot { display:flex; align-items:center; gap:10px; padding:8px 13px; border-top:1px solid var(--color-line); color:var(--color-dim); font-size:10px; }
.team-board-foot > span,.team-board-detail { display:inline-flex; align-items:center; gap:4px; }
.team-board-asks { border:0; background:none; color:var(--color-warn); cursor:pointer; }
.team-board-detail { margin-left:auto; border:0; background:none; color:var(--agent-thinking); cursor:pointer; }
@keyframes team-pulse { 50% { box-shadow:0 0 0 8px color-mix(in srgb,var(--team-node-color) 4%,transparent),0 0 24px color-mix(in srgb,var(--team-node-color) 48%,transparent); } }
@keyframes team-flow { to { stroke-dashoffset:-5.7; } }
@media (max-width:500px) { .team-board-stage { height:255px; margin:0 6px; }.team-board-hub { width:48%; height:145px; padding:9px; }.team-expert { width:78px; }.team-expert-label { flex-direction:column; gap:0; }.team-board-history-head span:last-child { display:none; } }
@media (prefers-reduced-motion:reduce) { .team-expert,.team-expert-ring,.team-board-links line { animation:none; transition:none; } }
</style>
