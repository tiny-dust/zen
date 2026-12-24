<script setup lang="ts">
import {
  IconInfoCircle as Info,
  IconLayoutSidebarRightExpand as PanelRight,
  IconPlus as Plus,
  IconTerminal2 as SquareTerminal,
} from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, nextTick, ref } from "vue";
import { useI18n } from "vue-i18n";

import OpenWithButton from "@/components/topbar/OpenWithButton.vue";
import RightPanelTabs from "@/components/topbar/RightPanelTabs.vue";
import SessionSwitcher from "@/components/topbar/SessionSwitcher.vue";
import TitlebarLeftControls from "@/components/topbar/TitlebarLeftControls.vue";
import WindowControls from "@/components/topbar/WindowControls.vue";
import ComputerUseStatus from "@/components/topbar/ComputerUseStatus.vue";
import { Button } from "@/components/ui/button";
import { useChatStore } from "@/stores/chat";
import { NAV_RAIL_W, useLayoutStore } from "@/stores/layout";
import { useTerminalStore } from "@/stores/terminal";
import { useWorkbenchPageStore } from "@/stores/workbench-page";

defineProps<{
  isWide: boolean;
}>();

const chatStore = useChatStore();
const layoutStore = useLayoutStore();
const terminalStore = useTerminalStore();
const pageStore = useWorkbenchPageStore();
const { t } = useI18n();
const { rightCollapsed, bottomCollapsed, leftCollapsed, panelWidth, rightWidth } = storeToRefs(layoutStore);
const { page } = storeToRefs(pageStore);

/** 整页模式下中段显示页面名，会话操作与右栏标签一并收起 */
const pageTitle = computed(() => {
  switch (page.value) {
    case "fleet":
      return t("shell.fleetTitle");
    case "scheduler":
      return t("scheduler.entry");
    case "plugins":
      return t("plugins.title");
    case "skills":
      return t("sidebar.skills");
    case "mcp":
      return "MCP";
    case "features":
      return t("features.entry");
    case "inbox":
      return t("sidebar.activity");
    case "workIntegration":
      return t("workIntegration.title");
    case "settings":
      return t("settings.nav.title");
    case "tasks":
      return t("sidebar.zoneTasks");
    default:
      return "";
  }
});

const chatMode = computed(() => page.value === "chat");

/**
 * 三段宽度直接跟下方分栏同源：
 * 左段 = 56px 轨道 + 会话面板，右段 = 右栏宽度，中段吃掉剩余空间。
 * 这样会话名压在内容区左上、右栏标签压在右栏左上，和下面的分栏对齐。
 */
const leftZoneWidth = computed(() =>
  leftCollapsed.value ? NAV_RAIL_W : NAV_RAIL_W + panelWidth.value,
);
const rightZoneWidth = computed(() =>
  chatMode.value && !rightCollapsed.value ? rightWidth.value : 0,
);

/** 中段左侧内缩：展开态 8px；收起态要让过交通灯（lead − 轨道宽），且不为负 */
const centerPadLeft = computed(() =>
  leftCollapsed.value
    ? `max(8px, calc(var(--titlebar-lead) - ${NAV_RAIL_W}px + 8px))`
    : "8px",
);

const bar = ref<HTMLElement>();
async function toggleSessions() {
  layoutStore.toggleLeft();
  // 折叠时触发器从左段移到中段，恢复键盘位置。
  await nextTick();
  bar.value?.querySelector<HTMLElement>("[data-toggle-sessions]")?.focus({ preventScroll: true });
}

async function toggleTools() {
  layoutStore.toggleRight();
  await nextTick();
  bar.value?.querySelector<HTMLElement>("[data-expand-tools], [data-collapse-tools]")?.focus({ preventScroll: true });
}

function toggleBottomPanel() {
  const opening = bottomCollapsed.value;
  layoutStore.toggleBottom();
  if (opening) {
    void terminalStore.ensureForWorkspace();
  }
}
</script>

<template>
  <!-- 顶栏横跨整窗，按「左：系统信息 ｜ 中：会话与操作 ｜ 右：右栏标签」三段排布 -->
  <header
    ref="bar"
    class="workbench-titlebar flex h-[var(--titlebar-h)] flex-none items-center gap-0 px-0 select-none [-webkit-app-region:drag] [&_[data-slot=button]]:[-webkit-app-region:no-drag] [&_button]:[-webkit-app-region:no-drag] [&_[role=tab]]:[-webkit-app-region:no-drag]"
  >
    <!-- 左段：宽度 = 轨道 + 会话面板，与下方分栏同一边界 -->
    <div
      class="flex min-w-0 flex-none items-center gap-1 overflow-hidden"
      :style="{ width: `${leftZoneWidth}px` }"
      data-zone="left"
      :class="{ 'with-splitter': !leftCollapsed && page !== 'settings' }"
    >
      <!-- 交通灯预留只在展开态：收起时这一段只有 56px，控件改到中段开头 -->
      <template v-if="!leftCollapsed">
        <span class="w-[var(--titlebar-lead)] flex-none" aria-hidden="true" />
        <TitlebarLeftControls @toggle="toggleSessions" />
      </template>
      <span v-else class="w-[var(--titlebar-lead)] flex-none" aria-hidden="true" />
    </div>

    <!-- 中段：左贴内容区左边界（页面名 / 会话名），右贴内容区右边界（会话操作组）；整页模式右侧留空 -->
    <div
      class="flex min-w-0 flex-1 items-center justify-between gap-2 overflow-hidden pr-2"
      :style="{ paddingLeft: centerPadLeft }"
      data-zone="center"
    >
      <div class="flex min-w-0 flex-1 items-center gap-1 overflow-hidden" data-zone="center-left">
        <!-- 面板收起时接管左段控件，并让出交通灯宽度 -->
        <TitlebarLeftControls v-if="leftCollapsed" @toggle="toggleSessions" />
        <SessionSwitcher v-if="chatMode" />
        <span v-else class="min-w-0 truncate px-1 text-[13px] font-medium text-[var(--color-txt)]">
          {{ pageTitle }}
        </span>
        <ComputerUseStatus />
      </div>

      <div v-if="chatMode" class="flex flex-none items-center gap-1" data-zone="center-actions">
        <Button variant="toolbar" size="icon-sm" data-new-session :aria-label="t('shell.newChat')" :title="t('shell.newChat')" @click="chatStore.newTask()">
          <Plus />
        </Button>
        <Button
          variant="toolbar"
          size="icon-sm"
          :aria-label="t('shell.envInfo')"
          :title="t('shell.envInfo')"
          data-session-info-trigger
          :aria-expanded="isWide ? layoutStore.sessionOpen : layoutStore.infoOpen"
          @click="isWide ? layoutStore.toggleSession() : layoutStore.toggleInfo()"
        >
          <Info />
        </Button>
        <OpenWithButton />
        <Button
          variant="toolbar"
          size="icon-sm"
          data-toggle-terminal
          :aria-expanded="!bottomCollapsed"
          :aria-label="t('shell.terminal')"
          :title="t('shell.terminal')"
          @click="toggleBottomPanel"
        >
          <SquareTerminal />
        </Button>
        <Button
          v-if="rightCollapsed"
          data-expand-tools
          aria-expanded="false"
          variant="toolbar"
          size="icon-sm"
          :aria-label="t('shell.rightPanel')"
          :title="t('shell.rightPanel')"
          @click="toggleTools"
        >
          <PanelRight />
        </Button>
      </div>
    </div>

    <!-- 右段：宽度 = 右栏；标签在段内滚动，右端给原生窗口按钮留位 -->
    <div
      v-if="rightZoneWidth > 0"
      class="flex min-w-0 flex-none items-center gap-1 overflow-hidden"
      :style="{ width: `${rightZoneWidth}px` }"
      data-zone="right"
    >
      <RightPanelTabs class="min-w-0 flex-1" @collapse="toggleTools" />
    </div>
    <!-- 右栏收起/整页模式：只留原生窗口按钮的占位，避免功能区压到按钮下 -->
    <span v-else class="h-full w-[var(--titlebar-trail)] flex-none" aria-hidden="true" />
  </header>

  <WindowControls />
</template>

<style scoped>
.workbench-titlebar {
  background: var(--color-panel);
  border-bottom: 1px solid var(--color-line);
}
[data-zone=left], [data-zone=center], [data-zone=right] { height: 100%; }
[data-zone=left] {
  padding-right: 6px;
  background: var(--color-side);
  container: title-left / inline-size;
}
[data-zone=left].with-splitter {
  box-shadow: 4px 0 var(--color-side), 5px 0 var(--color-line);
  z-index: 1;
}
[data-zone=left] :deep(.agent-status) { margin-left: auto; }
[data-zone=center] { container: title-center / inline-size; background: var(--color-panel); }
[data-zone=center-actions] > [aria-expanded=true] {
  color: var(--color-txt-strong);
}
[data-zone=right] {
  container: title-tools / inline-size;
  background: var(--color-panel);
  /* 原生窗口键之外至少留下五个 24px 点击区，以及两侧各 4px 的安全距离。 */
  min-width: calc(var(--titlebar-trail) + 128px);
  padding: 0 calc(4px + var(--titlebar-trail)) 0 4px;
  box-shadow: -4px 0 var(--color-panel), -5px 0 var(--color-line);
}
.workbench-titlebar :deep(button:focus-visible) {
  outline: 2px solid var(--color-accent);
  outline-offset: -2px;
}
@container title-center (max-width: 400px) {
  [data-zone=center-actions], [data-zone=center-left] { gap: 0; }
}
</style>
