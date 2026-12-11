<script setup lang="ts">
import { IconArrowUpRight, IconMessages, IconRobot, IconSparkles } from "@tabler/icons-vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import { Tag } from "@/components/ui/tag";
import { useRightPanelStore } from "@/stores/right-panel";
import type { DiscussionSummary } from "@zen/shared";

const props = defineProps<{ summary: DiscussionSummary; pendingAsks?: number }>();
const { t } = useI18n();
const panel = useRightPanelStore();
const running = computed(() => props.summary.status === "running" || props.summary.status === "summarizing");
const currentRound = computed(() => Math.min(props.summary.rounds, props.summary.completedRounds + (running.value ? 1 : 0)));
function positions(count: number): Array<{ x: number; y: number }> {
  if (count <= 2) return [{ x: 25, y: 50 }, { x: 75, y: 50 }];
  if (count === 3) return [{ x: 24, y: 25 }, { x: 76, y: 25 }, { x: 50, y: 76 }];
  if (count === 4) return [{ x: 24, y: 24 }, { x: 76, y: 24 }, { x: 24, y: 76 }, { x: 76, y: 76 }];
  return [{ x: 17, y: 24 }, { x: 50, y: 24 }, { x: 83, y: 24 }, { x: 33, y: 76 }, { x: 67, y: 76 }];
}
const experts = computed(() => props.summary.members.map((member, index) => {
  const explicit = props.summary.memberStates?.find(item => item.memberId === member.id);
  const status = explicit?.status ?? (running.value ? "thinking" : "done");
  return { ...member, index, status, error: explicit?.error, position: positions(props.summary.members.length)[index] ?? { x: 50, y: 50 } };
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
  <div class="team-board" :class="{ 'team-board-active': running }" data-testid="team-discussion-board">
    <div class="team-board-head">
      <div class="min-w-0">
        <p class="team-board-eyebrow"><IconSparkles class="size-3.5" aria-hidden="true" />{{ t('chat.teamBoard.title') }}</p>
        <p class="team-board-topic" :title="summary.topic">{{ summary.topic }}</p>
      </div>
      <Tag size="compact" variant="outline" class="shrink-0">{{ t('chat.teamBoard.roundProgress', { done: summary.completedRounds, total: summary.rounds }) }}</Tag>
    </div>

    <div class="team-board-stage" role="group" :aria-label="t('chat.teamBoard.experts')">
      <svg class="team-board-links" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <line v-for="expert in experts" :key="expert.id" x1="50" y1="50" :x2="expert.position.x" :y2="expert.position.y" />
        <circle cx="50" cy="50" r="1.6" />
      </svg>
      <span class="team-board-hub" aria-hidden="true">{{ currentRound }}/{{ summary.rounds }}</span>
      <button v-for="expert in experts" :key="expert.id" type="button" class="team-expert" :class="`team-expert-${expert.status}`" :style="{ left: `${expert.position.x}%`, top: `${expert.position.y}%` }" :aria-label="t('chat.teamBoard.openExpert', { name: expert.name, status: t(`chat.teamBoard.state.${expert.status}`) })" :title="expert.error || expert.role || expert.name" @click="open(expert.id)">
        <span class="team-expert-avatar"><IconRobot class="size-5" aria-hidden="true" /></span>
        <span class="team-expert-name">{{ expert.name }}</span>
        <span class="team-expert-state"><span class="team-expert-dot" />{{ t(`chat.teamBoard.state.${expert.status}`) }}</span>
      </button>
    </div>

    <div class="team-board-rounds" role="group" :aria-label="t('chat.teamBoard.rounds')">
      <button v-for="round in summary.rounds" :key="round" type="button" class="team-round" :class="{ 'team-round-current': round === currentRound, 'team-round-done': round <= summary.completedRounds }" :aria-label="t('chat.teamBoard.openRound', { round })" @click="open(undefined, round)">
        <span class="team-round-index">{{ String(round).padStart(2, '0') }}</span>
        <span class="min-w-0 flex-1 truncate text-left">{{ summary.roundSummaries?.find(item => item.round === round)?.summary || t(round <= summary.completedRounds ? 'chat.teamBoard.roundFinished' : 'chat.teamBoard.awaitingRound') }}</span>
        <IconArrowUpRight class="size-3 shrink-0" aria-hidden="true" />
      </button>
    </div>

    <div class="team-board-foot">
      <span><IconMessages class="size-3.5" aria-hidden="true" />{{ t('chat.teamBoard.posts', { count: summary.postCount }) }}</span>
      <button v-if="pendingAsks" type="button" class="team-board-asks" :aria-label="t('chat.teamBoard.pendingAsks', { count: pendingAsks })" @click="showAsks">{{ t('chat.teamBoard.pendingAsks', { count: pendingAsks }) }}</button>
      <button type="button" class="team-board-detail" @click="open()">{{ t('chat.teamBoard.allDetails') }}<IconArrowUpRight class="size-3" /></button>
    </div>
  </div>
</template>

<style scoped>
.team-board { position:relative; overflow:hidden; border:1px solid var(--color-line); border-radius:var(--radius-sm); background:var(--color-code-bg); color:var(--color-txt); }
.team-board::before { content:""; position:absolute; inset:0 0 auto; height:2px; background:var(--color-accent); opacity:.55; }
.team-board-head { display:flex; align-items:start; justify-content:space-between; gap:12px; padding:14px 14px 0; }
.team-board-eyebrow { display:flex; align-items:center; gap:5px; margin:0 0 4px; color:var(--color-accent); font-size:10px; font-weight:600; letter-spacing:.08em; text-transform:uppercase; }
.team-board-topic { max-width:100%; margin:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-txt-strong); font-size:13px; font-weight:600; }
.team-board-stage { position:relative; height:208px; margin:0 12px; }
.team-board-links { position:absolute; inset:0; width:100%; height:100%; opacity:.45; pointer-events:none; }
.team-board-links line { stroke:var(--color-accent); stroke-width:.35; stroke-dasharray:1.3 1.5; }
.team-board-active .team-board-links line { animation:team-flow 2.2s linear infinite; }
.team-board-links circle { fill:var(--color-accent); }
.team-board-hub { position:absolute; left:50%; top:50%; z-index:1; display:grid; width:30px; height:30px; place-items:center; transform:translate(-50%,-50%); border:1px solid var(--color-accent); border-radius:50%; background:var(--color-code-bg); color:var(--color-accent); font-size:9px; font-variant-numeric:tabular-nums; box-shadow:0 0 0 5px var(--color-code-bg); }
.team-expert { position:absolute; z-index:2; display:flex; width:88px; min-height:78px; transform:translate(-50%,-50%); flex-direction:column; align-items:center; gap:4px; padding:7px 5px; border:1px solid var(--color-line); border-radius:var(--radius-sm); background:var(--color-main-bg); color:inherit; cursor:pointer; transition:transform var(--motion-fast),border-color var(--motion-fast),background var(--motion-fast); }
.team-expert:hover,.team-expert:focus-visible { transform:translate(-50%,-55%); border-color:var(--color-accent); outline:none; }
.team-expert-avatar { display:grid; width:34px; height:34px; place-items:center; border:1px solid var(--color-line-strong); border-radius:10px; background:var(--color-chip-bg); color:var(--color-accent); }
.team-expert-name { max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11px; font-weight:600; }
.team-expert-state { display:flex; align-items:center; gap:4px; max-width:100%; color:var(--color-mut); font-size:10px; white-space:nowrap; }
.team-expert-dot { width:5px; height:5px; flex:none; border-radius:50%; background:var(--color-mut); }
.team-expert-thinking .team-expert-dot,.team-expert-exchanging .team-expert-dot { background:var(--color-accent); animation:team-pulse 1.6s ease-in-out infinite; }
.team-expert-failed .team-expert-dot { background:var(--color-err); }
.team-expert-done .team-expert-dot { background:var(--color-ok); }
.team-board-rounds { display:grid; gap:3px; padding:0 12px 9px; }
.team-round { display:flex; align-items:center; gap:8px; min-width:0; min-height:28px; padding:4px 7px; border:1px solid transparent; border-radius:var(--radius-sm); background:transparent; color:var(--color-dim); font-size:11px; cursor:pointer; }
.team-round:hover,.team-round:focus-visible { border-color:var(--color-line-strong); color:var(--color-txt); outline:none; }
.team-round-done { color:var(--color-mut); }.team-round-current { background:var(--color-chip-bg); color:var(--color-txt); }
.team-round-index { color:var(--color-accent); font-size:10px; font-variant-numeric:tabular-nums; }
.team-board-foot { display:flex; align-items:center; gap:8px; padding:8px 13px; border-top:1px solid var(--color-line); color:var(--color-dim); font-size:10px; }
.team-board-foot > span,.team-board-detail { display:inline-flex; align-items:center; gap:4px; }
.team-board-asks { border:0; background:none; color:var(--color-warn); cursor:pointer; }.team-board-detail { margin-left:auto; border:0; background:none; color:var(--color-accent); cursor:pointer; }
@keyframes team-pulse { 50% { opacity:.25; transform:scale(1.6); } }
@keyframes team-flow { to { stroke-dashoffset:-5.6; } }
@media (max-width:420px) { .team-board-stage { height:196px; margin:0 6px; }.team-expert { width:76px; }.team-expert-avatar { width:29px; height:29px; } }
@media (prefers-reduced-motion:reduce) { .team-expert,.team-expert-dot,.team-board-links line { animation:none; transition:none; } }
</style>
