<script setup lang="ts">
import { IconCheck as Check, IconAlertCircle as CircleAlert, IconMessageCircleQuestion as MessageCircleQuestion, IconPlayerStop as Stop, IconRotate as RotateCcw, IconTarget as Target } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import { Response } from "@/components/ai-elements/response";
import ToolCallGroup from "@/components/chat/ToolCallGroup.vue";
import FeatureIcon from "@/components/icon/FeatureIcon.vue";
import { Tag } from "@/components/ui/tag";
import { SUB_AGENT_STATUS_META, subAgentControlMessage, useAgentsStore } from "@/stores/agents";

import type { AgentNode } from "@/stores/agents";
import type { AgentTranscriptEntry, ChatMessagePart, ToolCallState } from "@vela/shared";

/**
 * 右栏 Agents 面板：全宽展示所选子 Agent 的消息流，渲染组件与主信息流一致
 * （正文 markdown / 思考块 / 工具卡 / 用户气泡）。悬浮信息卡点击子 Agent 直达，
 * 顶部只保留一条紧凑切换条用于在多个子 Agent 之间换人，不再有二级列表页。
 */
const agentsStore = useAgentsStore();
const { nodes, selected, selectedId, running, limit } = storeToRefs(agentsStore);
const { t } = useI18n();

/** 未选中或选中项已消失时自动落到首个活跃节点（否则第一个） */
watch(
  [nodes, selectedId],
  () => {
    if (selectedId.value && nodes.value.some((item) => item.id === selectedId.value)) {
      return;
    }
    const active =
      nodes.value.find((item) => item.status === "running" || item.status === "waiting_user") ??
      nodes.value[0];
    selectedId.value = active?.id ?? "";
  },
  { immediate: true },
);

function meta(status: SubAgentStatusLike) {
  return SUB_AGENT_STATUS_META[status] ?? SUB_AGENT_STATUS_META.queued;
}

type SubAgentStatusLike = AgentNode["status"];

/** 仍在推进的状态：耗时要随时钟增长；终态用 endedAt 定格 */
const ACTIVE_STATUS: ReadonlySet<SubAgentStatusLike> = new Set(["running", "waiting_user"]);
const now = ref(Date.now());
let ticker: number | undefined;

onMounted(() => {
  ticker = window.setInterval(() => {
    now.value = Date.now();
  }, 1_000);
});

onUnmounted(() => {
  if (ticker !== undefined) {
    window.clearInterval(ticker);
    ticker = undefined;
  }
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

/** 真实耗时：运行中按当前时钟，终态用 endedAt；缺时间戳返回空串而不是 0s */
function elapsedLabel(node: AgentNode): string {
  if (!node.startedAt) {
    return "";
  }
  const end = node.endedAt ?? (ACTIVE_STATUS.has(node.status) ? now.value : undefined);
  return end == null ? "" : formatDuration(end - node.startedAt);
}

type RowKind = "task" | "text" | "reasoning" | "tool" | "ask" | "error" | "system" | "result";

interface Row {
  key: string;
  kind: RowKind;
  text: string;
  time?: number;
  toolName?: string;
  state?: ToolCallState;
  args?: unknown;
  output?: string;
  summary?: string;
}

/** transcript 条目 → 展示行（工具行保留结构化字段，供分组渲染工具卡） */
function entryRow(entry: AgentTranscriptEntry): Row {
  return {
    key: entry.id,
    kind: entry.kind,
    text: entry.text,
    time: entry.t,
    toolName: entry.toolName,
    state: entry.state,
    args: entry.args,
    output: entry.output,
    summary: entry.summary,
  };
}

/** 选中 Agent 的消息流：任务 → transcript（按时间合并运行日志）→ 结果/错误 */
const rows = computed<Row[]>(() => {
  const node: AgentNode | null = selected.value;
  if (!node) {
    return [];
  }
  const list: Row[] = [];
  if (node.task) {
    list.push({ key: "task", kind: "task", text: node.task });
  }
  const merged: Array<{ t: number; row: Row }> = [
    ...(node.transcript ?? []).map((entry) => ({ t: entry.t, row: entryRow(entry) })),
    ...node.log.map((line) => ({
      t: line.t,
      row: {
        key: `log-${line.t}-${line.text.slice(0, 24)}`,
        kind: "system" as const,
        text: line.text,
        time: line.t,
      },
    })),
  ];
  merged.sort((a, b) => a.t - b.t);
  list.push(...merged.map((item) => item.row));
  if (node.result) {
    list.push({ key: "result", kind: "result", text: node.result });
  }
  if (node.error) {
    list.push({ key: "error", kind: "error", text: node.error });
  }
  return list;
});

/**
 * 展示分段：正文/思考按 parts 渲染（与主信息流同构），连续工具行合并为一组工具卡。
 */
interface Segment {
  key: string;
  kind: "task" | "text" | "reasoning" | "ask" | "error" | "result" | "system" | "tools";
  text: string;
  parts?: ChatMessagePart[];
}

const FAILED_STATES: ReadonlySet<ToolCallState> = new Set(["error", "denied", "cancelled", "interrupted"]);

function toolPartOf(row: Row): ChatMessagePart {
  const failed = row.state ? FAILED_STATES.has(row.state) : false;
  return {
    type: "tool",
    toolCallId: row.key,
    toolName: row.toolName ?? "tool",
    state: row.state ?? "ok",
    args: row.args,
    summary: row.summary || row.text,
    error: failed ? row.summary || row.text : undefined,
    output: row.output,
  };
}

const segments = computed<Segment[]>(() => {
  const list: Segment[] = [];
  for (const row of rows.value) {
    if (row.kind === "tool") {
      const previous = list.at(-1);
      if (previous?.kind === "tools") {
        previous.parts?.push(toolPartOf(row));
      } else {
        list.push({ key: row.key, kind: "tools", text: "", parts: [toolPartOf(row)] });
      }
      continue;
    }
    if (row.kind === "text") {
      // 正文累计展示由 Response 组件承接：保持一条一段，key 用条目 id
      list.push({ key: row.key, kind: "text", text: row.text });
      continue;
    }
    if (row.kind === "reasoning") {
      list.push({ key: row.key, kind: "reasoning", text: row.text });
      continue;
    }
    if (row.kind === "task") {
      list.push({ key: row.key, kind: "task", text: row.text });
      continue;
    }
    if (row.kind === "ask") {
      list.push({ key: row.key, kind: "ask", text: row.text });
      continue;
    }
    list.push({ key: row.key, kind: row.kind, text: row.text });
  }
  return list;
});

function kindLabel(row: Row): string {
  switch (row.kind) {
    case "result":
      return t("panels.resultLabel");
    case "error":
      return t("panels.errorLabel");
    default:
      return "";
  }
}

const segmentKindLabel = (kind: "result" | "error") =>
  kindLabel({ key: "", kind, text: "" } as Row);

/** 取消 / 重试的失败原因：统一走 store 的文案映射，不静默吞掉原因码 */
const controlError = ref("");
const canCancel = computed(() => {
  const node = selected.value;
  return node ? agentsStore.canCancel(node) : false;
});
const canRetry = computed(() => {
  const node = selected.value;
  return node ? agentsStore.canRetry(node) : false;
});
/** 取消请求在途：按钮禁用，不重复下发 */
const cancelling = computed(() =>
  selected.value ? agentsStore.cancelStateOf(selected.value)?.phase === "cancelling" : false,
);
/** 清理失败：显示真实原因，不用成功样式 */
const cancelFailed = computed(() => {
  const state = selected.value ? agentsStore.cancelStateOf(selected.value) : null;
  return state?.phase === "cleanup_failed" ? subAgentControlMessage(state) : "";
});

/** 取消单个子任务：只停它，不动主会话与其他子任务 */
async function onCancel() {
  const node = selected.value;
  if (!node) {
    return;
  }
  controlError.value = "";
  const result = await agentsStore.cancel(node);
  if (!result.ok) {
    controlError.value = subAgentControlMessage(result);
  }
}

async function onRetry() {
  const node = selected.value;
  if (!node) {
    return;
  }
  controlError.value = "";
  const result = await agentsStore.retry(node);
  if (!result.ok) {
    controlError.value = subAgentControlMessage(result);
  }
}
</script>

<template>
  <div class="flex h-full min-h-0 flex-col" :aria-label="t('panels.agentMessages')">
    <!-- 面板头：是谁 / 什么状态 / 跑了多久 / 并发额度，切换条紧随其后 -->
    <header class="flex flex-none flex-col gap-1.5 border-b border-[var(--color-line-soft)] pb-2">
      <div class="flex min-w-0 items-center gap-2 px-1 text-[length:var(--font-size-sm)] text-[var(--color-mut)]">
        <FeatureIcon name="agent" class="size-3.5 flex-none" />
        <span v-if="selected" class="min-w-0 truncate font-medium text-[var(--color-txt-strong)]">
          {{ selected.name }}
        </span>
        <span v-if="selected" class="flex-none" :class="meta(selected.status).cls">
          {{ meta(selected.status).label }}
        </span>
        <Tag
                size="compact"
          v-if="selected?.expert"
          variant="outline"
          class="max-w-[160px]"
          :title="selected.expert.model ? t('panels.expertWithModel', { expert: selected.expert.name, model: selected.expert.model }) : t('panels.expertTitle', { expert: selected.expert.name })"
        >
          {{ selected.expert.name }}
          <template v-if="selected.expert.model"> · {{ selected.expert.model }}</template>
        </Tag>
        <span
          v-if="selected && elapsedLabel(selected)"
          class="flex-none tabular-nums text-[length:var(--font-size-xs)] text-[var(--color-dim)]"
          :title="selected.error || selected.result || ''"
        >
          {{ elapsedLabel(selected) }}
        </span>
        <button
          v-if="selected && canCancel"
          type="button"
          class="flex h-6 flex-none items-center gap-1 rounded-full border border-[var(--color-line)] px-2 text-[length:var(--font-size-xs)] text-[var(--color-txt)] transition-colors hover:bg-[var(--color-menu-hover)] disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent"
          :disabled="cancelling"
          :aria-label="t('app.agents.cancelAgent')"
          @click="onCancel"
        >
          <Stop class="size-3" aria-hidden="true" />
          {{ cancelling ? t("app.agents.cancelling") : t("app.agents.cancel") }}
        </button>
        <button
          v-if="selected && canRetry"
          type="button"
          class="flex h-6 flex-none items-center gap-1 rounded-full border border-[var(--color-line)] px-2 text-[length:var(--font-size-xs)] text-[var(--color-txt)] transition-colors hover:bg-[var(--color-menu-hover)]"
          :aria-label="t('panels.retryAgent')"
          @click="onRetry"
        >
          <RotateCcw class="size-3" aria-hidden="true" />
          {{ t("panels.retry") }}
        </button>
        <span class="ml-auto flex-none tabular-nums text-[11px] text-[var(--color-dim)]">
          {{ t("panels.concurrency", { running, limit }) }}
        </span>
      </div>

      <div
        v-if="nodes.length > 1"
        class="flex flex-none gap-1 overflow-x-auto px-1 pb-0.5 [scrollbar-width:thin]"
        role="tablist"
        :aria-label="t('panels.switchAgent')"
      >
        <button
          v-for="node in nodes"
          :key="node.id"
          type="button"
          role="tab"
          :aria-selected="node.id === selectedId"
          class="flex h-6 flex-none items-center gap-1 rounded-full px-2 text-[length:var(--font-size-xs)] font-normal transition-colors"
          :class="
            node.id === selectedId
              ? 'bg-[var(--color-menu-active)] font-medium text-[var(--color-txt-strong)]'
              : 'text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt)]'
          "
          @click="agentsStore.select(node.id)"
        >
          <component
            :is="meta(node.status).icon"
            class="size-3 flex-none"
            :class="[meta(node.status).cls, node.status === 'running' ? 'animate-spin' : '']"
            aria-hidden="true"
          />
          <span class="max-w-[160px] truncate">{{ node.name }}</span>
          <span
            v-if="node.expert"
            class="max-w-[96px] flex-none truncate text-[10px] text-[var(--color-dim)]"
            :title="node.expert.model ? t('panels.expertWithModel', { expert: node.expert.name, model: node.expert.model }) : t('panels.expertTitle', { expert: node.expert.name })"
          >
            {{ node.expert.name }}
          </span>
        </button>
      </div>
    </header>

    <p
      v-if="cancelFailed || controlError"
      class="m-0 px-1 pt-1.5 text-[11px] text-[var(--color-danger-fg)]"
      role="alert"
    >
      {{ cancelFailed || controlError }}
    </p>

    <!-- 消息流：任务卡 → 过程（正文 / 思考 / 工具）→ 结果，与主信息流同一套组件 -->
    <div class="min-h-0 flex-1 overflow-auto px-1 pt-2" :aria-label="t('panels.agentTranscript')">
      <p v-if="!selected" class="m-0 px-1 py-3 text-[12px] text-[var(--color-dim)]">
        {{ t("panels.noAgentMessages") }}
      </p>
      <div v-else class="mx-auto flex w-full flex-col gap-3">
        <template v-for="seg in segments" :key="seg.key">
          <!-- 任务：左对齐的任务卡，和 Agent 自己的输出同侧阅读 -->
          <div
            v-if="seg.kind === 'task'"
            class="rounded-[var(--radius-md)] border border-[var(--color-line)] bg-[var(--color-side)] px-3 py-2"
          >
            <div class="mb-1 flex items-center gap-1.5 text-[11px] text-[var(--color-dim)]">
              <Target class="size-3 flex-none" aria-hidden="true" />
              <span>{{ t("panels.taskLabel") }}</span>
            </div>
            <p class="m-0 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-[var(--color-txt-strong)]">
              {{ seg.text }}
            </p>
          </div>

          <!-- 工具组：与主信息流同一张工具卡 -->
          <ToolCallGroup v-else-if="seg.kind === 'tools'" :tools="(seg.parts ?? []) as never" />

          <!-- 正文：与助手气泡相同的 markdown 渲染 -->
          <Response
            v-else-if="seg.kind === 'text'"
            :content="seg.text"
            class="md-content w-full min-w-0 max-w-full"
          />

          <!-- 思考：与主信息流同款折叠块 -->
          <Reasoning v-else-if="seg.kind === 'reasoning'" class="w-full min-w-0 max-w-full" :is-streaming="false">
            <ReasoningTrigger class="w-fit max-w-full text-[12px]" />
            <ReasoningContent :content="seg.text" class="mt-2 min-w-0 text-[12px] reasoning-dim" />
          </Reasoning>

          <!-- 问询：子 Agent 反过来问人的内容，右对齐气泡 -->
          <div v-else-if="seg.kind === 'ask'" class="flex w-full justify-end">
            <div
              class="flex max-w-[min(760px,85%)] items-start gap-1.5 rounded-[var(--radius-lg)] border border-[var(--color-line)] bg-[var(--color-side-sel)] px-3.5 py-2 text-[length:var(--font-size-md)] text-[var(--color-txt-strong)]"
            >
              <MessageCircleQuestion class="mt-0.5 size-3.5 flex-none text-[var(--color-accent)]" aria-hidden="true" />
              <span class="min-w-0 whitespace-pre-wrap break-words">{{ seg.text }}</span>
            </div>
          </div>

          <!-- 结果 / 错误：带标签的终态卡 -->
          <div
            v-else-if="seg.kind === 'result' || seg.kind === 'error'"
            class="rounded-[var(--radius-sm)] px-3 py-2 text-[12px]"
            :class="
              seg.kind === 'error'
                ? 'bg-[var(--color-notice-danger-bg)] text-[var(--color-danger-fg)]'
                : 'border border-[color-mix(in_srgb,var(--color-ok,#3d9a6a)_25%,var(--color-line))] bg-[color-mix(in_srgb,var(--color-ok,#3d9a6a)_7%,transparent)] text-[var(--color-ok,#3d9a6a)]'
            "
            :role="seg.kind === 'error' ? 'alert' : 'status'"
          >
            <div class="mb-1 flex items-center gap-1.5 text-[11px] opacity-80">
              <component
                :is="seg.kind === 'error' ? CircleAlert : Check"
                class="size-3 flex-none"
                aria-hidden="true"
              />
              <span>{{ segmentKindLabel(seg.kind === 'error' ? 'error' : 'result') }}</span>
            </div>
            <p class="m-0 whitespace-pre-wrap break-words">{{ seg.text }}</p>
          </div>

          <!-- 运行日志：等宽弱化行 -->
          <p
            v-else
            class="m-0 truncate px-1 font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-dim)]"
            :title="seg.text"
          >
            {{ seg.text }}
          </p>
        </template>

        <p
          v-if="selected.busyResource === 'terminal'"
          class="m-0 flex items-center gap-1 text-[11px] text-[var(--color-mut)]"
        >
          <FeatureIcon name="terminal" class="size-3 flex-none" />
          {{ t("panels.busyTerminal") }}
        </p>
      </div>
    </div>
  </div>
</template>
