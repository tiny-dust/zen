<script setup lang="ts">
import { IconArrowDown as ArrowDown, IconDeviceDesktop, IconPlayerStop, IconTerminal2 } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { userScrollBehavior } from "@/lib/motion";

import { Loader } from "@/components/ai-elements/loader";
import AssistantReply from "@/components/chat/AssistantReply.vue";
import ApprovalCard from "@/components/chat/ApprovalCard.vue";
import DiscussionCard from "@/components/chat/DiscussionCard.vue";
import {
  collectDiscussionCards,
  mergeTimelineRows,
} from "@/components/chat/discussion-cards";
import ExportSessionDialog from "@/components/session/ExportSessionDialog.vue";
import { replyTimeline } from "@/components/chat/message-groups";
import type { TimelineItem } from "@/components/chat/message-groups";
import TaskForm from "@/components/tasks/TaskForm.vue";
import MessageBubble from "@/components/MessageBubble.vue";
import { Button } from "@/components/ui/button";
import { useChatStore } from "@/stores/chat";
import { useComputerUseStore } from "@/stores/computer-use";

import { getMessageRun } from "@vela/shared";
import type { DiscussionSummary } from "@vela/shared";
import type { TaskPrefill } from "@/lib/tasks";

const props = defineProps<{
  /** 空会话：时间线只按内容高度占位，让「欢迎区 + 输入框」在对话列里整体居中 */
  empty?: boolean;
}>();

const { t } = useI18n();
const chatStore = useChatStore();
const computerUse = useComputerUseStore();
const { messages, lastError } = storeToRefs(chatStore);
const { sessions: computerUseSessions } = storeToRefs(computerUse);
const ownComputerUse = computed(() => computerUseSessions.value.filter(item => item.sessionId === chatStore.sessionId));
const computerUseError = ref("");
let computerUseDisconnect: (() => void) | undefined;
watch(() => chatStore.sessionId, () => { computerUseError.value = ""; });
async function stopComputerUse(id: string) {
  computerUseError.value = "";
  await computerUse.stop(id);
  computerUseError.value = computerUse.error;
}
// content-visibility 仅跳过浏览器布局，不阻止 Vue 首次挂载所有历史气泡。
const INITIAL_HISTORY_SIZE = 20;
const HISTORY_PAGE_SIZE = 80;
const visibleMessageCount = ref(INITIAL_HISTORY_SIZE);
const hiddenMessageCount = computed(() => Math.max(0, messages.value.length - visibleMessageCount.value));
const timelineItems = computed(() => replyTimeline(messages.value.slice(hiddenMessageCount.value)));

/* ------------------------------------------------------------------ */
/* 群聊讨论摘要卡：历史列表与实时摘要共用一份按 id 去重的集合 */
/* ------------------------------------------------------------------ */

const discussionCards = ref<DiscussionSummary[]>([]);
let discussionsUnsub: (() => void) | null = null;

/** 卡片与消息按时间归并；卡片不带 data-mid/data-role，不参与刻度与定位 */
const timelineRows = computed(() => mergeTimelineRows(timelineItems.value, discussionCards.value));

/**
 * 历史列表作为基线合并，而不是整表替换：
 * 实时事件可能先于首屏列表返回（或列表快照更旧），整表替换会把更新的卡片回退、
 * 甚至删掉只存在于实时事件里的已完成讨论。这里同 id 取 updatedAt 新者。
 */
function replaceDiscussionCards(list: DiscussionSummary[], sessionId: string) {
  if (sessionId !== chatStore.sessionId) {
    return;
  }
  const merged = new Map<string, DiscussionSummary>();
  for (const item of collectDiscussionCards(list)) {
    merged.set(item.id, item);
  }
  for (const item of discussionCards.value) {
    const base = merged.get(item.id);
    if (!base || item.updatedAt > base.updatedAt) {
      merged.set(item.id, item);
    }
  }
  discussionCards.value = [...merged.values()];
}

/** 实时摘要按 id upsert：跨会话事件丢弃，旧于现有条目的更新丢弃 */
function upsertDiscussionCard(summary: DiscussionSummary) {
  if (summary.sessionId !== chatStore.sessionId) {
    return;
  }
  const existing = discussionCards.value.find((item) => item.id === summary.id);
  if (existing && summary.updatedAt < existing.updatedAt) {
    return;
  }
  discussionCards.value = existing
    ? discussionCards.value.map((item) => (item.id === summary.id ? summary : item))
    : [...discussionCards.value, summary];
}

async function loadDiscussionCards() {
  const bridge = window.vela?.discussions;
  const sessionId = chatStore.sessionId;
  if (!bridge || !sessionId) {
    discussionCards.value = [];
    return;
  }
  try {
    const list = await bridge.list(sessionId);
    replaceDiscussionCards(list, sessionId);
  } catch {
    // 卡片只是回看入口：读取失败不打断对话，会话信息面板仍可查看讨论
  }
}

const taskFormOpen = ref(false);
const taskPrefill = ref<TaskPrefill | null>(null);

/** 转任务：只打开预填表单（来源=当前会话），创建与启动都由用户决定 */
function openTaskFromDiscussion(prefill: TaskPrefill) {
  taskPrefill.value = prefill;
  taskFormOpen.value = true;
}

async function loadEarlierMessages() {
  const el = listEl.value;
  const previousHeight = el?.scrollHeight ?? 0;
  const previousTop = el?.scrollTop ?? 0;
  stickToBottom.value = false;
  visibleMessageCount.value += HISTORY_PAGE_SIZE;
  await nextTick();
  if (el) el.scrollTop = previousTop + el.scrollHeight - previousHeight;
  scheduleTicksUpdate();
}
const exportTurnId = ref("");
const exportOpen = ref(false);
const completedTurnIds = computed(() => {
  const ids = new Set<string>();
  let hasUser = false;
  for (const message of messages.value) {
    if (message.role === "user") hasUser = true;
    if (hasUser && message.role === "assistant" && getMessageRun(message)?.reason === "stop") {
      ids.add(message.id);
    }
  }
  return ids;
});

watch(() => chatStore.sessionId, () => {
  visibleMessageCount.value = INITIAL_HISTORY_SIZE;
  ticks.value = [];
  exportOpen.value = false;
  exportTurnId.value = "";
  stickToBottom.value = true;
  showJump.value = false;
  // 讨论卡按会话隔离：先清空，再按新会话重取（旧会话的迟到结果由 sessionId 校验丢弃）
  discussionCards.value = [];
  void loadDiscussionCards();
  scrollToBottom();
});

const listEl = ref<HTMLElement | null>(null);
const contentEl = ref<HTMLElement | null>(null);
const showJump = ref(false);
/** 贴底跟随：用户上滚阅读时暂停自动滚动，接近底部时恢复 */
const stickToBottom = ref(true);

/** 顶部错误条：仅展示尚未归属到 assistant run 的错误，避免与消息终态行重复 */
const showTopError = computed(() => {
  if (!lastError.value) {
    return false;
  }
  for (let index = messages.value.length - 1; index >= 0; index -= 1) {
    const message = messages.value[index];
    if (message?.role === "assistant") {
      const run = getMessageRun(message);
      return run?.reason !== "error";
    }
  }
  return true;
});

/**
 * 发送准备中，或运行中但本轮助手气泡尚未生成时，消息区展示思考占位。
 * 长历史会话的前置准备和首个流事件可能耗时，发送入口就应有反馈。
 * 只读当前会话的运行态与消息尾，切换会话随 store 复位，各会话反馈互不影响。
 */
const showThinkingHint = computed(() => {
  const last = timelineItems.value.at(-1);
  if (last?.type === "tools" || last?.afterTools) return false;
  return chatStore.isPreparing || (chatStore.isRunning && last?.message.role !== "assistant");
});

// 用户手动展开时保留当前阅读位置，避免长内容触发 ResizeObserver 后直接跳回底部。
async function reviewActivity() {
  stickToBottom.value = false;
  await nextTick();
  onScroll();
}

function isFarFromBottom() {
  const el = listEl.value;
  if (!el) {
    return false;
  }
  return el.scrollHeight - el.scrollTop - el.clientHeight > 80;
}

let viewportRaf = 0;
let bottomRaf = 0;

function onScroll() {
  const far = isFarFromBottom();
  stickToBottom.value = !far;
  showJump.value = far;
  if (!viewportRaf) {
    viewportRaf = window.requestAnimationFrame(() => {
      viewportRaf = 0;
      updateRulerViewport();
    });
  }
}

function scrollToBottom(smooth = false) {
  if (smooth) {
    if (bottomRaf) {
      window.cancelAnimationFrame(bottomRaf);
      bottomRaf = 0;
    }
    stickToBottom.value = true;
    void nextTick(() => {
      const el = listEl.value;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: userScrollBehavior() });
    });
    return;
  }
  // 多个 delta 在同一帧只滚动一次；实际 markdown 高度仍由 ResizeObserver 兜底。
  if (!bottomRaf) {
    bottomRaf = window.requestAnimationFrame(() => {
      bottomRaf = 0;
      const el = listEl.value;
      if (el && stickToBottom.value) el.scrollTo({ top: el.scrollHeight, behavior: "auto" });
    });
  }
}

/* ------------------------------------------------------------------ */
/* 左侧引导线：每条时间线项一个等长刻度，点击定位；悬浮/键盘聚焦显示自绘 tooltip */
/* ------------------------------------------------------------------ */

interface RulerTick {
  id: string;
  /** 消息摘要（悬浮提示） */
  label: string;
  /** 消息顶边相对内容顶部的偏移（px），点击即滚动到这里 */
  y: number;
}

/** 刻度只收用户消息：助手回复与工具调用不产生刻度 */
function tickLabel(item: TimelineItem): string {
  if (item.type !== "message" || item.message.role !== "user") {
    return "";
  }
  return item.message.content.trim();
}

const ticks = ref<RulerTick[]>([]);
const activeTickId = ref<string | null>(null);
let rulerRaf = 0;

/* ------------------------------------------------------------------ */
/* 刻度坡度：悬浮（或键盘聚焦）某刻度时，邻近刻度按距离衰减变长，形成整体坡度 */
/* ------------------------------------------------------------------ */

const hoverTickId = ref<string | null>(null);

const hoverTickIndex = computed(() => {
  if (!hoverTickId.value) {
    return -1;
  }
  return ticks.value.findIndex((tick) => tick.id === hoverTickId.value);
});

/** 基准 12px，悬浮峰值 34px（在 --chat-gutter 预留槽内生长），随距离每格衰减 4px，回落到基准为止 */
function tickStyle(index: number): Record<string, string> {
  const hovered = hoverTickIndex.value;
  if (hovered < 0) {
    return {};
  }
  const distance = Math.abs(index - hovered);
  const width = distance === 0 ? 34 : Math.max(12, 34 - distance * 4);
  return { "--tick-w": `${width}px` };
}

function setHoverTick(tick: RulerTick) {
  hoverTickId.value = tick.id;
}

function clearHoverTick() {
  hoverTickId.value = null;
}

/** rAF 合并：流式期间 ResizeObserver/滚动会高频触发，避免逐帧量 DOM */
function scheduleTicksUpdate() {
  if (rulerRaf) {
    return;
  }
  rulerRaf = window.requestAnimationFrame(() => {
    rulerRaf = 0;
    updateTicks();
    updateRulerViewport();
  });
}

function updateTicks() {
  const container = listEl.value;
  const content = contentEl.value;
  if (!container || !content) {
    return;
  }
  const base = content.getBoundingClientRect().top;
  const next: RulerTick[] = [];
  for (const el of content.querySelectorAll<HTMLElement>('.chat-item[data-mid][data-role="user"]')) {
    const id = el.dataset.mid ?? "";
    if (!id) {
      continue;
    }
    const y = el.getBoundingClientRect().top - base;
    const raw = (el.dataset.q ?? "").trim().replace(/\s+/g, " ");
    next.push({
      id,
      label: raw.length > 120 ? `${raw.slice(0, 120)}…` : raw || t("chat.emptyMessage"),
      y,
    });
  }
  ticks.value = next;
  updateRulerViewport();
}

/** 回复末尾增长只改变自身高度，不会移动前面消息的刻度；只有布局上方变化才重测全部行。 */
function updateTicksIfPositionsChanged() {
  const content = contentEl.value;
  const lastTick = ticks.value.at(-1);
  if (!content || !lastTick) {
    scheduleTicksUpdate();
    return;
  }
  let lastItem: HTMLElement | null = null;
  for (let index = content.children.length - 1; index >= 0; index -= 1) {
    const child = content.children[index];
    if (child instanceof HTMLElement && child.dataset.mid && child.dataset.role === "user") {
      lastItem = child;
      break;
    }
  }
  if (
    !lastItem || lastItem.dataset.mid !== lastTick.id ||
    Math.abs(lastItem.getBoundingClientRect().top - content.getBoundingClientRect().top - lastTick.y) > 1
  ) {
    scheduleTicksUpdate();
  } else {
    updateRulerViewport();
  }
}

/** 视口位置 → 高亮视口当前所在消息的刻度（视口上沿 1/3 处所在区间） */
function updateRulerViewport() {
  const container = listEl.value;
  if (!container || !ticks.value.length) {
    activeTickId.value = null;
    return;
  }
  const line = container.scrollTop + container.clientHeight / 3;
  let current: string | null = null;
  for (const tick of ticks.value) {
    if (tick.y <= line) {
      current = tick.id;
    } else {
      break;
    }
  }
  activeTickId.value = current;
}

function jumpToTick(tick: RulerTick) {
  const container = listEl.value;
  if (!container) {
    return;
  }
  container.scrollTo({ top: Math.max(0, tick.y - 12), behavior: userScrollBehavior() });
}

/* ------------------------------------------------------------------ */
/* 刻度 tooltip：悬浮约 120ms 延迟显示、离开立即隐藏；键盘 focus-visible 同款 */
/* ------------------------------------------------------------------ */

interface RulerTipState {
  label: string;
  /** tooltip 锚点（fixed 定位，展示瞬间按刻度命中区实测，滚动后隐藏重测） */
  x: number;
  y: number;
}

const rulerTip = ref<RulerTipState | null>(null);
let tipShowTimer = 0;

function showRulerTip(tick: RulerTick, el: HTMLElement) {
  const rect = el.getBoundingClientRect();
  rulerTip.value = {
    label: tick.label,
    x: rect.right + 8,
    y: rect.top + rect.height / 2,
  };
}

function hideRulerTip() {
  if (tipShowTimer) {
    window.clearTimeout(tipShowTimer);
    tipShowTimer = 0;
  }
  rulerTip.value = null;
}

function onTickEnter(tick: RulerTick, event: MouseEvent) {
  // 坡度跟随：悬浮即生效（无延迟），tooltip 仍延迟展示
  setHoverTick(tick);
  // 离开旧刻度立即隐藏，进入新刻度延迟 120ms，避免扫过时刻度轨闪烁
  hideRulerTip();
  const el = event.currentTarget as HTMLElement;
  tipShowTimer = window.setTimeout(() => {
    tipShowTimer = 0;
    showRulerTip(tick, el);
  }, 120);
}

function onTickFocus(tick: RulerTick, event: FocusEvent) {
  const el = event.currentTarget as HTMLElement;
  // 鼠标点击聚焦不弹 tooltip，仅键盘聚焦（:focus-visible）展示同款
  if (!el.matches(":focus-visible")) {
    return;
  }
  setHoverTick(tick);
  hideRulerTip();
  showRulerTip(tick, el);
}

// ref 源的 watch 是浅监听，push/流式 delta 这类嵌套变更不会触发；
// 精确监听会改变布局高度的三类变化：新消息、正文增长、推理文本增长
watch(
  () => [
    messages.value.length,
    messages.value.at(-1)?.content,
    messages.value.at(-1)?.reasoning,
  ],
  () => {
    if (stickToBottom.value) {
      scrollToBottom();
    }
    // 流式内容只增长最后一行；旧消息的刻度坐标无需每个 token 全量测量。
    const last = ticks.value.at(-1);
    const latest = timelineItems.value.at(-1);
    const latestIsUser = latest?.type === "message" && latest.message.role === "user";
    // 助手回复/工具调用的增长不移动上方用户刻度，只有新的用户消息才需要重测
    if (!latestIsUser) {
      return;
    }
    if (last && latest && last.id === latest.key) {
      const label = tickLabel(latest).trim().replace(/\s+/g, " ");
      last.label = label.length > 120 ? `${label.slice(0, 120)}…` : label || t("chat.emptyMessage");
    } else {
      scheduleTicksUpdate();
    }
  },
);

// 刻度跟随当前会话与消息数量变化（含切换历史会话）
watch(
  () => [chatStore.sessionId, messages.value.length],
  () => {
    hideRulerTip();
    void nextTick(scheduleTicksUpdate);
  },
);

// markdown 是异步增量渲染，实际高度在 nextTick 之后才长出来；
// 用 ResizeObserver 兜底：内容长高且贴底时继续跟随，避免最新内容滞留视口外
let resizeObserver: ResizeObserver | undefined;
onMounted(() => {
  computerUseDisconnect = computerUse.connect();
  resizeObserver = new ResizeObserver(() => {
    if (stickToBottom.value) {
      const el = listEl.value;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    }
    updateTicksIfPositionsChanged();
  });
  if (contentEl.value) {
    resizeObserver.observe(contentEl.value);
  }
  window.addEventListener("resize", scheduleTicksUpdate);
  void nextTick(scheduleTicksUpdate);
  discussionsUnsub = window.vela?.discussions?.onUpdated?.(upsertDiscussionCard) ?? null;
  void loadDiscussionCards();
});
onUnmounted(() => {
  computerUseDisconnect?.();
  resizeObserver?.disconnect();
  discussionsUnsub?.();
  discussionsUnsub = null;
  window.removeEventListener("resize", scheduleTicksUpdate);
  for (const frame of [rulerRaf, viewportRaf, bottomRaf]) {
    if (frame) window.cancelAnimationFrame(frame);
  }
  rulerRaf = 0;
  viewportRaf = 0;
  bottomRaf = 0;
  hideRulerTip();
});
</script>

<template>
  <section
    :class="
      empty
        ? 'relative min-h-0 min-w-0 flex-none bg-[var(--color-main-bg)]'
        : 'relative h-full min-h-0 min-w-0 flex-1 bg-[var(--color-main-bg)]'
    "
    :aria-label="t('chat.conversation')"
  >
    <!-- 左侧引导线轨：刻度簇整体垂直居中贴左缘，点击定位；悬浮/键盘聚焦弹自绘 tooltip。
         悬浮某刻度时邻近刻度按距离衰减变长（--tick-w），形成坡度 -->
    <nav
      v-if="ticks.length"
      class="chat-ruler"
      :aria-label="t('chat.ruler')"
      @scroll.passive="hideRulerTip"
      @mouseleave="clearHoverTick"
    >
      <button
        v-for="(tick, index) in ticks"
        :key="tick.id"
        type="button"
        class="chat-ruler-tick"
        :class="{ 'chat-ruler-tick-active': tick.id === activeTickId }"
        :aria-current="tick.id === activeTickId ? 'location' : undefined"
        :style="tickStyle(index)"
        :aria-label="t('chat.locateMessage', { label: tick.label })"
        @click="jumpToTick(tick)"
        @mouseenter="onTickEnter(tick, $event)"
        @mouseleave="hideRulerTip"
        @focus="onTickFocus(tick, $event)"
        @blur="clearHoverTick"
      />
    </nav>

    <!-- 刻度 tooltip：Teleport 到 body + fixed 定位，展示瞬间按刻度实测坐标，不受刻度轨滚动影响 -->
    <Teleport to="body">
      <div
        v-if="rulerTip"
        class="chat-ruler-tip"
        :style="{ left: `${rulerTip.x}px`, top: `${rulerTip.y}px` }"
        role="tooltip"
      >
        <span class="chat-ruler-tip-text">{{ rulerTip.label }}</span>
      </div>
    </Teleport>

    <div
      ref="listEl"
      class="chat-viewport flex h-full flex-col overflow-auto px-[var(--chat-gutter)] [overflow-anchor:none]"
      @scroll.passive="onScroll"
    >
      <!-- 桌面控制与工具审批共用一个固定层，避免同时出现时互相遮挡。 -->
      <div v-if="ownComputerUse.length || chatStore.pendingApproval" class="chat-pending sticky top-0 z-20 -mx-[var(--chat-gutter)] mb-3 bg-[var(--color-main-bg)] px-[var(--chat-gutter)] py-2">
        <div v-if="ownComputerUse.length" class="border-b border-[var(--color-line)] pb-2" data-testid="chat-computer-use-banner">
          <div class="mx-auto flex w-full max-w-[var(--chat-content-w)] flex-col gap-1.5">
            <div v-for="lease in ownComputerUse" :key="lease.id" class="flex items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--color-line-strong)] bg-[var(--color-chip-bg)] px-2.5 py-2" :data-computer-use-id="lease.id" role="status">
              <span class="computer-use-live-dot" aria-hidden="true" />
              <IconDeviceDesktop class="size-4 shrink-0 text-[var(--color-accent)]" aria-hidden="true" />
              <div class="min-w-0 flex-1">
                <p class="m-0 truncate text-[12px] font-semibold text-[var(--color-txt)]">{{ t('computerUse.active', { app: lease.app?.name || t('computerUse.desktop') }) }}</p>
                <p class="m-0 truncate text-[11px] text-[var(--color-mut)]">{{ t(`computerUse.phase.${lease.phase}`) }}<span v-if="lease.action"> · {{ lease.action }}</span></p>
              </div>
              <Button variant="ghost" size="sm" class="h-7 shrink-0 gap-1 text-[11px] text-[var(--color-err)]" :disabled="computerUse.isStopping(lease.id) || lease.phase === 'stopping'" :data-control-stop="lease.id" @click="stopComputerUse(lease.id)"><IconPlayerStop class="size-3.5" aria-hidden="true" />{{ computerUse.isStopping(lease.id) || lease.phase === 'stopping' ? t('computerUse.stopping') : t('computerUse.stop', { app: lease.app?.name || t('computerUse.desktop') }) }}</Button>
            </div>
            <p v-if="computerUseError" class="m-0 text-[11px] text-[var(--color-err)]" role="alert">{{ computerUseError }}</p>
          </div>
        </div>
        <div v-if="chatStore.pendingApproval" class="mx-auto flex w-full max-w-[var(--chat-content-w)] flex-col gap-2 pt-2">
          <ApprovalCard />
        </div>
      </div>

      <div
        ref="contentEl"
        class="chat-thread mx-auto flex w-full max-w-[var(--chat-content-w)] flex-1 flex-col"
      >
        <div v-if="timelineRows.length === 0 && !showThinkingHint && !showTopError && !chatStore.pendingApproval && !chatStore.pendingAsk" class="chat-welcome m-auto text-center text-[var(--color-mut)]">
          <div class="chat-wordmark">
            <IconTerminal2 class="size-5" aria-hidden="true" />
            {{ t("chat.bubble.assistantName") }}
          </div>
          <h1>{{ t("chat.startConversation") }}</h1>
          <p>{{ t("chat.startConversationHint") }}</p>
        </div>
        <template v-else>
          <Button
            v-if="hiddenMessageCount > 0"
            data-testid="load-earlier-messages"
            variant="ghost"
            size="sm"
            class="mx-auto text-[var(--color-mut)]"
            @click="loadEarlierMessages"
          >
            {{ t("chat.loadEarlierMessages", { n: hiddenMessageCount }) }}
          </Button>
          <p
            v-if="showTopError"
            class="mx-auto w-full rounded-[var(--radius-md)] bg-[var(--color-danger-bg)] px-3 py-2 text-[12px] text-[var(--color-danger-fg)] [overflow-wrap:anywhere]"
            role="alert"
          >
            {{ lastError }}
          </p>
          <!-- 消息与讨论摘要卡按时间归并；卡片不带 data-mid/data-role，不参与刻度与定位 -->
          <template v-for="(row, rowIndex) in timelineRows" :key="row.key">
            <DiscussionCard
              v-if="row.type === 'discussion'"
              :summary="row.summary"
              :pending-asks="chatStore.pendingAsks?.length ?? 0"
              :live="row.summary.status === 'running' || row.summary.status === 'summarizing'"
              @to-task="openTaskFromDiscussion"
            />
            <div
              v-else-if="row.type === 'item'"
              class="chat-item"
              :class="{
                'chat-turn-start':
                  rowIndex > 0 && row.item.type === 'message' && row.item.message.role === 'user',
              }"
              :data-mid="row.item.key"
              :data-role="row.item.type === 'tools' ? 'tools' : row.item.message.role"
              :data-q="tickLabel(row.item)"
            >
              <MessageBubble
                v-if="row.item.type === 'message'"
                :message="row.item.message"
                :before-tools="row.item.beforeTools"
                :after-tools="row.item.afterTools"
                :streaming="chatStore.isRunning && row.item.key === timelineItems.at(-1)?.key"
                @review="reviewActivity"
                :exportable="row.item.type === 'message' && completedTurnIds.has(row.item.message.id)"
                @export-turn="exportTurnId = row.item.message.id; exportOpen = true"
              />
              <AssistantReply
                v-else
                :before-tools="row.item.tools"
                :streaming="chatStore.isRunning && row.item.key === timelineItems.at(-1)?.key"
                @review="reviewActivity"
              />
            </div>
          </template>
          <!-- 首个流事件前的思考占位：助手气泡一到就让位（气泡内 loader 接管） -->
          <div
            v-if="showThinkingHint"
            class="flex items-center gap-1.5 text-[var(--color-mut)]"
            role="status"
          >
            <Loader :size="14" />
            <span class="max-w-[min(100%,60ch)] truncate text-[12px]">{{ t("chat.bubble.thinking") }}</span>
          </div>
        </template>
      </div>
    </div>

    <ExportSessionDialog
      v-model:open="exportOpen"
      :session-id="chatStore.sessionId"
      :session-title="chatStore.sessionName"
      :assistant-message-id="exportTurnId"
    />

    <!-- 讨论结论转任务：只预填表单（来源=当前会话），触发方式仍是 manual -->
    <TaskForm v-model:open="taskFormOpen" :prefill="taskPrefill" />

    <!-- 阅读历史消息时可回到最新回复 -->
    <Button
      v-show="showJump"
      variant="ghost"
      size="icon"
      class="chat-jump absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border-[var(--color-line-strong)] bg-[var(--color-composer-surface)] text-[var(--color-txt)] shadow-[var(--shadow-tip)] transition-colors duration-[var(--motion-fast)] hover:text-[var(--color-txt-strong)]"
      :aria-label="t('chat.scrollToBottom')"
      @click="scrollToBottom(true)"
    >
      <ArrowDown class="size-4" />
    </Button>
  </section>
</template>

<style scoped>
.chat-viewport { padding-block: 24px 12px; overscroll-behavior: contain; }
.chat-thread { gap: 8px; min-width: 0; container-type: inline-size; }
.chat-pending { flex: none; max-height: 80%; overflow: auto; overscroll-behavior: contain; }
.chat-welcome { font-size: var(--font-size-sm); line-height: 1.6; text-wrap: balance; }
.chat-wordmark {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 12px;
  font-size: var(--font-size-lg);
  font-weight: 600;
  color: var(--color-txt-strong);
}
.chat-wordmark svg { color: var(--color-accent); }
.chat-welcome h1 { margin: 0; font-size: var(--font-size-2xl); font-weight: 600; color: var(--color-txt-strong); line-height: 1.4; }
.chat-welcome p { margin: 8px 0; }
.chat-jump { z-index: 6; }
.chat-jump:hover { border-color: var(--color-accent); }
@container conversation (max-height: 480px) {
  .chat-viewport { padding-block: 12px 8px; }
  .chat-wordmark { display: none; }
}
@container conversation (max-height: 365px) {
  .chat-welcome p { display: none; }
  .chat-welcome h1 { font-size: var(--font-size-lg); }
}
.chat-turn-start { margin-top: 20px; }
@container (max-width: 480px) {
  .chat-turn-start { margin-top: 12px; }
}

/* 时间线项：视口外跳过渲染与布局，长会话滚动/流式开销显著下降；
   contain-intrinsic-size 的 auto 关键字记住已渲染过的真实高度，滚动条保持稳定 */
.chat-item {
  content-visibility: auto;
  contain-intrinsic-size: auto 96px;
  min-width: 0;
}
.computer-use-live-dot { width:6px; height:6px; flex:none; border-radius:50%; background:var(--color-accent); box-shadow:0 0 0 3px var(--color-chip-bg); animation:computer-use-pulse 1.8s ease-in-out infinite; }
@keyframes computer-use-pulse { 50% { opacity:.35; transform:scale(.75); } }
@media (prefers-reduced-motion:reduce) { .computer-use-live-dot { animation:none; } }

/* 引导线轨：刻度簇贴对话区左缘、整体垂直居中（safe center：放不下时退化为顶部对齐可滚动） */
.chat-ruler {
  position: absolute;
  left: 2px;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  flex-direction: column;
  justify-content: safe center;
  gap: 2px;
  max-height: calc(100% - 32px);
  overflow-y: auto;
  padding: 2px 0;
  scrollbar-width: none;
  z-index: 5;
}

.chat-ruler::-webkit-scrollbar {
  display: none;
}

/* 刻度横线与可点击区域分离，避免将视觉宽度当成点击面积。 */
.chat-ruler-tick {
  position: relative;
  flex: none;
  width: calc(var(--chat-gutter) - 4px);
  height: 16px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
}

.chat-ruler-tick::before {
  content: "";
  position: absolute;
  left: 4px;
  top: 50%;
  transform: translateY(-50%);
  /* 宽度由 JS 按悬浮距离注入（--tick-w），基准 12px；width 过渡让坡度展开有动画 */
  width: min(var(--tick-w, 12px), calc(100% - 4px));
  height: 2px;
  border-radius: 2px;
  background: var(--color-line-strong);
  transition:
    width var(--motion-fast) var(--ease-enter),
    background-color var(--motion-fast) var(--ease-enter);
}

/* 悬浮反馈：提亮（长度由 --tick-w 坡度统一驱动，悬浮刻度峰值 34px，始终在 --chat-gutter 槽内） */
.chat-ruler-tick:hover::before {
  background: var(--color-txt-strong);
}

/* 当前视口所在消息：accent 高亮 */
.chat-ruler-tick-active::before {
  background: var(--color-accent);
  height: 3px;
}

.chat-ruler-tick-active:hover::before {
  background: var(--color-accent);
}

@media (prefers-reduced-motion: reduce) {
  .chat-ruler-tick::before { transition: none; }
}

/* 刻度 tooltip：小标签（类型）+ 摘要正文（最多 2 行省略），纯展示不抢交互 */
.chat-ruler-tip {
  position: fixed;
  z-index: var(--z-popup);
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-width: 240px;
  padding: 5px 8px;
  border: 1px solid var(--color-line-soft);
  border-radius: var(--radius-sm);
  background: var(--color-popover);
  box-shadow: var(--shadow-menu);
  transform: translateY(-50%);
  pointer-events: none;
}

.chat-ruler-tip-kind {
  font-size: 11px;
  line-height: 1.4;
  color: var(--color-dim);
}

.chat-ruler-tip-text {
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-txt);
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
</style>
