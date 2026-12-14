<script setup lang="ts">
import {
  IconInfoCircle as Info,
  IconLayoutSidebarRightExpand as PanelRight,
  IconPlus as Plus,
  IconGitBranch as GitBranch,
  IconFolder as Folder,
  IconTerminal2 as SquareTerminal,
} from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import OpenWithButton from "@/components/topbar/OpenWithButton.vue";
import { useRightPanelStore } from "@/stores/right-panel";
import { useWorkspaceStore } from "@/stores/workspace";
import { useGitStore } from "@/stores/git";
import TitlebarLeftControls from "@/components/topbar/TitlebarLeftControls.vue";
import WindowControls from "@/components/topbar/WindowControls.vue";
import ComputerUseStatus from "@/components/topbar/ComputerUseStatus.vue";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useChatStore } from "@/stores/chat";
import { NAV_RAIL_W, useLayoutStore } from "@/stores/layout";
import { useTerminalStore } from "@/stores/terminal";
import { useWorkbenchPageStore } from "@/stores/workbench-page";

const workspaceStore = useWorkspaceStore();
const rightPanel = useRightPanelStore();
const git = useGitStore();
const chatStore = useChatStore();
const layoutStore = useLayoutStore();
const terminalStore = useTerminalStore();
const pageStore = useWorkbenchPageStore();
const { t } = useI18n();
const { rightCollapsed, bottomCollapsed, leftCollapsed, panelWidth } = storeToRefs(layoutStore);
const { page } = storeToRefs(pageStore);

/** 整页模式下中段显示页面名，会话操作与右栏标签一并收起 */
const pageTitle = computed(() => {
  switch (page.value) {
    case "fleet":
      return t("shell.fleetTitle");
    case "scheduler":
      return t("scheduler.entry");
    case "skills":
      return t("sidebar.skills");
    case "mcp":
      return "MCP";
    case "features":
      return t("features.entry");
    case "inbox":
      return t("sidebar.activity");
    case "settings":
      return t("settings.nav.title");
    case "workIntegration":
      return t("workIntegration.railLabel");
    case "tasks":
      return t("sidebar.zoneTasks");
    default:
      return "";
  }
});

const chatMode = computed(() => page.value === "chat");

const currentWorkspace = computed(() => {
  const id = chatStore.sessionWorkspaceId ?? workspaceStore.activeId;
  return workspaceStore.groups.find(group => group.id === id && group.kind === "workspace" && !group.archived);
});
const leftZoneWidth = computed(() => chatMode.value && !leftCollapsed.value
  ? NAV_RAIL_W + panelWidth.value : undefined);
const environmentVisible = computed(() => !rightCollapsed.value && rightPanel.activeTab?.kind === "environment");

function showInfo() {
  if (environmentVisible.value) {
    document.getElementById("panel-content-environment")?.focus();
    return;
  }
  layoutStore.toggleInfo();
}

function toggleBottomPanel() {
  const opening = bottomCollapsed.value;
  layoutStore.toggleBottom();
  if (opening) {
    void terminalStore.ensureForWorkspace();
  }
}

function iconBtnClass(active = false) {
  return cn(
    "text-[var(--color-mut)] hover:text-[var(--color-txt-strong)]",
    active && "bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]",
  );
}
</script>

<template>
  <header class="flex h-[var(--titlebar-h)] flex-none items-center border-b border-[var(--color-line)] bg-[var(--color-bg)] text-[var(--color-mut)] select-none [-webkit-app-region:drag] [&_button]:[-webkit-app-region:no-drag]">
    <div data-zone="left" class="flex shrink-0 items-center gap-2 pr-2" :style="{ width: leftZoneWidth && `${leftZoneWidth}px` }">
      <span class="w-[var(--titlebar-lead)] shrink-0" aria-hidden="true" />
      <span class="flex items-center gap-1.5 text-[14px] font-semibold tracking-tight text-[var(--color-txt-strong)]">
        <svg class="size-5 text-[var(--color-accent)]" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
          <path d="M13 1.8 21 18H10.4L13 1.8Z" />
          <path d="M10.5 6 8.6 18H2.2ZM2 19.5h20l-3.4 2.6H5Z" opacity=".65" />
        </svg>
        Vela
      </span>
      <TitlebarLeftControls v-if="chatMode" />
    </div>
    <div class="flex min-w-0 flex-1 items-center justify-between gap-3 px-2" data-zone="center">
      <div class="flex min-w-0 flex-1 items-center gap-1 overflow-hidden" data-zone="center-left">
        <template v-if="chatMode">
          <Button v-if="currentWorkspace" variant="ghost" size="sm"
            class="min-w-0 max-w-[35%] gap-1.5 px-2 text-[12px] text-[var(--color-txt)]"
            :title="currentWorkspace.path ?? currentWorkspace.name"
            @click="pageStore.openWorkspace(currentWorkspace.id)">
            <Folder class="size-3.5 shrink-0" aria-hidden="true" />
            <span class="truncate">{{ currentWorkspace.name }}</span>
          </Button>
          <Button v-if="currentWorkspace && git.branch" variant="ghost" size="sm"
            class="min-w-0 max-w-[35%] gap-1 px-2 font-mono text-[12px]"
            :title="git.branch" @click="rightPanel.ensureTab('git')">
            <GitBranch class="size-3.5 shrink-0" aria-hidden="true" />
            <span class="truncate">{{ git.branch }}</span>
          </Button>
        </template>
        <span v-else class="min-w-0 truncate text-[13px] font-medium">{{ pageTitle }}</span>
        <ComputerUseStatus />
      </div>
      <div v-if="chatMode" class="flex flex-none items-center gap-1" data-zone="center-actions">
        <Button v-if="leftCollapsed" variant="ghost" size="icon-sm" :class="iconBtnClass()"
          :aria-label="t('shell.newChat')" :title="t('shell.newChat')" @click="chatStore.newTask()">
          <Plus />
        </Button>
        <OpenWithButton />
        <Button variant="ghost" size="icon-sm" :class="iconBtnClass(layoutStore.infoOpen)"
          :aria-label="t('shell.sessionInfo')" :title="t('shell.sessionInfo')" data-session-info-trigger
          :aria-expanded="environmentVisible || layoutStore.infoOpen" @click="showInfo">
          <Info />
        </Button>
        <Button variant="ghost" size="icon-sm" :class="iconBtnClass(!bottomCollapsed)"
          :aria-pressed="!bottomCollapsed" :aria-label="t('shell.terminal')" :title="t('shell.terminal')" @click="toggleBottomPanel">
          <SquareTerminal />
        </Button>
        <Button v-if="rightCollapsed" variant="ghost" size="icon-sm" :class="iconBtnClass()"
          :aria-label="t('shell.rightPanel')" :title="t('shell.rightPanel')" @click="layoutStore.toggleRight()">
          <PanelRight />
        </Button>
      </div>
    </div>
    <span class="h-full w-[var(--titlebar-trail)] shrink-0" aria-hidden="true" />
  </header>
  <WindowControls />
</template>
