<script setup lang="ts">
import {
  IconArrowRight as ArrowRight,
  IconCircleCheck as CircleCheck,
  IconCircleX as CircleX,
  IconClockHour3 as Clock3,
  IconLoader2 as Loader2,
} from "@tabler/icons-vue";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import {
  agentIdOf,
  delegateStatusKey,
  lineStateOf,
  nodeOf,
  record,
} from "@/components/chat/delegation-state";
import FeatureIcon from "@/components/icon/FeatureIcon.vue";
import { useAgentsStore } from "@/stores/agents";
import { useRightPanelStore } from "@/stores/right-panel";

import type { ToolPart } from "@/components/chat/tool-part";

/**
 * 委派卡（对标 Antumi `ChatDelegationCard`）：扇出里的一位成员——谁、被要求做什么、现在怎样。
 * 主会话核心与连线由 DelegationGroup 负责；这里只保留卡片本身。
 *
 * 状态/专家/模型/耗时/结果全部来自 spawnAgent 的真实字段与右侧 Agents 面板的实时节点，
 * 缺失时对应元素整块不渲染，不推断、不估算。
 */
const props = defineProps<{ part: ToolPart; fresh?: boolean }>();

const { t } = useI18n();
const rightPanel = useRightPanelStore();
const agentsStore = useAgentsStore();

const args = computed(() => record(props.part.args));
const output = computed(() => record(props.part.output));

/** 子 Agent 展示名：spawnAgent 入参 name */
const agentName = computed(() =>
  typeof args.value.name === "string" ? args.value.name.trim() : "",
);

/** 任务摘要：入参 task 的第一行（多行任务只留一行摘要） */
const taskSummary = computed(() => {
  const text = typeof args.value.task === "string" ? args.value.task.trim() : "";
  return text.split("\n")[0]?.trim() ?? "";
});

const agentId = computed(() => agentIdOf(props.part));

/** 右侧面板里的实时节点；历史记录没有节点树时为空，此时只用工具段字段 */
const node = computed(() => nodeOf(props.part, agentsStore.nodes));

const statusKey = computed(() => delegateStatusKey(props.part, node.value));
const lineState = computed(() => lineStateOf(statusKey.value));

const statusLabel = computed(() => {
  const key = statusKey.value;
  return key ? t(`chat.delegate.status.${key}`) : "";
});

/** 状态图标：派发中/执行中旋转，其余按终态给静态图标 */
const statusIcon = computed(() => {
  switch (statusKey.value) {
    case "done":
      return CircleCheck;
    case "error":
    case "cancelled":
      return CircleX;
    case "queued":
    case "waitingDeps":
    case "waitingUser":
      return Clock3;
    case "spawning":
    case "running":
      return Loader2;
    default:
      return null;
  }
});

const statusSpins = computed(
  () => statusKey.value === "spawning" || statusKey.value === "running",
);

// 刚跑完的一次收缩一下状态图标（Antumi 的 settle），无动态偏好下不播放
const justFinished = ref(false);
let finishedTimer: number | undefined;
watch(lineState, (now, before) => {
  if (now !== "completed" || before === "completed" || before === undefined) {
    return;
  }
  justFinished.value = true;
  window.clearTimeout(finishedTimer);
  finishedTimer = window.setTimeout(() => {
    justFinished.value = false;
  }, 600);
});
onBeforeUnmount(() => window.clearTimeout(finishedTimer));

/** 专家名：实时节点的派发快照优先，其次工具结果里的 expert.name（入参 expert 可能是 id，不外显） */
const expertName = computed(() => {
  const live = node.value?.expert?.name?.trim();
  if (live) {
    return live;
  }
  const expert = record(output.value.expert);
  return typeof expert.name === "string" ? expert.name.trim() : "";
});

/** 专家模型：只有派发快照里记了实际模型才显示（继承会话模型时为空） */
const expertModel = computed(() => node.value?.expert?.model?.trim() ?? "");

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) {
    return t("chat.bubble.secondsShort", { n: seconds });
  }
  return t("chat.bubble.minutesSeconds", {
    m: Math.floor(seconds / 60),
    s: String(seconds % 60).padStart(2, "0"),
  });
}

/** 耗时：开始与结束时间都在才有值，运行中不估算 */
const durationLabel = computed(() => {
  const startedAt = node.value?.startedAt;
  const endedAt = node.value?.endedAt;
  if (!startedAt || !endedAt) {
    return "";
  }
  return formatDuration(endedAt - startedAt);
});

/** 结果摘要：终态结果 → 节点错误 → 工具错误/摘要，全是真实字段 */
const resultText = computed(() => {
  const live = node.value;
  const candidates = [live?.result, live?.error, props.part.error, props.part.summary];
  for (const value of candidates) {
    const text = typeof value === "string" ? value.trim() : "";
    if (text) {
      return text;
    }
  }
  return "";
});

const resultLines = computed(() =>
  resultText.value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean),
);

const resultLine = computed(() => resultLines.value[0] ?? "");

/** 结果不止一行时以「…」提示还有后续（截断显示，详情里看全文） */
const resultMore = computed(() => resultLines.value.length > 1);

const resultFailed = computed(() => lineState.value === "failed");

/** 详情：打开右侧 Agents 面板并定位到该子 Agent */
function openAgents() {
  if (agentId.value) {
    agentsStore.select(agentId.value);
  }
  rightPanel.ensureTab?.("agents");
}
</script>

<template>
  <article
    class="delegate-card"
    data-delegation-card=""
    :data-state="lineState"
    :data-fresh="fresh || undefined"
    :data-finished="justFinished || undefined"
    :aria-label="t('chat.delegate.cardLabel', { name: expertName || agentName || t('chat.delegate.title') })"
  >
    <header class="delegate-head">
      <FeatureIcon name="agent" class="size-3.5 flex-none" />
      <span class="delegate-title">{{ t("chat.delegate.title") }}</span>
      <span v-if="statusLabel && statusIcon" class="delegate-status" role="status">
        <component
          :is="statusIcon"
          class="size-3.5 flex-none"
          :class="statusSpins ? 'animate-spin' : ''"
          aria-hidden="true"
        />
        {{ statusLabel }}
      </span>
    </header>

    <!-- 专家行：头像 + 名（专家名优先，未派专家时退回落计划时的子 Agent 名）+ 实际模型 -->
    <div v-if="expertName || agentName || expertModel" class="delegate-agent">
      <span class="delegate-avatar" data-line-end aria-hidden="true">
        <FeatureIcon name="agent" class="size-3.5" />
      </span>
      <span v-if="expertName" class="delegate-expert">{{ expertName }}</span>
      <span v-else class="delegate-name">{{ agentName }}</span>
      <span v-if="expertModel" class="delegate-model">{{ expertModel }}</span>
    </div>

    <p v-if="taskSummary" class="delegate-task" :title="taskSummary">{{ taskSummary }}</p>

    <template v-if="resultLine">
      <span class="delegate-divider" aria-hidden="true" />
      <div class="delegate-result" :aria-label="t('chat.delegate.result')">
        <CircleX v-if="resultFailed" class="delegate-result-icon size-3.5 flex-none" aria-hidden="true" />
        <CircleCheck v-else class="delegate-result-icon size-3.5 flex-none" aria-hidden="true" />
        <span class="delegate-result-text" :title="resultText">
          {{ resultLine }}{{ resultMore ? "…" : "" }}
        </span>
      </div>
    </template>

    <footer class="delegate-foot">
      <span v-if="durationLabel" class="delegate-duration" :title="t('chat.delegate.duration')">
        <Clock3 class="size-3 flex-none" aria-hidden="true" />
        {{ durationLabel }}
      </span>
      <button type="button" class="delegate-detail" @click="openAgents">
        {{ t("chat.delegate.detail") }}
        <ArrowRight class="size-3" aria-hidden="true" />
      </button>
    </footer>
  </article>
</template>

<style scoped>
/* 卡片状态由 data-state 驱动强调色：不整块染色，只用图标、状态词、顶部扫描线与头像呼吸环 */
.delegate-card {
  --delegate-tone: var(--color-mut);
  position: relative;
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  overflow: hidden;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-panel);
}

.delegate-card[data-state="running"] {
  --delegate-tone: var(--color-accent);
}

.delegate-card[data-state="queued"] {
  --delegate-tone: var(--color-dim);
}

.delegate-card[data-state="awaiting"] {
  --delegate-tone: var(--color-accent-2);
}

.delegate-card[data-state="completed"] {
  --delegate-tone: var(--color-ok);
}

.delegate-card[data-state="failed"] {
  --delegate-tone: var(--color-err);
}

.delegate-card[data-state="cancelled"] {
  --delegate-tone: var(--color-dim);
}

/* 运行中：顶部一条横向扫描光，表示这条线还在走 */
.delegate-card::before {
  position: absolute;
  inset: 0 auto auto 0;
  width: 100%;
  height: 1px;
  background: linear-gradient(90deg, transparent, var(--delegate-tone), transparent);
  content: "";
  opacity: 0;
  pointer-events: none;
}

.delegate-card[data-state="running"]::before {
  opacity: 0.6;
  animation: delegate-scan 3s ease-in-out infinite;
}

.delegate-card[data-fresh] {
  animation: delegate-arrive 240ms ease-out both;
}

.delegate-card[data-finished] .delegate-status > svg {
  animation: delegate-settle 480ms ease-out both;
}

.delegate-head {
  display: flex;
  min-height: 20px;
  align-items: center;
  gap: 6px;
}

.delegate-title {
  font-size: 12px;
  font-weight: 500;
  color: var(--color-txt);
}

.delegate-status {
  display: inline-flex;
  margin-left: auto;
  flex: none;
  align-items: center;
  gap: 3px;
  color: var(--delegate-tone);
  font-size: 11px;
  white-space: nowrap;
}

.delegate-agent {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
}

.delegate-avatar {
  position: relative;
  display: grid;
  width: 20px;
  height: 20px;
  flex: none;
  place-items: center;
  border-radius: 999px;
  background: color-mix(in srgb, var(--delegate-tone) 14%, transparent);
  color: var(--delegate-tone);
}

/* 运行中头像外圈呼吸，向用户提示这位还在干活 */
.delegate-card[data-state="running"] .delegate-avatar::after {
  position: absolute;
  inset: -4px;
  border: 1px solid var(--delegate-tone);
  border-radius: 999px;
  content: "";
  pointer-events: none;
  animation: delegate-breathe 2.4s ease-out infinite;
}

.delegate-expert,
.delegate-name {
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-txt-strong);
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 模型小字：弱色，只在派发快照记了实际模型时出现 */
.delegate-model {
  min-width: 0;
  flex: none;
  overflow: hidden;
  font-size: 11px;
  color: var(--color-dim);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.delegate-task {
  display: -webkit-box;
  margin: 0;
  overflow: hidden;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-mut);
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.delegate-divider {
  height: 1px;
  background: var(--color-line-soft);
}

.delegate-result {
  display: flex;
  min-width: 0;
  align-items: flex-start;
  gap: 5px;
}

.delegate-result-icon {
  margin-top: 1px;
  color: var(--delegate-tone);
}

.delegate-result-text {
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-txt);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.delegate-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.delegate-duration {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  color: var(--color-dim);
  font-variant-numeric: tabular-nums;
}

.delegate-detail {
  display: inline-flex;
  margin-left: auto;
  align-items: center;
  gap: 3px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-link);
  font-size: 11px;
  cursor: pointer;
}

.delegate-detail:hover {
  text-decoration: underline;
}

@keyframes delegate-scan {
  0% {
    transform: translateX(-80%);
    opacity: 0;
  }
  40%,
  60% {
    opacity: 0.6;
  }
  100% {
    transform: translateX(80%);
    opacity: 0;
  }
}

@keyframes delegate-breathe {
  0% {
    opacity: 0.4;
    transform: scale(0.95);
  }
  100% {
    opacity: 0;
    transform: scale(1.16);
  }
}

@keyframes delegate-arrive {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes delegate-settle {
  0% {
    transform: scale(0.7);
    opacity: 0;
  }
  65% {
    transform: scale(1.15);
  }
  100% {
    transform: scale(1);
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .delegate-card[data-fresh],
  .delegate-card[data-finished] .delegate-status > svg,
  .delegate-card[data-state="running"]::before,
  .delegate-card[data-state="running"] .delegate-avatar::after {
    animation: none;
  }

  .delegate-card[data-state="running"]::before,
  .delegate-card[data-state="running"] .delegate-avatar::after {
    opacity: 0;
  }
}
</style>
