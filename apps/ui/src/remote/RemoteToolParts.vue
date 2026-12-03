<script setup lang="ts">
import {
  IconCircleCheck as CircleCheck,
  IconCircleX as CircleX,
  IconRobot as Bot,
  IconLoader2 as Loader2,
  IconTool as Wrench,
} from "@tabler/icons-vue";
import { computed } from "vue";

import { remoteCopy } from "./copy";

import type { RemoteToolPart } from "./useRemote";

/**
 * 手机端工具段：有 parts 才渲染。
 * 委派卡复用桌面 DelegateCard 的数据来源（spawnAgent 的入参名/任务摘要/派发状态/专家名），
 * 但只保留紧凑样式：标题 + 状态 + 一行结果；缺字段的元素整块不渲染，不做推断。
 */
const props = defineProps<{ parts: RemoteToolPart[] }>();

const DELEGATE_TOOL = "spawnAgent";
const STATUS_LABELS = remoteCopy.parts.status as Record<string, string>;

const delegates = computed(() => props.parts.filter((part) => part.toolName === DELEGATE_TOOL));
const otherTools = computed(() => props.parts.filter((part) => part.toolName !== DELEGATE_TOOL));

/** 委派状态：桌面派发结果里的状态优先，其次工具自身状态；映射不到就不显示状态。 */
function statusOf(part: RemoteToolPart) {
  const reported = part.delegate?.status ?? "";
  const key = reported && STATUS_LABELS[reported] ? reported : part.state;
  const label = STATUS_LABELS[key] ?? "";
  return {
    label,
    failed: key === "error" || key === "denied" || key === "interrupted",
    running: key === "running" || key === "input-streaming" || key === "awaiting-approval",
  };
}

/** 结果只取工具真实的 error/summary，多行只留首行 */
function resultOf(part: RemoteToolPart): string {
  const text = (part.error || part.summary || "").trim();
  return text.split("\n")[0]?.trim() ?? "";
}

/** 工具摘要：真实条数 + 各状态计数（未知状态原样透出，便于排查） */
const toolSummary = computed(() => {
  if (!otherTools.value.length) return "";
  const counts = new Map<string, number>();
  for (const tool of otherTools.value) {
    const label = STATUS_LABELS[tool.state] ?? tool.state;
    if (!label) continue;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [
    remoteCopy.parts.toolSummary.replace("{n}", String(otherTools.value.length)),
    ...[...counts].map(([label, count]) => `${label} ${count}`),
  ].join(" · ");
});
</script>

<template>
  <div v-if="parts.length" class="remote-parts" :aria-label="remoteCopy.parts.label">
    <article
      v-for="part in delegates"
      :key="part.toolCallId"
      class="remote-delegate"
      :data-state="part.state"
    >
      <header class="remote-delegate-head">
        <Bot class="remote-delegate-icon" aria-hidden="true" />
        <span class="remote-delegate-title">{{ remoteCopy.parts.delegateTitle }}</span>
        <span v-if="part.delegate?.expert || part.delegate?.name" class="remote-delegate-name">
          {{ part.delegate?.expert || part.delegate?.name }}
        </span>
        <span v-if="statusOf(part).label" class="remote-delegate-status">
          <Loader2 v-if="statusOf(part).running" class="remote-delegate-spin" aria-hidden="true" />
          {{ statusOf(part).label }}
        </span>
      </header>
      <p v-if="part.delegate?.task" class="remote-delegate-task">{{ part.delegate.task }}</p>
      <p v-if="resultOf(part)" class="remote-delegate-result">
        <CircleX v-if="statusOf(part).failed" class="remote-delegate-result-icon is-failed" aria-hidden="true" />
        <CircleCheck v-else class="remote-delegate-result-icon" aria-hidden="true" />
        <span class="remote-delegate-result-text">{{ resultOf(part) }}</span>
      </p>
    </article>

    <p v-if="toolSummary" class="remote-tool-summary">
      <Wrench class="remote-tool-summary-icon" aria-hidden="true" />
      <span>{{ toolSummary }}</span>
    </p>
  </div>
</template>

<style scoped>
.remote-parts {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
  margin: 8px 0 2px;
}

.remote-delegate {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-md);
  background: var(--color-panel);
}

.remote-delegate-head {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
}

.remote-delegate-icon {
  width: 14px;
  height: 14px;
  flex: none;
  color: var(--color-mut);
}

.remote-delegate-title {
  flex: none;
  font-size: 12px;
  font-weight: 500;
  color: var(--color-txt);
}

.remote-delegate-name {
  min-width: 0;
  overflow: hidden;
  font-size: 12px;
  color: var(--color-mut);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.remote-delegate-status {
  display: inline-flex;
  margin-left: auto;
  flex: none;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  color: var(--color-mut);
  white-space: nowrap;
}

.remote-delegate-spin {
  width: 12px;
  height: 12px;
  animation: remote-spin 1s linear infinite;
}

.remote-delegate-task {
  margin: 0;
  overflow: hidden;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-mut);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.remote-delegate-result {
  display: flex;
  min-width: 0;
  margin: 0;
  align-items: center;
  gap: 4px;
}

.remote-delegate-result-icon {
  width: 12px;
  height: 12px;
  flex: none;
  color: var(--color-ok);
}

.remote-delegate-result-icon.is-failed {
  color: var(--color-err);
}

.remote-delegate-result-text {
  min-width: 0;
  overflow: hidden;
  font-size: 12px;
  color: var(--color-txt);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.remote-tool-summary {
  display: flex;
  min-width: 0;
  margin: 0;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--color-dim);
}

.remote-tool-summary-icon {
  width: 12px;
  height: 12px;
  flex: none;
}

@keyframes remote-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
