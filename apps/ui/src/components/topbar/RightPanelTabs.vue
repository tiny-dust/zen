<script setup lang="ts">
import {
  IconLayoutSidebarRightCollapse as PanelCollapse,
  IconMessagePlus as MessagePlus,
  IconPlus as Plus,
  IconX as X,
} from "@tabler/icons-vue";
import { useResizeObserver } from "@vueuse/core";
import { storeToRefs } from "pinia";
import { computed, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import PanelToolIcon from "@/components/right/PanelToolIcon.vue";
import { useBrowserStore } from "@/stores/browser";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/components/ui/toast";
import { useChatStore } from "@/stores/chat";
import { useGitStore } from "@/stores/git";
import {
  useRightPanelStore,
  type RightPanelTab,
} from "@/stores/right-panel";
import { useSideChatStore } from "@/stores/side-chat";
import { cn } from "@/lib/utils";

import type { SideChatRecord } from "@vela/shared";

/**
 * 右侧面板的标签条（对齐 nomi）：放在顶栏右段，与面板本体分离。
 * 面板本体只渲染内容，头行不再重复一份标签。
 */
const { t } = useI18n();
const emit = defineEmits<{ collapse: [] }>();
const rightPanel = useRightPanelStore();
const gitStore = useGitStore();
const chatStore = useChatStore();
const sideChatStore = useSideChatStore();
const { tabs, activeId } = storeToRefs(rightPanel);

/** 当前主会话的侧边对话（最近更新在前），历史菜单直接列它 */
const sideChats = computed(() => sideChatStore.list.filter(record =>
  record.workspaceId === (chatStore.sessionWorkspaceId || "common"),
));
const hasSession = computed(() => !!chatStore.sessionId);

/**
 * 右栏展开及主会话切换时，拉取对应的侧边对话。
 */
watch(
  [() => chatStore.sessionId, () => chatStore.sessionWorkspaceId],
  ([id]) => {
    void sideChatStore.load(id ?? "");
  },
  { immediate: true },
);

const creating = ref(false);
/** 新建侧边对话：主进程建记录（独立落库），再打开它的标签 */
async function newSideChat() {
  if (!chatStore.sessionId || creating.value) {
    return;
  }
  const { sessionId, sessionWorkspaceId } = chatStore;
  creating.value = true;
  try {
    const record = await sideChatStore.create(sessionId);
    if (sessionId !== chatStore.sessionId || sessionWorkspaceId !== chatStore.sessionWorkspaceId) return;
    if (record) rightPanel.ensureSideChat(record);
    else toast.err(t("sideChat.createFailed", { message: sideChatStore.error || t("shell.shellUnavailable") }));
  } finally {
    creating.value = false;
  }
}

/** 历史里重开：同一条记录只保留一个标签，记录本身一直在 */
function openSideChat(record: SideChatRecord) {
  if (sideChats.value.some(item => item.id === record.id)) rightPanel.ensureSideChat(record);
}

function formatAgo(ms: number): string {
  const minutes = Math.floor((Date.now() - ms) / 60_000);
  if (minutes < 1) {
    return t("sideChat.justNow");
  }
  if (minutes < 60) {
    return t("sideChat.minutesAgo", { n: minutes });
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return t("sideChat.hoursAgo", { n: hours });
  }
  return t("sideChat.daysAgo", { n: Math.floor(hours / 24) });
}

const tabListEl = ref<HTMLElement | null>(null);

function tabCls(id: string) {
  return cn(
    "h-7 min-w-0 shrink max-w-[120px] justify-start gap-1 rounded-[var(--radius-sm)] px-2 text-left text-[12px] font-normal hover:bg-transparent! dark:hover:bg-transparent!",
    id === activeId.value
      ? "text-[var(--color-txt-strong)]"
      : "text-[var(--color-mut)] hover:text-[var(--color-txt)]",
  );
}

// 新建、恢复或缩窄工具区时只调整标签栏，不抢走触发器的焦点。
function revealActiveTab() {
  const list = tabListEl.value;
  const item = list?.querySelector('[aria-selected="true"]')?.parentElement;
  if (!list || !item) return;
  const { left, right } = list.getBoundingClientRect();
  const tab = item.getBoundingClientRect();
  if (tab.left < left) list.scrollLeft += tab.left - left;
  else if (tab.right > right) list.scrollLeft += tab.right - right;
}
useResizeObserver(tabListEl, revealActiveTab);
watch([activeId, () => tabs.value.length, () => rightPanel.activeTab?.title], revealActiveTab, { flush: "post" });

function focusActiveTab() {
  tabListEl.value?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
}

/** 普通滚轮在溢出的横向标签带上也能找回前面的标签。 */
function scrollTabs(event: WheelEvent) {
  const list = tabListEl.value;
  if (!list || event.ctrlKey || event.shiftKey || event.deltaX || !event.deltaY || list.scrollWidth <= list.clientWidth) return;
  const step = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? list.clientWidth : 1;
  list.scrollLeft += event.deltaY * step;
  event.preventDefault();
}

function onTabKeydown(event: KeyboardEvent, id: string) {
  const index = tabs.value.findIndex((tab) => tab.id === id);
  if (index < 0) return;
  let nextIndex: number;
  switch (event.key) {
    case "ArrowRight": nextIndex = (index + 1) % tabs.value.length; break;
    case "ArrowLeft": nextIndex = (index - 1 + tabs.value.length) % tabs.value.length; break;
    case "Delete":
      if (canClose(tabs.value[index])) {
        event.preventDefault();
        closeTab(id);
      }
      return;
    case "Home": nextIndex = 0; break;
    case "End": nextIndex = tabs.value.length - 1; break;
    default: return;
  }
  event.preventDefault();
  void selectTab(tabs.value[nextIndex], true);
}

function canClose(tab: RightPanelTab) {
  return tabs.value.length > 1 || !!tab.browserId;
}

async function selectTab(tab: RightPanelTab, focus = false) {
  const origin = activeId.value;
  if (tab.browserId) {
    const browser = useBrowserStore();
    if (browser.activeTabId !== tab.browserId && !await browser.selectTab(tab.browserId)) return;
    if (origin !== activeId.value && activeId.value !== tab.id) return;
  }
  rightPanel.activate(tab.id);
  if (focus) void nextTick(focusActiveTab);
}

async function closeTab(id: string) {
  const tab = tabs.value.find(t => t.id === id);
  if (!tab || !canClose(tab)) return;
  if (tab.browserId) {
    if (!await useBrowserStore().closeTab(tab.browserId)) return;
  } else rightPanel.closeTab(id);
  void nextTick(focusActiveTab);
}
</script>

<template>
  <div class="tool-strip flex min-w-0 items-center gap-1">
    <div ref="tabListEl" class="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [-webkit-app-region:no-drag]" role="tablist" :aria-label="t('panels.panelAria')" @wheel="scrollTabs">
      <div
        v-for="tab in tabs"
        :key="tab.id"
        @auxclick.middle.prevent="closeTab(tab.id)"
        class="tool-tab flex min-w-0 max-w-full flex-none items-center rounded-[var(--radius-sm)] transition-colors duration-[var(--motion-fast)]"
        :class="tab.id === activeId ? 'bg-[var(--color-menu-active)]' : 'hover:bg-[var(--color-menu-hover)]'"
      >
        <Button
          variant="ghost"
          :class="tabCls(tab.id)"
          role="tab"
          :id="`panel-tab-${tab.id}`"
          :title="tab.title"
          :aria-label="tab.title"
          :aria-controls="`panel-content-${tab.id}`"
          :aria-selected="tab.id === activeId"
          :tabindex="tab.id === activeId ? 0 : -1"
          @click="selectTab(tab)"
          @keydown="onTabKeydown($event, tab.id)"
        >
          <PanelToolIcon :kind="tab.kind" class="size-3.5 flex-none"
            :class="tab.kind === 'git' && gitStore.loading ? 'animate-spin' : ''" />
          <span class="tool-caption min-w-0 truncate">{{ tab.title }}</span>
        </Button>
        <Button
          v-if="canClose(tab)"
          variant="ghost"
          size="icon-xs"
          class="tab-close mr-0.5 size-6 flex-none rounded text-[var(--color-dim)] hover:text-[var(--color-txt)]"
          :aria-label="`${t('panels.closeTab')}: ${tab.title}`"
          :title="`${t('panels.closeTab')} · ${tab.title}`"
          @click="closeTab(tab.id)"
        >
          <X class="size-3" />
        </Button>
      </div>
    </div>

    <Button variant="toolbar" size="icon-sm" data-add-tool
      :aria-label="t('panels.openPanel')" :title="t('panels.openPanel')" @click="rightPanel.openHome()">
      <Plus />
    </Button>

    <div class="ml-auto flex flex-none items-center gap-0.5">
      <!-- 侧边对话：新建 + 当前会话的历史记录（没有主会话时不显示入口） -->
      <DropdownMenu v-if="hasSession" :modal="false">
        <DropdownMenuTrigger as-child>
          <Button
            variant="toolbar"
            size="icon-sm"
            :aria-label="t('sideChat.newChat')"
            :title="t('sideChat.newChat')"
            :aria-busy="creating"
            data-testid="side-chat-menu"
          >
            <MessagePlus />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" class="w-[min(288px,80vw)]">
          <DropdownMenuItem class="gap-2" data-testid="side-chat-create" :disabled="creating" @select="newSideChat">
            <MessagePlus class="size-4 text-[var(--color-mut)]" aria-hidden="true" />
            <span class="flex-1">{{ t("sideChat.newChat") }}</span>
          </DropdownMenuItem>
          <template v-if="sideChats.length">
            <DropdownMenuSeparator />
            <DropdownMenuLabel class="text-[11px] text-[var(--color-dim)]">
              {{ t("sideChat.history") }}
            </DropdownMenuLabel>
            <DropdownMenuItem
              v-for="record in sideChats"
              :key="record.id"
              class="flex flex-col items-start gap-0.5"
              :data-testid="`side-chat-history-${record.id}`"
              @select="openSideChat(record)"
            >
              <span class="w-full truncate text-[12px]">{{ record.title }}</span>
              <span class="text-[11px] text-[var(--color-dim)]">{{ formatAgo(record.updatedAt) }}</span>
            </DropdownMenuItem>
          </template>
        </DropdownMenuContent>
      </DropdownMenu>


      <Button
        variant="toolbar"
        size="icon-sm"
        class="text-[var(--color-mut)]"
        data-collapse-tools
        aria-expanded="true"
        :aria-label="t('panels.collapsePanel')"
        :title="t('panels.collapsePanel')"
        @click="emit('collapse')"
      >
        <PanelCollapse />
      </Button>
    </div>
  </div>
</template>

<style scoped>
/* 减少未选中页签的图标噪声。触屏始终可见，键盘移入时同步显示。 */
@media (hover: hover) {
  .tool-tab:not(:hover, :focus-within) [aria-selected=false] + .tab-close { opacity: 0; }
}
.tool-tab [aria-selected=true] { font-weight: 500; }
/* 选中/悬停底色只由外层 .tool-tab 提供，避免玻璃/新拟态主题下内外双层背景 */
.tool-tab [role="tab"],
.tool-tab [role="tab"]:hover,
.tool-tab [role="tab"][aria-selected="true"] {
  background: transparent !important;
  box-shadow: none !important;
}
.tool-tab .tab-close:hover { color: var(--color-txt-strong); }
/* Windows 原生窗口键占用右侧空间时，只压缩标签内的文字，不挤占会话区。 */
@container title-tools (max-width: 174px) {
  .tool-strip { gap: 1px; }
  .tool-strip :deep(button) { padding-inline: 0; width: 24px; }
  .tool-strip :deep([role=tab]) { justify-content: center; }
  .tool-caption { display: none; }
  .tab-close { margin: 0; }
}
@container title-tools (max-width: 124px) {
  .tool-strip, .tool-strip > div { gap: 0; }
  [aria-selected=false] + .tab-close { display: none; }
}
</style>
