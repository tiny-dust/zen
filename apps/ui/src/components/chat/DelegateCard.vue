<script setup lang="ts">
import { IconArrowRight as ArrowRight, IconRobot as Bot } from "@tabler/icons-vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import { useRightPanelStore } from "@/stores/right-panel";

import type { ToolPart } from "@/components/chat/tool-part";

/**
 * 委派（子 Agent）卡片：只读 spawnAgent 工具段已有的入参/结果，不新造数据结构。
 * 字段缺失时整行不渲染（例如结果里没有专家名就不显示专家 chip），不做推断。
 * 耗时等未落库的字段同样不显示，避免编造。
 */
const props = defineProps<{ part: ToolPart }>();

const { t } = useI18n();
const rightPanel = useRightPanelStore();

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

/** 专家名：只认 spawnAgent 结果里的 expert.name（入参 expert 可能是 id，不直接外显） */
const expertName = computed(() => {
  const expert = record(output.value.expert);
  return typeof expert.name === "string" ? expert.name.trim() : "";
});

/** 子 Agent 状态 → i18n key；spawning 是工具尚未返回时的派发中 */
const STATUS_KEYS: Record<string, string> = {
  queued: "queued",
  waiting_deps: "waitingDeps",
  waiting_user: "waitingUser",
  running: "running",
  done: "done",
  error: "error",
  cancelled: "cancelled",
};

const statusKey = computed(() => {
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
    return STATUS_KEYS[reported];
  }
  return state === "running" ? "running" : "";
});

const statusLabel = computed(() =>
  statusKey.value ? t(`chat.delegate.status.${statusKey.value}`) : "",
);

/** 状态用文字语义（成功/失败/等待各一色），不靠底色整行染色 */
const statusClass = computed(() => {
  switch (statusKey.value) {
    case "done":
      return "text-[var(--color-ok)]";
    case "error":
      return "text-[var(--color-err)]";
    case "cancelled":
      return "text-[var(--color-dim)]";
    default:
      return "text-[var(--color-mut)]";
  }
});

/** 详情：打开右侧 Agents 面板查看子 Agent 的过程与结果 */
function openAgents() {
  rightPanel.ensureTab?.("agents");
}
</script>

<template>
  <section class="delegate-card" :data-state="part.state">
    <div class="delegate-head">
      <Bot class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
      <span class="delegate-title">{{ t("chat.delegate.title") }}</span>
      <span v-if="statusLabel" class="delegate-status" :class="statusClass">{{ statusLabel }}</span>
    </div>

    <div v-if="agentName || expertName" class="delegate-agent">
      <span v-if="agentName" class="delegate-name">{{ agentName }}</span>
      <span v-if="expertName" class="delegate-expert">{{ expertName }}</span>
    </div>

    <p v-if="taskSummary" class="delegate-task">{{ taskSummary }}</p>

    <div class="delegate-foot">
      <button type="button" class="delegate-detail" @click="openAgents">
        {{ t("chat.delegate.detail") }}
        <ArrowRight class="size-3" aria-hidden="true" />
      </button>
    </div>
  </section>
</template>

<style scoped>
.delegate-card {
  display: flex;
  width: 100%;
  min-width: 0;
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
  margin-left: auto;
  flex: none;
  font-size: 11px;
  white-space: nowrap;
}

.delegate-agent {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
}

.delegate-name {
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-txt-strong);
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 专家 chip：小徽标，与子 Agent 名同一行 */
.delegate-expert {
  flex: none;
  padding: 0 6px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-xs);
  background: var(--color-chip-bg);
  font-size: 11px;
  line-height: 16px;
  color: var(--color-mut);
}

.delegate-task {
  margin: 0;
  overflow: hidden;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-mut);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.delegate-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
}

.delegate-detail {
  display: inline-flex;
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
</style>
