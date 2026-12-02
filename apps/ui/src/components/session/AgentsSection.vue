<script setup lang="ts">
import { IconRobot as Bot, IconRotate as RotateCcw, IconTerminal2 as SquareTerminal } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { ref } from "vue";
import { useI18n } from "vue-i18n";

import SessionSectionHead from "@/components/session/SessionSectionHead.vue";
import { Button } from "@/components/ui/button";
import { SUB_AGENT_STATUS_META, useAgentsStore } from "@/stores/agents";
import { useRightPanelStore } from "@/stores/right-panel";

import type { AgentNode } from "@/stores/agents";
import type { SubAgentStatus } from "@zen/shared";

/**
 * 会话信息悬浮窗「子 Agent」节：主 Agent 派发的子 Agent 全量罗列。
 * 点击一行在右栏 Agents 面板展示该 Agent 的消息（任务 / 日志 / 结果）。
 */
const agentsStore = useAgentsStore();
const rightPanel = useRightPanelStore();
const { t } = useI18n();
const { nodes } = storeToRefs(agentsStore);
const open = ref(true);

function meta(status: SubAgentStatus) {
  return SUB_AGENT_STATUS_META[status] ?? SUB_AGENT_STATUS_META.queued;
}

function openMessages(node: AgentNode) {
  agentsStore.select(node.id);
  rightPanel.ensureTab("agents");
}

/** 失败/取消的子 Agent 可手动重试；结果经状态流转反馈（失败原因见右栏消息面板） */
function canRetry(node: AgentNode) {
  return node.status === "error" || node.status === "cancelled";
}

async function onRetry(node: AgentNode) {
  await agentsStore.retry(node);
}

/** 独占资源 → 中文标签（busyResource 展示用） */
const BUSY_RESOURCE_LABELS: Record<"write" | "terminal" | "browser", () => string> = {
  write: () => t("shell.resourceWrite"),
  terminal: () => t("shell.resourceTerminal"),
  browser: () => t("shell.resourceBrowser"),
};

/** 状态行补充信息：尝试次数 / 独占资源 / 等待回答 */
function extraLine(node: AgentNode): string {
  const parts: string[] = [];
  if (node.status === "waiting_user" || node.waitingUser) {
    parts.push(t("shell.waitingUserAnswer"));
  }
  if (node.maxAttempts > 1) {
    parts.push(t("shell.attemptOf", { current: node.attempts, total: node.maxAttempts }));
  }
  if (node.busyResource) {
    parts.push(t("shell.occupiedResource", { resource: BUSY_RESOURCE_LABELS[node.busyResource]() }));
  }
  return parts.join(" · ");
}
</script>

<template>
  <!-- 无子 Agent 时整节隐藏（含空态文案），不再占一节位置 -->
  <section v-if="nodes.length" class="flex flex-col">
    <SessionSectionHead
      :icon="Bot"
      :title="t('shell.subAgents')"
      :open="open"
      :count="`${nodes.filter((item) => item.status === 'running' || item.status === 'waiting_user').length}/${nodes.length}`"
      @toggle="open = !open"
    />

    <div v-if="open" class="mt-1 flex flex-col gap-1">
      <Button
        v-for="node in nodes"
        :key="node.id"
        variant="ghost"
        class="h-auto min-h-7 w-full justify-start gap-2 rounded-[var(--radius-sm)] px-1 py-1 text-left font-normal hover:bg-[var(--color-menu-hover)]"
        :title="t('shell.agentTaskTitle', { task: node.task })"
        @click="openMessages(node)"
      >
        <component
          :is="meta(node.status).icon"
          class="size-3.5 flex-none"
          :class="[
            meta(node.status).cls,
            node.status === 'running' ? 'animate-spin' : '',
          ]"
          aria-hidden="true"
        />
        <span class="min-w-0 flex-1 truncate text-[12px] text-[var(--color-txt)]">
          {{ node.name }}
        </span>
        <span
          v-if="node.expert"
          class="flex min-w-0 max-w-[40%] flex-none items-center gap-1 truncate rounded-full bg-[var(--color-chip-bg)] px-1.5 text-[10px] text-[var(--color-mut)]"
          :title="node.expert.model ? t('shell.agentExpertWithModel', { expert: node.expert.name, model: node.expert.model }) : t('shell.agentExpertTitle', { expert: node.expert.name })"
        >
          {{ node.expert.name }}
          <template v-if="node.expert.model"> · {{ node.expert.model }}</template>
        </span>
        <span v-if="extraLine(node)" class="flex-none text-[10px] text-[var(--color-dim)]">
          {{ extraLine(node) }}
        </span>
        <span class="flex-none text-[10px] text-[var(--color-mut)]">
          {{ meta(node.status).label }}
        </span>
        <SquareTerminal
          v-if="node.busyResource === 'terminal'"
          class="size-3 flex-none text-[var(--color-dim)]"
          aria-hidden="true"
        />
        <span
          v-if="canRetry(node)"
          role="button"
          tabindex="0"
          class="flex-none rounded-[var(--radius-sm)] p-0.5 text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt)]"
          :title="t('common.retry')"
          :aria-label="t('shell.retryAgent')"
          @click.stop="onRetry(node)"
          @keydown.enter.stop="onRetry(node)"
        >
          <RotateCcw class="size-3" aria-hidden="true" />
        </span>
      </Button>
    </div>
  </section>
</template>
