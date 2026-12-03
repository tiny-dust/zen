<script setup lang="ts">
import {
  IconArrowRight as ArrowRight,
  IconCircleCheck as CircleCheck,
  IconCircleX as CircleX,
  IconClockHour3 as Clock3,
  IconLoader2 as Loader2,
  IconRobot as Bot,
  IconSparkles as Sparkles,
  IconUsersGroup as UsersGroup,
} from "@tabler/icons-vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import { SUB_AGENT_STATUS_META, useAgentsStore } from "@/stores/agents";
import { useRightPanelStore } from "@/stores/right-panel";

import type { ToolPart } from "@/components/chat/tool-part";
import type { SubAgentStatus } from "@zen/shared";

/**
 * 委派（子 Agent）卡片：只读 spawnAgent 工具段已有的入参/结果 + 右侧 Agents 面板的
 * 真实节点状态（按 output.id 对应），不新造数据结构。
 * 模型、派发时间、耗时、结果只取真实字段；缺失时对应元素整块不渲染，不做推断。
 */
const props = defineProps<{ part: ToolPart }>();

const { t } = useI18n();
const rightPanel = useRightPanelStore();
const agentsStore = useAgentsStore();

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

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

/** 子 Agent id：spawnAgent 结果里的 id，用它关联右侧面板的真实节点 */
const agentId = computed(() => (typeof output.value.id === "string" ? output.value.id : ""));

/** 右侧面板里的实时节点；历史记录没有节点树时为空，此时只用工具段字段 */
const node = computed(
  () => (agentId.value ? agentsStore.nodes.find((item) => item.id === agentId.value) : undefined) ?? null,
);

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

/** 子 Agent 状态（snake_case）→ i18n key；spawning 是工具尚未返回时的派发中 */
const STATUS_KEYS: Record<string, string> = {
  queued: "queued",
  waiting_deps: "waitingDeps",
  waiting_user: "waitingUser",
  running: "running",
  done: "done",
  error: "error",
  cancelled: "cancelled",
};

/**
 * 状态以实时节点为准（排队→执行中→完成会跟着走）；
 * 没有节点时退回工具结果里的派发时状态，绝不把「工具已返回」当成「专家已完成」。
 */
const statusKey = computed(() => {
  const live = node.value?.status;
  if (live && STATUS_KEYS[live]) {
    return live;
  }
  const state = props.part.state;
  if (state === "input-streaming") {
    return "spawning";
  }
  if (state === "error" || state === "denied") {
    return "error";
  }
  if (state === "cancelled" || state === "interrupted") {
    return "cancelled";
  }
  const reported = output.value.status;
  if (typeof reported === "string" && STATUS_KEYS[reported]) {
    return reported;
  }
  return state === "running" ? "running" : "";
});

const statusLabel = computed(() => {
  const key = statusKey.value;
  const i18nKey = key === "spawning" ? "spawning" : STATUS_KEYS[key];
  return i18nKey ? t(`chat.delegate.status.${i18nKey}`) : "";
});

/** 状态图标与语义色：与右侧 Agents 面板共用一套元信息，spawning 单独给旋转图标 */
const statusMeta = computed(() => {
  const key = statusKey.value;
  if (key === "spawning") {
    return { icon: Loader2, cls: "text-[var(--color-mut)]", spin: true };
  }
  const meta = SUB_AGENT_STATUS_META[key as SubAgentStatus];
  if (!meta) {
    return null;
  }
  return { icon: meta.icon, cls: meta.cls, spin: key === "running" };
});

/** 派发时间：只有节点记录了开始时间才显示 */
const dispatchedAt = computed(() => {
  const startedAt = node.value?.startedAt;
  if (!startedAt) {
    return "";
  }
  const date = new Date(startedAt);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return t("chat.delegate.dispatchedAt", { time });
});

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
  const candidates = [
    live?.result,
    live?.error,
    props.part.error,
    props.part.summary,
  ];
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

const resultFailed = computed(() => statusKey.value === "error");

/** 详情：打开右侧 Agents 面板并定位到该子 Agent */
function openAgents() {
  if (agentId.value) {
    agentsStore.select(agentId.value);
  }
  rightPanel.ensureTab?.("agents");
}
</script>

<template>
  <div class="delegate" :data-state="part.state">
    <!-- 左侧：主会话节点 + 派发时间，用一条细线连到右侧卡片 -->
    <div class="delegate-origin">
      <span class="delegate-origin-avatar" aria-hidden="true">
        <Sparkles class="size-3.5" />
      </span>
      <span class="delegate-origin-label">{{ t("chat.delegate.mainSession") }}</span>
      <span v-if="dispatchedAt" class="delegate-origin-time">{{ dispatchedAt }}</span>
    </div>
    <span class="delegate-link" aria-hidden="true" />

    <section class="delegate-card" :aria-label="t('chat.delegate.title')">
      <header class="delegate-head">
        <Bot class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
        <span class="delegate-title">{{ t("chat.delegate.title") }}</span>
        <span v-if="statusLabel && statusMeta" class="delegate-status" :class="statusMeta.cls">
          <component
            :is="statusMeta.icon"
            class="size-3.5 flex-none"
            :class="statusMeta.spin ? 'animate-spin' : ''"
            aria-hidden="true"
          />
          {{ statusLabel }}
        </span>
      </header>

      <!-- 专家行：头像 + 名（专家名优先，未派专家时退回落计划时的子 Agent 名）+ 实际模型 -->
      <div v-if="expertName || agentName || expertModel" class="delegate-agent">
        <span class="delegate-avatar" aria-hidden="true">
          <UsersGroup class="size-3.5" />
        </span>
        <span v-if="expertName" class="delegate-expert">{{ expertName }}</span>
        <span v-else class="delegate-name">{{ agentName }}</span>
        <span v-if="expertModel" class="delegate-model">{{ expertModel }}</span>
      </div>

      <p v-if="taskSummary" class="delegate-task" :title="taskSummary">{{ taskSummary }}</p>

      <template v-if="resultLine">
        <span class="delegate-divider" aria-hidden="true" />
        <div class="delegate-result" :aria-label="t('chat.delegate.result')">
          <CircleX v-if="resultFailed" class="size-3.5 flex-none text-[var(--color-err)]" aria-hidden="true" />
          <CircleCheck v-else class="size-3.5 flex-none text-[var(--color-ok)]" aria-hidden="true" />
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
    </section>
  </div>
</template>

<style scoped>
/* 容器查询：卡片本身变窄（侧栏/右栏占用后）时收起主会话列，不按视口判断 */
.delegate {
  display: flex;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  align-items: flex-start;
  gap: 0;
  container-type: inline-size;
}

.delegate-origin {
  display: flex;
  width: 56px;
  flex: none;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding-top: 8px;
}

.delegate-origin-avatar {
  display: grid;
  width: 22px;
  height: 22px;
  place-items: center;
  border: 1px solid var(--color-line);
  border-radius: 999px;
  background: var(--color-chip-bg);
  color: var(--color-mut);
}

.delegate-origin-label {
  font-size: 10px;
  line-height: 1.3;
  color: var(--color-mut);
  white-space: nowrap;
}

.delegate-origin-time {
  font-size: 10px;
  line-height: 1.3;
  color: var(--color-dim);
  white-space: nowrap;
}

/* 连线：高度对齐头像中线，只在主会话列与卡片之间，不伸到卡片外 */
.delegate-link {
  width: 12px;
  flex: none;
  margin-top: 18px;
  border-top: 1px solid var(--color-line);
}

.delegate-card {
  display: flex;
  min-width: 0;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-panel);
}

.delegate-head {
  display: flex;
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
  display: grid;
  width: 20px;
  height: 20px;
  flex: none;
  place-items: center;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-accent) 12%, transparent);
  color: var(--color-accent);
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
}

.delegate-detail {
  display: inline-flex;
  margin-left: auto;
  align-items: center;
  gap: 3px;
  padding: 0;
  border: 0;
  background: transparent;
  font-size: 11px;
  color: var(--color-link);
  cursor: pointer;
}

.delegate-detail:hover {
  text-decoration: underline;
}

@container (max-width: 420px) {
  .delegate-origin,
  .delegate-link {
    display: none;
  }
}
</style>
