<script setup lang="ts">
import { IconChevronRight as ChevronRight, IconSitemap as Sitemap } from "@tabler/icons-vue";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";

import { STATUS_KEYS, lineStateOf } from "@/components/chat/delegation-state";
import { useAgentsStore } from "@/stores/agents";
import { useRightPanelStore } from "@/stores/right-panel";

import type { LineState } from "@/components/chat/delegation-state";
import type { AgentNode } from "@/stores/agents";

/**
 * 派发汇总条（固定在输入框上方，不随消息流滚走）：当前会话所有子 Agent 压成一行计数，
 * 展开后按任务列出专家 / 任务首行 / 状态，详情跳右侧 Agents 面板。
 *
 * 数据只取 agents store 的会话分桶（切会话自动跟着换），不扫消息历史、不新增通道，
 * 状态词复用 delegation-state 的映射与 chat.delegate.status.*，不另造一套。
 */
const { t } = useI18n();
const agentsStore = useAgentsStore();
const rightPanel = useRightPanelStore();

/** 展开状态只由用户点击决定：nodes 更新不强行展开或收起 */
const expanded = ref(false);
const LIST_ID = "delegation-summary-list";

/** 任务摘要：只留第一行 */
function firstLine(text: string): string {
  return text.split("\n")[0]?.trim() ?? "";
}

/** 一条节点 = 一次派发：同名专家的两个任务分别计数，不合并 */
const rows = computed(() =>
  agentsStore.nodes.map((node) => {
    const statusKey = STATUS_KEYS[node.status] ?? "";
    return {
      node,
      lineState: lineStateOf(statusKey),
      statusLabel: statusKey ? t(`chat.delegate.status.${statusKey}`) : "",
      expertName: node.expert?.name?.trim() || node.name,
      taskText: firstLine(node.task),
    };
  }),
);

/**
 * 折叠行计数：排队 / 等待依赖按「执行中」算（与委派卡的 summary.working 口径一致）；
 * 已取消不单独成组，只在展开列表里显示状态词。
 */
const COUNTER_GROUPS = [
  { key: "running", states: ["running", "queued"], summary: "working", dot: "bg-[var(--color-accent)]" },
  { key: "waiting", states: ["awaiting"], summary: "awaiting", dot: "bg-[var(--color-accent-2)]" },
  { key: "done", states: ["completed"], summary: "done", dot: "bg-[var(--color-ok)]" },
  { key: "failed", states: ["failed"], summary: "failed", dot: "bg-[var(--color-err)]" },
] as const;

const counts = computed(() =>
  COUNTER_GROUPS.map((group) => {
    const n = rows.value.filter((row) =>
      (group.states as readonly LineState[]).includes(row.lineState),
    ).length;
    return {
      key: group.key,
      n,
      dot: group.dot,
      label: t(`chat.delegationSummary.counts.${group.key}`),
      // 读屏念完整句子（复用已有 summary 文案），视觉上仍是一行紧凑数字
      ariaLabel: t(`chat.delegate.summary.${group.summary}`, { n }),
    };
  }).filter((item) => item.n > 0),
);

const toggleLabel = computed(() =>
  expanded.value ? t("chat.delegationSummary.collapse") : t("chat.delegationSummary.expand"),
);

/** 详情：打开右栏 Agents 面板并定位到该子 Agent（与委派卡同一入口） */
function openAgents(node: AgentNode) {
  agentsStore.select(node.id);
  rightPanel.ensureTab?.("agents");
}

/** 状态点配色：只走主题 token，不写死色值 */
const TONE: Record<LineState, string> = {
  queued: "bg-[var(--color-dim)]",
  running: "bg-[var(--color-accent)]",
  awaiting: "bg-[var(--color-accent-2)]",
  completed: "bg-[var(--color-ok)]",
  failed: "bg-[var(--color-err)]",
  cancelled: "bg-[var(--color-dim)]",
};
</script>

<template>
  <!-- 没有派发时整块不渲染：不占行高、不留 margin -->
  <section
    v-if="rows.length"
    class="mb-2"
    data-delegation-summary=""
    :aria-label="t('chat.delegationSummary.title', { n: rows.length })"
  >
    <div
      class="overflow-hidden rounded-xl border border-[var(--color-line-soft)] bg-[var(--color-np-btn-bg)]"
    >
      <button
        type="button"
        class="flex w-full min-w-0 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-left text-[11px] transition-colors hover:bg-[var(--color-menu-hover)]"
        :aria-expanded="expanded"
        :aria-controls="LIST_ID"
        :title="toggleLabel"
        @click="expanded = !expanded"
      >
        <Sitemap class="size-3.5 flex-none text-[var(--color-dim)]" aria-hidden="true" />
        <span class="flex-none font-medium text-[var(--color-mut)]">
          {{ t("chat.delegationSummary.title", { n: rows.length }) }}
        </span>
        <span class="flex min-w-0 items-center gap-2 overflow-hidden text-[var(--color-dim)]">
          <span
            v-for="item in counts"
            :key="item.key"
            class="flex flex-none items-center gap-1 whitespace-nowrap tabular-nums"
          >
            <span class="sr-only">{{ item.ariaLabel }}</span>
            <span class="size-1.5 flex-none rounded-full" :class="item.dot" aria-hidden="true" />
            <span aria-hidden="true">{{ item.label }} {{ item.n }}</span>
          </span>
        </span>
        <ChevronRight
          class="ml-auto size-3.5 flex-none text-[var(--color-dim)] transition-transform"
          :class="expanded ? 'rotate-90' : ''"
          aria-hidden="true"
        />
        <span class="sr-only">{{ toggleLabel }}</span>
      </button>

      <!-- 展开列表：只在自己内部滚动，绝不把输入框顶出视口 -->
      <ul
        v-if="expanded"
        :id="LIST_ID"
        class="m-0 max-h-[240px] list-none overflow-y-auto overscroll-contain border-t border-[var(--color-line-soft)] p-0"
      >
        <li
          v-for="row in rows"
          :key="row.node.id"
          class="flex min-w-0 items-center gap-2 px-2.5 py-1.5"
        >
          <span
            class="size-1.5 flex-none rounded-full"
            :class="TONE[row.lineState]"
            aria-hidden="true"
          />
          <span
            class="max-w-[38%] flex-none truncate text-[12px] text-[var(--color-txt-strong)]"
            :title="row.expertName"
          >
            {{ row.expertName }}
          </span>
          <span
            class="min-w-0 flex-1 truncate text-[11px] text-[var(--color-mut)]"
            :title="row.taskText"
          >
            {{ row.taskText }}
          </span>
          <span class="flex-none text-[11px] text-[var(--color-dim)]">{{ row.statusLabel }}</span>
          <button
            type="button"
            class="flex-none rounded-md px-1 py-0.5 text-[11px] text-[var(--color-link)] hover:bg-[var(--color-menu-hover)] hover:underline"
            :aria-label="`${t('chat.delegate.detail')} · ${row.expertName}`"
            @click="openAgents(row.node)"
          >
            {{ t("chat.delegate.detail") }}
          </button>
        </li>
      </ul>
    </div>
  </section>
</template>
