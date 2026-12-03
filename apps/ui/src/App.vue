<script setup lang="ts">
import { storeToRefs } from "pinia";
import { classes } from "rattail";
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";

import type { PetActivity } from "@zen/shared";

import ChatBackground from "@/components/chat/ChatBackground.vue";
import ChatComposer from "@/components/chat/ChatComposer.vue";
import ChatTimeline from "@/components/chat/ChatTimeline.vue";
import WorkbenchPages from "@/components/layout/WorkbenchPages.vue";
import TerminalPanel from "@/components/bottom/TerminalPanel.vue";
import ChannelActivity from "@/components/channel/ChannelActivity.vue";
import InfoPopup from "@/components/layout/InfoPopup.vue";
import RightPanel from "@/components/right/RightPanel.vue";
import SessionInfoPanel from "@/components/session/SessionInfoPanel.vue";
import AppRail from "@/components/sidebar/AppRail.vue";
import AppSidebar from "@/components/sidebar/AppSidebar.vue";
import AppTitlebar from "@/components/topbar/AppTitlebar.vue";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { Toaster } from "@/components/ui/toast";
import { useBrowserOverlayAutoGuard } from "@/composables/useBrowserOverlayAutoGuard";
import { useGlobalShortcuts } from "@/composables/useGlobalShortcuts";
import { useMediaQuery } from "@/composables/useMediaQuery";
import { openSessionById } from "@/lib/open-session";
import { buildPetActivity } from "@/lib/pet-activity";
import { useAgentStore } from "@/stores/agent";
import { useChatStore } from "@/stores/chat";
import { useGitStore } from "@/stores/git";
import { NAV_RAIL_W, WIDE_BREAKPOINT, useLayoutStore } from "@/stores/layout";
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
const layoutStore = useLayoutStore();
const userStore = useUserStore();
const settingsStore = useSettingsStore();
const modelsStore = useModelsStore();
const {
  leftCollapsed, panelWidth,
  rightWidth, rightCollapsed, rightBounds,
  bottomHeight, bottomCollapsed, bottomBounds,
  sessionOpen,
} = storeToRefs(layoutStore);

// 与 layout store 的预算判断共用同一个断点：两边各写一个数时，信息列会吃掉聊天区
const isWide = useMediaQuery(`(min-width: ${WIDE_BREAKPOINT}px)`);
/** 整页（任务/看板/技能…）打开时，右栏、信息列与终端让位给整页 */
const chatMode = computed(() => pageStore.isChat);
const showSessionColumn = computed(() => chatMode.value && isWide.value && sessionOpen.value);

/**
 * 空会话：没有任何消息、没有待审批/提问时，让「欢迎区 + 输入框」整体居中。
 * 发送后消息立即出现，自然回到「滚动区 + 底部输入框」，不依赖运行状态判断。
 */
const chatEmpty = computed(
  () => chatStore.messages.length === 0 && !chatStore.pendingApproval && !chatStore.pendingAsk,
);

const centerClass = computed(() =>
  classes(
    "flex-1 min-h-0 grid grid-cols-[minmax(0,1fr)]",
    [showSessionColumn.value, "grid-cols-[minmax(0,1fr)_350px]"],
  ),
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
      layoutStore.toggleLeft();
      break;
    case "workbench.action.toggleInfoPanel":
      layoutStore.toggleSession();
      break;
    case "workbench.action.toggleRightPanel":
      layoutStore.toggleRight();
      break;
    case "workbench.action.terminal.toggleTerminal": {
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
    void window.zen?.pet.setStatus(activity).catch(() => undefined);
  }, { immediate: true });
  // 系统全局快捷键：主进程拉起窗口后回推命令，与应用内键监听共用同一分发
  window.zen?.settings.onGlobalCommand((command) => {
    void runWorkbenchCommand(command);
  });
  // CLI `zen-cli open <sessionId>`：主进程已聚焦窗口并广播请求，这里切到目标会话
  window.zen?.session.onOpenRequest((sessionId) => {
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
  window.addEventListener("resize", scheduleReseed);
  // 终端默认收起：面板挂在 DOM 上，用折叠尺寸而不是 v-if，避免重建 PTY 视图
});

onUnmounted(() => {
  window.removeEventListener("resize", layoutStore.syncViewport);
  window.removeEventListener("resize", scheduleReseed);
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

/**
 * 分栏用 shadcn-vue 的 Resizable（reka Splitter，size-unit="px"）：方向、边界、键盘调整交给组件，
 * layout store 只做单向跟随。
 *
 * 关键约束：拖动期间不写 store。store 一变 App 就重渲染，reka 的约束 watcher 随之重跑，
 * 会把分组按 default-size 重新初始化——实测表现为宽度每帧在「拖动值 / 默认值」之间跳
 * （280 → 260 → 300 → 260）。所以拖动只记草稿，松手或停手 140ms 后才提交一次。
 */
let draftLeft: number | null = null;
let draftRight: number | null = null;
let draftBottom: number | null = null;
let commitTimer: ReturnType<typeof setTimeout> | null = null;

function commitDrafts() {
  if (commitTimer) {
    clearTimeout(commitTimer);
    commitTimer = null;
  }
  if (draftLeft !== null) {
    layoutStore.setLeftWidth(draftLeft);
    draftLeft = null;
  }
  if (draftRight !== null) {
    layoutStore.setRightWidth(draftRight);
    draftRight = null;
  }
  if (draftBottom !== null) {
    layoutStore.setBottomHeight(draftBottom);
    draftBottom = null;
  }
}

function scheduleCommit() {
  if (commitTimer) clearTimeout(commitTimer);
  commitTimer = setTimeout(commitDrafts, 140);
}

function onLeftResize(size: number) {
  draftLeft = Math.round(size) + NAV_RAIL_W;
  scheduleCommit();
}

function onRightResize(size: number) {
  draftRight = Math.round(size);
  scheduleCommit();
}

function onBottomResize(size: number) {
  // 收起时面板高度归零不是用户意图：别把它写进 store，否则展开后恢复不了原高度
  if (bottomCollapsed.value || size < 1) {
    return;
  }
  draftBottom = Math.round(size);
  scheduleCommit();
}

/**
 * 面板「种子」：reka 只在挂载/约束变化时按 default-size 重算布局，而它的约束 watcher
 * 一旦被触发就会把整个分组拉回种子值。所以种子和 min/max 都只在这些时机更新：
 *  - 面板重新挂载（收起/展开）
 *  - 窗口尺寸变化（syncViewport 之后，按新边界重新播种）
 * 拖动过程中的 store 提交不会改动它们，面板也就不会被拉回旧尺寸。
 */
const leftSeed = ref(panelWidth.value);
const rightSeed = ref(rightWidth.value);
const bottomSeed = ref(bottomCollapsed.value ? 0 : bottomHeight.value);
const leftMin = ref(layoutStore.panelMin);
const leftMax = ref(layoutStore.panelMax);
const rightMin = ref(rightBounds.value.min);
const rightMaxV = ref(rightBounds.value.max);
const bottomMinV = ref(bottomCollapsed.value ? 0 : bottomBounds.value.min);
const bottomMaxV = ref(bottomCollapsed.value ? 0 : bottomBounds.value.max);

let reseedTimer: ReturnType<typeof setTimeout> | null = null;

function reseedPanels() {
  leftSeed.value = panelWidth.value;
  rightSeed.value = rightWidth.value;
  bottomSeed.value = bottomCollapsed.value ? 0 : bottomHeight.value;
  leftMin.value = layoutStore.panelMin;
  leftMax.value = layoutStore.panelMax;
  rightMin.value = rightBounds.value.min;
  rightMaxV.value = rightBounds.value.max;
  bottomMinV.value = bottomCollapsed.value ? 0 : bottomBounds.value.min;
  bottomMaxV.value = bottomCollapsed.value ? 0 : bottomBounds.value.max;
}

/** 窗口缩放后等 syncViewport 收尾再播种，避免拿旧边界算出的值当种子 */
function scheduleReseed() {
  if (reseedTimer) clearTimeout(reseedTimer);
  reseedTimer = setTimeout(reseedPanels, 120);
}

// 收起/展开后重新播种：终端面板常挂载，必须等 DOM 更新完（高度限制解除）再播种，
// 否则会把「收起时的 0」或最小值当成恢复尺寸
watch([leftCollapsed, rightCollapsed, bottomCollapsed], async () => {
  await nextTick();
  reseedPanels();
});

/** 松手立刻落库，不等 140ms（也覆盖键盘调整后的收尾） */
function onPanelDragEnd(dragging: boolean) {
  if (!dragging) commitDrafts();
}

</script>

<template>
  <!-- 窗口级结构（对齐 nomi）：外层底色 + 顶栏三段；下方左侧常驻轨道 + 一块左上圆角的工作区 -->
  <div class="relative flex h-full flex-col bg-[var(--color-side)] text-[var(--color-txt)]">
    <AppTitlebar :is-wide="isWide" />

    <div class="flex min-h-0 flex-1">
      <!-- 52px 分类轨道：账户与设置固定在底部，面板收起后依然可达 -->
      <AppRail />

      <!-- 工作区：会话面板 + 中央区 + 右栏共用同一块左上圆角面（背景与外层区分） -->
      <div
        class="flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-tl-[var(--radius-shell)] bg-[var(--color-panel)] shadow-[var(--shadow-edge-top)]"
      >
        <!-- 主分栏：shadcn-vue Resizable（reka Splitter，像素面板）。方向、边界与键盘调整都由组件负责 -->
        <ResizablePanelGroup direction="horizontal" class="min-h-0">
          <!-- 左：会话面板（收起时整个不渲染，导航轨道在更外层常驻） -->
          <ResizablePanel
            v-if="!leftCollapsed"
            
            :order="1"
            size-unit="px"
            :default-size="leftSeed"
            :min-size="leftMin"
            :max-size="leftMax"
            class="overflow-hidden"
            @resize="onLeftResize"
          >
            <AppSidebar />
          </ResizablePanel>

          <ResizableHandle v-if="!leftCollapsed" @dragging="onPanelDragEnd" />

          <ResizablePanel :order="2" class="min-w-0 overflow-hidden">
            <div class="relative flex min-h-0 min-w-0 flex-1 flex-col">
              <!-- 整页模式：分类页面占满工作区 -->
              <WorkbenchPages v-if="!chatMode" />
              <!--
                对话子树始终挂载，整页模式下只做视觉隐藏（绝对定位 + invisible）：
                输入框里的未提交文字、正在流式输出的消息不会因为切页丢失。
              -->
              <div
                class="flex min-h-0 flex-col"
                :class="chatMode ? 'flex-1' : 'pointer-events-none invisible absolute inset-0'"
              >
                <ResizablePanelGroup direction="vertical" class="min-h-0 flex-1">
                  <ResizablePanel :order="1" class="min-w-0 overflow-hidden">
                    <div :class="centerClass" class="min-h-0 flex-1">
                      <div
                        class="relative flex h-full min-h-0 min-w-0 flex-col"
                        :class="chatEmpty ? 'justify-center' : ''"
                      >
                        <ChatBackground />
                        <ChatTimeline :empty="chatEmpty" />
                        <ChatComposer @open-workflow="rightPanelStore.ensureTab('workflow')" />
                      </div>
                      <SessionInfoPanel v-if="showSessionColumn" />
                    </div>
                  </ResizablePanel>

                  <ResizableHandle
                    v-if="!bottomCollapsed"
                   
                   
                  />

                  <!-- 终端常挂载：收起时把面板压到 0 高度，避免重建 PTY 视图 -->
                  <ResizablePanel
                    v-if="terminalMounted"
                    
                    :order="2"
                    size-unit="px"
                    :default-size="bottomSeed"
                    :min-size="bottomMinV"
                    :max-size="bottomMaxV"
                    class="min-w-0 overflow-hidden bg-[var(--color-bg)]"
                    @resize="onBottomResize"
                  >
                    <TerminalPanel />
                  </ResizablePanel>
                </ResizablePanelGroup>
              </div>
            </div>
          </ResizablePanel>

          <template v-if="chatMode && !rightCollapsed">
            <ResizableHandle @dragging="onPanelDragEnd" />
            <ResizablePanel
              
              :order="3"
              size-unit="px"
              :default-size="rightSeed"
              :min-size="rightMin"
              :max-size="rightMaxV"
              class="min-w-0 overflow-hidden"
              @resize="onRightResize"
            >
              <RightPanel />
            </ResizablePanel>
          </template>
        </ResizablePanelGroup>
      </div>
    </div>

    <InfoPopup />
    <ChannelActivity />
    <Toaster />
  </div>
</template>
