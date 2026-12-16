<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
import {
  IconPlayerStop as Stop,
  IconRobot as Bot,
  IconRotate as RotateCcw,
  IconTerminal2 as SquareTerminal,
} from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { ref } from "vue";
import { useI18n } from "vue-i18n";

import SessionSectionHead from "@/components/session/SessionSectionHead.vue";
import { Button } from "@/components/ui/button";
import { SUB_AGENT_STATUS_META, subAgentControlMessage, useAgentsStore } from "@/stores/agents";
import { useRightPanelStore } from "@/stores/right-panel";

import type { AgentNode } from "@/stores/agents";

/** 当前会话子任务；团队与讨论由独立 TeamDiscussionSection 展示。 */
const agentsStore = useAgentsStore();
const rightPanel = useRightPanelStore();
const { t } = useI18n();
const { nodes } = storeToRefs(agentsStore);
const open = ref(true);
function meta(status: AgentNode["status"]) {
  return SUB_AGENT_STATUS_META[status] ?? SUB_AGENT_STATUS_META.queued;
}

function openMessages(node: AgentNode) {
  agentsStore.select(node.id);
  rightPanel.ensureTab("agents");
}

/** 运行中可取消、失败/取消可重试：判定与互斥都放在 store，两个面板共用 */
const { canCancel, canRetry } = agentsStore;
/** 取消 / 重试被拒的可见原因（不静默）：显示在子 Agent 节顶部 */
const controlError = ref("");

/** 取消中：入口禁用，不重复下发 */
function isCancelling(node: AgentNode): boolean {
  return agentsStore.cancelStateOf(node)?.phase === "cancelling";
}

/** 清理失败：显示真实原因而不是成功样式 */
function cancelFailed(node: AgentNode): string {
  const state = agentsStore.cancelStateOf(node);
  return state?.phase === "cleanup_failed" ? subAgentControlMessage(state) : "";
}

async function onCancel(node: AgentNode) {
  controlError.value = "";
  const result = await agentsStore.cancel(node);
  if (!result.ok) {
    controlError.value = subAgentControlMessage(result);
  }
}

async function onRetry(node: AgentNode) {
  controlError.value = "";
  const result = await agentsStore.retry(node);
  if (!result.ok) {
    controlError.value = subAgentControlMessage(result);
  }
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

    <div v-if="open" class="mt-0 flex min-w-0 flex-col gap-1.5">
      <p
        v-if="controlError"
        class="m-0 break-words px-1 text-[10.5px] text-[var(--color-err)]"
        role="alert"
      >
        {{ controlError }}
      </p>
      <Button
        v-for="node in nodes"
        :key="node.id"
        variant="ghost"
        class="h-auto min-h-8 w-full justify-start gap-2 rounded-[6px] border border-[var(--color-line-soft)] bg-[var(--color-sunken)] px-2 py-[6px] text-left font-normal hover:bg-[var(--color-side-hover)] dark:hover:bg-[var(--color-side-hover)]"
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
        <span class="min-w-0 flex-1 truncate text-[length:var(--font-size-xs)] text-[var(--color-txt)]">
          {{ node.name }}
        </span>
        <Tag
            size="compact"
            variant="secondary"
          v-if="node.expert"
          class="min-w-0 max-w-[40%] bg-[var(--color-chip-bg)] text-[var(--color-mut)]"
          :title="node.expert.model ? t('shell.agentExpertWithModel', { expert: node.expert.name, model: node.expert.model }) : t('shell.agentExpertTitle', { expert: node.expert.name })"
        >
          {{ node.expert.name }}
          <template v-if="node.expert.model"> · {{ node.expert.model }}</template>
        </Tag>
        <span v-if="extraLine(node)" class="flex-none text-[10.5px] text-[var(--color-dim)]">
          {{ extraLine(node) }}
        </span>
        <span class="flex-none text-[10.5px] text-[var(--color-mut)]">
          {{ meta(node.status).label }}
        </span>
        <SquareTerminal
          v-if="node.busyResource === 'terminal'"
          class="size-3 flex-none text-[var(--color-dim)]"
          aria-hidden="true"
        />
        <span
          v-if="cancelFailed(node)"
          class="max-w-[140px] flex-none truncate text-[10.5px] text-[var(--color-err)]"
          :title="cancelFailed(node)"
          role="alert"
        >
          {{ cancelFailed(node) }}
        </span>
        <span
          v-if="canCancel(node)"
          role="button"
          :tabindex="isCancelling(node) ? -1 : 0"
          :aria-disabled="isCancelling(node)"
          class="flex-none rounded-[var(--radius-sm)] p-0.5"
          :class="
            isCancelling(node)
              ? 'cursor-not-allowed text-[var(--color-dim)] opacity-50'
              : 'text-[var(--color-mut)] hover:bg-[var(--color-side-hover)] hover:text-[var(--color-txt)]'
          "
          :title="isCancelling(node) ? t('app.agents.cancelling') : t('app.agents.cancelAgent')"
          :aria-label="t('app.agents.cancelAgent')"
          @click.stop="!isCancelling(node) && onCancel(node)"
          @keydown.enter.stop="!isCancelling(node) && onCancel(node)"
        >
          <Stop class="size-3" aria-hidden="true" />
        </span>
        <span
          v-if="canRetry(node)"
          role="button"
          tabindex="0"
          class="flex-none rounded-[var(--radius-sm)] p-0.5 text-[var(--color-mut)] hover:bg-[var(--color-side-hover)] hover:text-[var(--color-txt)]"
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
