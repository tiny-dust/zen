<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { DelegationParticles, reducedMotion } from "@/components/chat/delegation-particles";
import {
  delegateStatusKey,
  fanoutMood,
  lineOver,
  lineStateOf,
  nodeOf,
} from "@/components/chat/delegation-state";
import { useAgentsStore } from "@/stores/agents";

import DelegateCard from "@/components/chat/DelegateCard.vue";

import type { FanoutLayout } from "@/components/chat/delegation-particles";
import type { LineState } from "@/components/chat/delegation-state";
import type { ToolPart } from "@/components/chat/tool-part";

/**
 * 委派扇出（对标 Antumi `ChatDelegationGroup`）：同一轮连续的 spawnAgent 共享左侧一个发光核心
 * （环形刻度线 + 情绪配色），核心到每张专家卡一条画布连线；单条为直线、多条扇出，
 * 运行中沿线流动、派发时 outward 闪光、全部结束 inward 回流。
 *
 * 只用真实字段：连线/卡片状态来自右侧 Agents 面板的实时节点，没有节点时退回工具段自身状态；
 * 不构造耗时、模型或结果。
 */
const props = defineProps<{ parts: ToolPart[]; fresh?: boolean }>();
const { t } = useI18n();
const agentsStore = useAgentsStore();

// 环形刻度半径：连线从刻度外侧出发，不压住核心
const RING_REACH = 41;
const FLASH_MS = 700;

const rootEl = ref<HTMLElement | null>(null);
const callerEl = ref<HTMLElement | null>(null);
const coreEl = ref<HTMLElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);

const nodes = computed(() => agentsStore.nodes);
const states = computed<LineState[]>(() =>
  props.parts.map((part) => lineStateOf(delegateStatusKey(part, nodeOf(part, nodes.value)))),
);
const single = computed(() => props.parts.length === 1);
const mood = computed(() => fanoutMood(states.value));
const over = computed(() => states.value.length > 0 && states.value.every(lineOver));

function formatTime(time: number): string {
  const date = new Date(time);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** 派发时间：只取实时节点记录的 startedAt（取最早一次），没有就不显示 */
const dispatchedAt = computed(() => {
  const starts = props.parts
    .map((part) => nodeOf(part, nodes.value)?.startedAt ?? 0)
    .filter((time) => time > 0);
  if (!starts.length) {
    return "";
  }
  return t("chat.delegate.dispatchedAt", { time: formatTime(Math.min(...starts)) });
});

/** 多委派时的状态摘要：只数真实状态，不估算进度；单条委派不重复状态词 */
const summary = computed(() => {
  if (single.value) {
    return "";
  }
  const count = (...wanted: LineState[]) =>
    states.value.filter((state) => wanted.includes(state)).length;
  const rows = [
    [count("running", "queued"), "chat.delegate.summary.working"],
    [count("awaiting"), "chat.delegate.summary.awaiting"],
    [count("completed"), "chat.delegate.summary.done"],
    [count("failed"), "chat.delegate.summary.failed"],
  ] as const;
  return rows
    .filter(([amount]) => amount > 0)
    .map(([amount, key]) => t(key, { n: amount }))
    .join(" · ");
});

// 单条委派时核心与卡片头像中线对齐；多条目按卡片堆居中
const lift = ref(0);
function align() {
  const root = rootEl.value;
  const core = coreEl.value;
  const caller = callerEl.value;
  if (!single.value || !root || !core || !caller) {
    lift.value = 0;
    return;
  }
  const box = root.getBoundingClientRect();
  const avatar = root.querySelector<HTMLElement>("[data-delegation-card] [data-line-end]")?.getBoundingClientRect();
  const orb = core.getBoundingClientRect();
  const top = caller.getBoundingClientRect().top;
  if (!avatar || !orb.width) {
    lift.value = 0;
    return;
  }
  lift.value = Math.round(avatar.top + avatar.height / 2 - box.top - (orb.top + orb.height / 2 - top));
}

/** 连线端点（画布 CSS 像素）：从核心右缘到每张卡左缘，纵向落在头像中线 */
function measure(): FanoutLayout | null {
  const root = rootEl.value;
  const core = coreEl.value;
  if (!root || !core) {
    return null;
  }
  const box = root.getBoundingClientRect();
  const orb = core.getBoundingClientRect();
  if (!orb.width) {
    return null;
  }
  const ends = Array.from(root.querySelectorAll<HTMLElement>("[data-delegation-card]")).map((card) => {
    const edge = card.getBoundingClientRect();
    const anchor = card.querySelector<HTMLElement>("[data-line-end]")?.getBoundingClientRect() ?? edge;
    return { x: edge.left - box.left - 1, y: anchor.top + anchor.height / 2 - box.top };
  });
  return {
    caller: { x: orb.left + orb.width / 2 - box.left + RING_REACH, y: orb.top + orb.height / 2 - box.top },
    ends,
  };
}

const flash = ref(false);
let flashTimer: number | undefined;
let engine: DelegationParticles | null = null;
let resized: ResizeObserver | null = null;
let wasOver = false;
const seen = new Set<string>();

function startFlash() {
  if (reducedMotion()) {
    return;
  }
  flash.value = true;
  window.clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => {
    flash.value = false;
  }, FLASH_MS);
}

/**
 * 新加入本组的派发才放动画：首次挂载时历史消息（fresh=false）把已有卡片记为「已见」，
 * 不重播派发闪光；流式期间新出现的卡片照常 outward。
 */
function dispatchNew() {
  const lines: number[] = [];
  props.parts.forEach((part, line) => {
    if (!seen.has(part.toolCallId)) {
      seen.add(part.toolCallId);
      lines.push(line);
    }
  });
  if (!lines.length || reducedMotion()) {
    return;
  }
  engine?.dispatch(lines);
  startFlash();
}

onMounted(() => {
  if (!props.fresh) {
    for (const part of props.parts) {
      seen.add(part.toolCallId);
    }
  }
  if (canvasEl.value) {
    engine = new DelegationParticles(canvasEl.value, measure);
    engine.setStates(states.value);
    engine.wake();
  }
  wasOver = over.value;
  dispatchNew();
  align();
  if (typeof ResizeObserver !== "undefined" && rootEl.value) {
    resized = new ResizeObserver(() => {
      engine?.wake();
      align();
    });
    resized.observe(rootEl.value);
  }
});

onBeforeUnmount(() => {
  resized?.disconnect();
  resized = null;
  window.clearTimeout(flashTimer);
  engine?.dispose();
  engine = null;
});

watch(
  () => props.parts.map((part) => part.toolCallId).join("|"),
  () => {
    dispatchNew();
    void nextTick(align);
  },
);

watch(
  () => states.value.join("|"),
  () => {
    engine?.setStates(states.value);
  },
);

// 全部结束（完成/失败/取消）时核心回流一次；历史回放不会触发
watch(over, (now) => {
  if (now && !wasOver) {
    engine?.converge();
  }
  wasOver = now;
});
</script>

<template>
  <div class="delegation">
    <section
      ref="rootEl"
      class="delegation-fanout"
      :data-single="single || undefined"
      :aria-label="t('chat.delegate.groupLabel', { n: parts.length })"
    >
      <canvas ref="canvasEl" class="delegation-lines" aria-hidden="true" />

      <!-- 窄容器：核心折叠成顶部小标识（宽容器隐藏） -->
      <div class="delegation-compact">
        <span class="delegation-compact-dot" aria-hidden="true" />
        <span class="delegation-compact-name">{{ t("chat.delegate.mainSession") }}</span>
        <time v-if="dispatchedAt" class="delegation-compact-meta">{{ dispatchedAt }}</time>
        <span v-if="summary" class="delegation-compact-meta" role="status">{{ summary }}</span>
      </div>

      <div
        ref="callerEl"
        class="delegation-caller"
        :data-mood="mood"
        :data-flash="(!over && flash) || undefined"
        :style="lift ? { marginTop: `${lift}px` } : undefined"
      >
        <div ref="coreEl" class="delegation-core" aria-hidden="true">
          <svg class="delegation-rings" viewBox="0 0 84 84">
            <circle class="ticks" cx="42" cy="42" r="40" />
            <circle class="outer" cx="42" cy="42" r="35" />
            <circle class="inner" cx="42" cy="42" r="29.5" />
          </svg>
          <span class="delegation-orb" />
        </div>
        <span class="delegation-caller-name">{{ t("chat.delegate.mainSession") }}</span>
        <time v-if="dispatchedAt" class="delegation-caller-meta">{{ dispatchedAt }}</time>
        <span v-if="summary" class="delegation-caller-meta" role="status">{{ summary }}</span>
      </div>

      <div class="delegation-cards">
        <DelegateCard
          v-for="part in parts"
          :key="part.toolCallId"
          :part="part"
          :fresh="fresh"
        />
      </div>
    </section>
  </div>
</template>

<style scoped>
/* 容器查询需要外层承担容器，内层才是网格本身 */
.delegation {
  width: 100%;
  min-width: 0;
  max-width: 100%;
  container-type: inline-size;
}

.delegation-fanout {
  --fanout-tone: var(--color-accent);
  position: relative;
  display: grid;
  width: 100%;
  min-width: 0;
  grid-template-columns: 96px minmax(20px, 56px) minmax(0, 1fr);
  align-items: center;
  margin: 4px 0;
}

.delegation-fanout[data-single] {
  align-items: start;
}

/* 画布盖住整个扇出；线只画到卡片左缘，不压卡片内容 */
.delegation-lines {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: 2;
}

.delegation-cards {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 12px;
  grid-column: 3;
}

.delegation-caller {
  display: flex;
  min-width: 0;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  grid-column: 1;
  text-align: center;
}

.delegation-caller[data-mood="awaiting"] {
  --fanout-tone: var(--color-accent-2);
}

.delegation-caller[data-mood="completed"] {
  --fanout-tone: var(--color-ok);
}

.delegation-caller[data-mood="failed"] {
  --fanout-tone: var(--color-err);
}

.delegation-caller-name {
  margin-top: 2px;
  font-size: 11px;
  line-height: 1.3;
  color: var(--color-mut);
  white-space: nowrap;
}

.delegation-caller-meta {
  max-width: 100%;
  font-size: 10px;
  line-height: 1.3;
  color: var(--color-dim);
  font-variant-numeric: tabular-nums;
  text-wrap: balance;
}

.delegation-core {
  position: relative;
  display: grid;
  width: 84px;
  height: 84px;
  margin: -18px 0 -2px;
  place-items: center;
}

.delegation-orb {
  position: relative;
  width: 40px;
  height: 40px;
  border-radius: 50%;
  background:
    radial-gradient(circle at 34% 30%, rgb(255 255 255 / 88%) 0 6%, rgb(255 255 255 / 0) 30%),
    radial-gradient(
      circle at 50% 50%,
      color-mix(in srgb, var(--fanout-tone) 24%, #fff) 0%,
      color-mix(in srgb, var(--fanout-tone) 70%, #fff) 38%,
      var(--fanout-tone) 76%,
      color-mix(in srgb, var(--fanout-tone) 86%, #000) 100%
    );
  box-shadow:
    0 0 8px 2px color-mix(in srgb, var(--fanout-tone) 55%, transparent),
    0 0 22px 7px color-mix(in srgb, var(--fanout-tone) 22%, transparent),
    inset 0 0 6px rgb(255 255 255 / 45%);
  transition: box-shadow 0.6s ease;
  animation: fanout-breathe 3.6s ease-in-out infinite;
}

/* 缓慢转动的镜面高光，让球体不是纯色圆点 */
.delegation-orb::before {
  position: absolute;
  inset: 3px;
  border-radius: 50%;
  background: conic-gradient(from 0deg, transparent 0 55%, rgb(255 255 255 / 40%) 70%, transparent 85%);
  content: "";
  mix-blend-mode: soft-light;
  animation: fanout-turn 6s linear infinite;
}

.delegation-caller[data-flash] .delegation-orb {
  box-shadow:
    0 0 16px 4px color-mix(in srgb, var(--fanout-tone) 70%, transparent),
    0 0 42px 13px color-mix(in srgb, var(--fanout-tone) 32%, transparent),
    inset 0 0 6px rgb(255 255 255 / 45%);
}

.delegation-rings {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  transition: transform 0.5s cubic-bezier(0.2, 0.8, 0.2, 1);
}

.delegation-rings circle {
  fill: none;
  stroke: var(--fanout-tone);
  stroke-linecap: round;
  transform-origin: 42px 42px;
  transition: stroke 0.6s;
}

.delegation-rings .outer {
  stroke-width: 1.2;
  stroke-dasharray: 46 18 10 18 26 18;
  opacity: 0.55;
  animation: fanout-turn 6s linear infinite;
}

.delegation-rings .inner {
  stroke-width: 1.6;
  stroke-dasharray: 22 30 40 30;
  opacity: 0.75;
  animation: fanout-turn 3.8s linear infinite reverse;
}

.delegation-rings .ticks {
  stroke-width: 3;
  stroke-dasharray: 1 13.4;
  opacity: 0.35;
  animation: fanout-turn 24s linear infinite;
}

/* 等待回答：刻度停转，内环缓慢呼吸 */
.delegation-caller[data-mood="awaiting"] .delegation-rings circle {
  animation-play-state: paused;
}

.delegation-caller[data-mood="awaiting"] .delegation-rings .inner {
  animation: fanout-blink 1.8s ease-in-out infinite;
}

.delegation-caller[data-flash] .delegation-rings {
  transform: scale(1.18);
}

.delegation-caller:is([data-mood="completed"], [data-mood="failed"])
  :is(.delegation-orb, .delegation-rings, .delegation-rings circle),
.delegation-caller:is([data-mood="completed"], [data-mood="failed"]) .delegation-orb::before {
  animation: none;
  transition: none;
}

/* 窄容器（<420px）：收起核心列与画布，改用顶部小标识 */
.delegation-compact {
  display: none;
  grid-column: 1;
  align-items: center;
  gap: 6px;
  padding-bottom: 2px;
  font-size: 11px;
  color: var(--color-mut);
}

.delegation-compact-dot {
  width: 9px;
  height: 9px;
  flex: none;
  border-radius: 50%;
  background: var(--fanout-tone);
  box-shadow: 0 0 6px 1px color-mix(in srgb, var(--fanout-tone) 55%, transparent);
}

.delegation-compact-name {
  font-weight: 500;
  color: var(--color-txt);
}

.delegation-compact-meta {
  color: var(--color-dim);
  font-variant-numeric: tabular-nums;
}

@container (max-width: 420px) {
  .delegation-fanout {
    grid-template-columns: minmax(0, 1fr);
    align-items: start;
    row-gap: 6px;
  }

  .delegation-compact {
    display: flex;
    flex-wrap: wrap;
  }

  .delegation-caller,
  .delegation-lines {
    display: none;
  }

  .delegation-cards {
    grid-column: 1;
  }
}

@keyframes fanout-breathe {
  0%,
  100% {
    transform: scale(1);
  }
  50% {
    transform: scale(1.04);
  }
}

@keyframes fanout-turn {
  to {
    transform: rotate(360deg);
  }
}

@keyframes fanout-blink {
  0%,
  100% {
    opacity: 0.8;
  }
  50% {
    opacity: 0.3;
  }
}

@media (prefers-reduced-motion: reduce) {
  .delegation-orb,
  .delegation-orb::before,
  .delegation-rings circle,
  .delegation-compact-dot {
    animation: none;
  }

  .delegation-rings,
  .delegation-orb {
    transition: none;
  }
}
</style>
