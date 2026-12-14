<script setup lang="ts">
import { storeToRefs } from "pinia";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import type { PetActivity } from "@vela/shared";

import ChatBackground from "@/components/chat/ChatBackground.vue";
import ChatComposer from "@/components/chat/ChatComposer.vue";
import ChatTimeline from "@/components/chat/ChatTimeline.vue";
import WorkbenchPages from "@/components/layout/WorkbenchPages.vue";
import TerminalPanel from "@/components/bottom/TerminalPanel.vue";
import ChannelActivity from "@/components/channel/ChannelActivity.vue";
import InfoPopup from "@/components/layout/InfoPopup.vue";
import RightPanel from "@/components/right/RightPanel.vue";
import RightPanelTabs from "@/components/topbar/RightPanelTabs.vue";
import SessionSwitcher from "@/components/topbar/SessionSwitcher.vue";
import { IconLayoutSidebarRight as Dock } from "@tabler/icons-vue";
import { Button } from "@/components/ui/button";
import AppRail from "@/components/sidebar/AppRail.vue";
import AppSidebar from "@/components/sidebar/AppSidebar.vue";
import AppTitlebar from "@/components/topbar/AppTitlebar.vue";
import ResizeHandle from "@/components/layout/ResizeHandle.vue";
import { Toaster } from "@/components/ui/toast";
import { useBrowserOverlayAutoGuard } from "@/composables/useBrowserOverlayAutoGuard";
import { useGlobalShortcuts } from "@/composables/useGlobalShortcuts";
import { openSessionById } from "@/lib/open-session";
import { buildPetActivity } from "@/lib/pet-activity";
import { useAgentStore } from "@/stores/agent";
import { useChatStore } from "@/stores/chat";
import { useGitStore } from "@/stores/git";
import { NAV_RAIL_W, useLayoutStore } from "@/stores/layout";
import { useModelsStore } from "@/stores/models";
import { useRightPanelStore } from "@/stores/right-panel";
import { useSchedulerStore } from "@/stores/scheduler";
import { useSessionStatusStore } from "@/stores/session-status";
import { useSessionWorktreeStore } from "@/stores/session-worktree";
import { useSettingsStore } from "@/stores/settings";
import { useTerminalStore } from "@/stores/terminal";
import { useUserStore } from "@/stores/user";
import { useWorkbenchPageStore } from "@/stores/workbench-page";
import { useWorkspaceStore } from "@/stores/workspace";

const { t } = useI18n();
const rightPanelStore = useRightPanelStore();
const chatStore = useChatStore();
const gitStore = useGitStore();
const schedulerStore = useSchedulerStore();
const sessionStatusStore = useSessionStatusStore();
const workspaceStore = useWorkspaceStore();
const worktreeStore = useSessionWorktreeStore();
const terminalStore = useTerminalStore();
const pageStore = useWorkbenchPageStore();

watch(
  () => chatStore.sessionId,
  async (id) => {
    if (!id) return;
    try {
      await worktreeStore.load(id);
      if (chatStore.sessionId === id) {
        terminalStore.bindWorkspaceScope(chatStore.sessionWorkspaceId);
        await gitStore.refreshStatus();
      }
    } catch (error) {
      console.error("[worktree] Failed to load session worktree:", error);
    }
  },
  { immediate: true },
);
// The actual directory can change without changing the chat (aggregate workcopy creation/removal).
watch(
  () => [chatStore.sessionId, chatStore.sessionWorkspaceId, worktreeStore.cwd(chatStore.sessionId, workspaceStore.pathOf(chatStore.sessionWorkspaceId)), worktreeStore.rootStateBySession[chatStore.sessionId]],
  () => terminalStore.bindWorkspaceScope(chatStore.sessionWorkspaceId),
  { immediate: true, flush: "sync" },
);
const layoutStore = useLayoutStore();
const userStore = useUserStore();
const settingsStore = useSettingsStore();
const modelsStore = useModelsStore();
const {
  leftCollapsed, panelWidth, leftBounds,
  rightWidth, rightCollapsed, rightBounds,
  bottomHeight, bottomCollapsed, bottomBounds,
} = storeToRefs(layoutStore);

const chatMode = computed(() => pageStore.isChat);
const showSidebar = computed(() => chatMode.value && !leftCollapsed.value);
const environmentVisible = computed(() => !rightCollapsed.value && rightPanelStore.activeTab?.kind === "environment");
watch([chatMode, environmentVisible], ([chat, docked]) => {
  if (!chat || docked) layoutStore.infoOpen = false;
});

/**
 * 空会话：没有任何消息、没有待审批/提问时，让「欢迎区 + 输入框」整体居中。
 * 发送后消息立即出现，自然回到「滚动区 + 底部输入框」，不依赖运行状态判断。
 */
const chatEmpty = computed(
  () => chatStore.messages.length === 0 && !chatStore.pendingApproval && !chatStore.pendingAsk,
);

let disposeChat: (() => void) | undefined;
let disposeUser: (() => void) | undefined;
let disposeSettings: (() => void) | undefined;
let disposeModels: (() => void) | undefined;
let disposeAgent: (() => void) | undefined;
let disposePetStatus: (() => void) | undefined;

// 全局弹层 → 压制内嵌浏览器原生视图：WebContentsView 层级高于一切 HTML，
// 只在部分弹层组件上挂守卫会漏（居中弹窗不与面板相交时视图会压住弹窗遮罩）
useBrowserOverlayAutoGuard();

useGlobalShortcuts({
  shortcuts: () => settingsStore.settings.shortcuts,
  onCommand: (command) => {
    void runWorkbenchCommand(command);
  },
});

/** 快捷键命令统一分发：应用内键监听与系统全局快捷键（主进程拉起窗口后回推）共用 */
async function runWorkbenchCommand(command: string): Promise<void> {
  switch (command) {
    case "zen.chat.send":
      void chatStore.send();
      break;
    case "zen.action.newTask":
      pageStore.close();
      chatStore.newTask();
      break;
    case "workbench.action.openSettings":
      settingsStore.openSettings();
      break;
    case "workbench.action.toggleSidebarVisibility":
      pageStore.close();
      layoutStore.toggleLeft();
      break;
    case "workbench.action.toggleInfoPanel":
      pageStore.close();
      rightPanelStore.toggleEnvironment();
      break;
    case "workbench.action.toggleRightPanel":
      pageStore.close();
      layoutStore.toggleRight();
      break;
    case "workbench.action.terminal.toggleTerminal": {
      pageStore.close();
      const opening = layoutStore.bottomCollapsed;
      layoutStore.toggleBottom();
      if (opening) {
        void terminalStore.ensureForWorkspace();
      }
      break;
    }
  }
}

/** CLI open 请求落点：按 id 刷新侧栏数据并切到目标会话（找不到则忽略） */
async function openSessionFromCli(sessionId: string): Promise<void> {
  await openSessionById(sessionId);
}

onMounted(() => {
  disposeChat = chatStore.bootstrap();
  disposeUser = userStore.bootstrap();
  disposeSettings = settingsStore.bootstrap();
  disposeModels = modelsStore.bootstrap();
  disposeAgent = useAgentStore().bootstrap();
  disposePetStatus = watch((): PetActivity => {
    const statuses = sessionStatusStore.snapshot;
    const titles = new Map(
      workspaceStore.groups.flatMap((group) => group.sessions.map((session) => [session.id, session.title] as const)),
    );
    return buildPetActivity(statuses, titles, sessionStatusStore.hasUnseenResult);
  }, (activity) => {
    void window.vela?.pet.setStatus(activity).catch(() => undefined);
  }, { immediate: true });
  // 系统全局快捷键：主进程拉起窗口后回推命令，与应用内键监听共用同一分发
  window.vela?.settings.onGlobalCommand((command) => {
    void runWorkbenchCommand(command);
  });
  // CLI `zen-cli open <sessionId>`：主进程已聚焦窗口并广播请求，这里切到目标会话
  window.vela?.session.onOpenRequest((sessionId) => {
    void openSessionFromCli(sessionId);
  });
  // 启动无条件落在对话页：清掉 hash 残留的设置入口，避免设置遮罩盖住主对话
  settingsStore.closeSettings();
  if (window.location.hash.startsWith("#settings")) {
    history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  void userStore.waitForReady().then(() => workspaceStore.refresh());
  void schedulerStore.load();
  // 窗口缩放后按新边界回收面板尺寸，防止中央聊天区被挤出视口
  layoutStore.syncViewport();
  window.addEventListener("resize", layoutStore.syncViewport);
  // 终端默认收起：面板挂在 DOM 上，用折叠尺寸而不是 v-if，避免重建 PTY 视图
});

onUnmounted(() => {
  window.removeEventListener("resize", layoutStore.syncViewport);
  disposeChat?.();
  disposeUser?.();
  disposeSettings?.();
  disposeModels?.();
  disposeAgent?.();
  disposePetStatus?.();
  schedulerStore.dispose();
});

/** 终端首次打开后才挂载（避免启动即建 PTY），之后常驻、靠高度折叠 */
const terminalMounted = ref(!bottomCollapsed.value);
watch(bottomCollapsed, (collapsed) => {
  if (!collapsed) terminalMounted.value = true;
});

</script>

<template>
  <div class="relative flex h-full min-w-0 flex-col bg-[var(--color-side)] text-[var(--color-txt)]">
    <AppTitlebar />
    <div class="flex min-h-0 min-w-0 flex-1">
      <AppRail />
      <!-- One source of pixel sizes: no percentage conversion or delayed resize feedback. -->
      <div class="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--color-panel)]">
        <aside v-if="showSidebar" data-layout-panel="sidebar" class="bg-[var(--color-side)] h-full min-w-0 shrink-0 overflow-hidden" :style="{ width: `${panelWidth}px` }">
          <AppSidebar />
        </aside>
        <ResizeHandle v-if="showSidebar" class="split-left" axis="x" :value="panelWidth" :min="layoutStore.panelMin" :max="leftBounds.max - NAV_RAIL_W" :label="t('sidebar.sessions')" @resize="layoutStore.setLeftWidth(layoutStore.leftWidth + $event)" />
        <main data-layout-panel="conversation" class="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <WorkbenchPages v-if="!chatMode" />
          <!-- Keep the chat/editor mounted while another workbench page is visible. -->
          <div class="flex min-h-0 min-w-0 flex-col" :class="chatMode ? 'flex-1' : 'pointer-events-none invisible absolute inset-0'">
            <div class="workbench-heading flex flex-none items-center justify-between gap-2 border-b border-[var(--color-line-soft)] px-3">
              <SessionSwitcher />
              <Button variant="ghost" size="icon-sm" class="shrink-0 text-[var(--color-mut)]"
                :aria-label="t('shell.envInfo')" :title="t('shell.envInfo')" :aria-pressed="environmentVisible"
                :class="environmentVisible && 'bg-[var(--color-accent-soft)] text-[var(--color-accent)]'"
                @click="rightPanelStore.toggleEnvironment()">
                <Dock aria-hidden="true" />
              </Button>
            </div>
            <div class="conversation-pane relative flex min-h-0 min-w-0 flex-1 flex-col" :class="chatEmpty ? 'justify-center' : ''">
              <ChatBackground />
              <ChatTimeline :empty="chatEmpty" />
              <ChatComposer @open-workflow="rightPanelStore.ensureTab('workflow')" />
            </div>
            <ResizeHandle v-if="!bottomCollapsed" axis="y" reverse :value="bottomHeight" :min="bottomBounds.min" :max="bottomBounds.max" :label="t('shell.terminal')" @resize="layoutStore.setBottomHeight(bottomHeight + $event)" />
            <!-- First open mounts the PTY view; folding only changes its height. -->
            <div v-if="terminalMounted" data-layout-panel="terminal" class="min-h-0 min-w-0 shrink-0 overflow-hidden bg-[var(--color-bg)]" :style="{ height: bottomCollapsed ? '0px' : `${bottomHeight}px` }" :aria-hidden="bottomCollapsed" :inert="bottomCollapsed">
              <TerminalPanel />
            </div>
          </div>
        </main>
        <template v-if="chatMode && !rightCollapsed">
          <ResizeHandle class="split-right" axis="x" reverse :value="rightWidth" :min="rightBounds.min" :max="rightBounds.max" :label="t('shell.rightPanel')" @resize="layoutStore.setRightWidth(rightWidth + $event)" />
          <div data-layout-panel="tools" class="flex flex-col bg-[var(--color-inspector)] h-full min-w-0 shrink-0 overflow-hidden" :style="{ width: `${rightWidth}px` }">
            <RightPanelTabs class="workbench-heading shrink-0 border-b border-[var(--color-line)]" />
            <RightPanel class="min-h-0 flex-1" />
          </div>
        </template>
      </div>
    </div>
    <InfoPopup />
    <ChannelActivity />
    <Toaster />
  </div>
</template>

<style scoped>
.workbench-heading { height: 44px; }
.split-left { background: linear-gradient(to right, var(--color-side) 50%, var(--color-main-bg) 50%); }
.split-right { background: linear-gradient(to right, var(--color-main-bg) 50%, var(--color-inspector) 50%); }
.conversation-pane { container: conversation / size; }
/* 以工具栏、侧栏、终端都展开后的可用空间为准。输入框和消息共用同一条对齐线。 */
@container conversation (max-width: 560px) {
  .conversation-pane > * { --chat-gutter: 26px; }
}
</style>
