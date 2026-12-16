<script setup lang="ts">
import {
  IconBell as Bell,
  IconBoxMultiple as Blocks,
  IconChecklist as Checklist,
  IconFolderCog as FolderCog,
  IconMessage as Messages,
  IconPlug as McpConnector,
  IconPuzzle as Plugins,
  IconRobot as Robot,
  IconSparkles as Skills,
  IconSettings as Settings,
} from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import FeishuLogo from "@/components/brand/FeishuLogo.vue";
import CollapsedSessionPeek from "@/components/sidebar/CollapsedSessionPeek.vue";
import ExternalEndpointRail from "@/components/sidebar/ExternalEndpointRail.vue";
import UserBlock from "@/components/sidebar/UserBlock.vue";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useActivityInboxStore } from "@/stores/activity-inbox";
import { useChatStore } from "@/stores/chat";
import { NAV_RAIL_W, useLayoutStore } from "@/stores/layout";
import { useSettingsStore } from "@/stores/settings";
import { useWorkbenchPageStore, type WorkbenchPage } from "@/stores/workbench-page";
import { useRightPanelStore } from "@/stores/right-panel";
import { useWorkspaceStore } from "@/stores/workspace";

/**
 * 70px 常驻分类轨道（对齐 nomi 的 .rail）：分类入口在内容区切页，不弹窗；
 * 账户与设置固定在轨道底部，会话面板收起后入口仍然可达。
 * 图标 22px / 按钮 36px，间距 2px。
 */

interface RailEntry {
  page: WorkbenchPage;
  icon: typeof Bell;
  label: string;
  /** 数字角标（0 不显示） */
  badge?: number;
}

const { t } = useI18n();
const pageStore = useWorkbenchPageStore();
const rightPanel = useRightPanelStore();
const settingsStore = useSettingsStore();
const activityInbox = useActivityInboxStore();
const { page } = storeToRefs(pageStore);
const { leftCollapsed, rightCollapsed } = storeToRefs(useLayoutStore());
const { pendingCount } = storeToRefs(activityInbox);

const chatStore = useChatStore();
const workspaceStore = useWorkspaceStore();

/** 工作区管理目标：当前会话所属工作区 → 上次打开 → 当前激活；公共区没有目录，不算目标 */
const workspaceTarget = computed(() => {
  const known = workspaceStore.groups.filter((group) => group.kind !== "common" && !group.archived);
  const preferred = [chatStore.sessionWorkspaceId, pageStore.workspaceId, workspaceStore.activeId];
  const hit = preferred.find((id) => !!id && known.some((group) => group.id === id));
  return hit ?? known[0]?.id ?? "";
});

const entries = computed<RailEntry[]>(() => [
  { page: "fleet", icon: Robot, label: t("shell.fleetBoard") },
  { page: "tasks", icon: Checklist, label: t("sidebar.zoneTasks") },
  { page: "plugins", icon: Plugins, label: t("plugins.title") },
  { page: "skills", icon: Skills, label: t("sidebar.skills") },
  { page: "mcp", icon: McpConnector, label: "MCP" },
  { page: "features", icon: Blocks, label: t("features.entry") },
  { page: "inbox", icon: Bell, label: t("sidebar.activity"), badge: pendingCount.value },
]);

function isActive(target: WorkbenchPage) {
  return page.value === target;
}
</script>

<template>
  <nav
    class="flex flex-none flex-col items-center gap-0.5 px-2 py-2.5"
    :style="{ width: `${NAV_RAIL_W}px` }"
    :aria-label="t('sidebar.tools')"
    data-testid="app-rail"
  >
    <!-- 首图标与右侧会话面板顶行居中对齐：(36 − 36) / 2 = 0，留 6px 上边距与标题行同高 -->
    <Button
      variant="ghost"
      size="icon"
      class="mt-1.5 size-9 flex-none"
      :class="
        isActive('chat')
          ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
          : 'text-[var(--color-mut)]'
      "
      :aria-label="t('sidebar.backToChat')"
      :title="t('sidebar.backToChat')"
      :aria-current="isActive('chat') ? 'page' : undefined"
      @click="pageStore.close()"
    >
      <Messages :size="22" class="size-[22px]" aria-hidden="true" />
    </Button>

    <span class="my-1 h-px w-8 flex-none bg-[var(--color-line-soft)]" aria-hidden="true" />

    <div class="flex min-h-0 w-full flex-1 flex-col items-center gap-0.5 overflow-y-auto overflow-x-hidden">
      <!-- 工作区管理与环境信息共用右栏入口，中央对话保持可用。 -->
      <Button
        variant="ghost"
        size="icon"
        class="relative size-9 flex-none"
        :class="
          isActive('chat') && rightPanel.activeTab?.kind === 'workspace' && !rightCollapsed
            ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
            : 'text-[var(--color-mut)]'
        "
        :aria-label="t('workspaceManagement.title')"
        :title="t('workspaceManagement.manage')"
        :aria-pressed="isActive('chat') && rightPanel.activeTab?.kind === 'workspace' && !rightCollapsed"
        :disabled="!workspaceTarget"
        data-testid="rail-workspace"
        @click="pageStore.openWorkspace(workspaceTarget)"
      >
        <FolderCog :size="22" class="size-[22px]" aria-hidden="true" />
      </Button>

      <span class="my-1 h-px w-8 flex-none bg-[var(--color-line-soft)]" aria-hidden="true" />

      <!-- 会话面板收起时：悬停「最近会话」浮出可点列表 -->
      <CollapsedSessionPeek v-if="leftCollapsed" />

      <TooltipProvider :delay-duration="320">
        <Tooltip v-for="entry in entries" :key="entry.page">
          <TooltipTrigger as-child>
            <Button
              variant="ghost"
              size="icon"
              class="relative size-9 flex-none"
              :class="
                isActive(entry.page)
                  ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
                  : 'text-[var(--color-mut)]'
              "
              :aria-label="entry.label"
              :aria-current="isActive(entry.page) ? 'page' : undefined"
              @click="pageStore.toggle(entry.page)"
            >
              <component :is="entry.icon" :size="22" class="size-[22px]" aria-hidden="true" />
              <span
                v-if="entry.badge"
                class="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-[var(--color-accent)]"
                aria-hidden="true"
              />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right" :side-offset="9" class="text-xs">{{ entry.label }}</TooltipContent>
        </Tooltip>
      </TooltipProvider>

      <!-- 工作集成：首期只有飞书一项（第二项接入时再抽分组容器） -->
      <span
        data-testid="rail-divider-work"
        class="my-1 h-px w-8 flex-none bg-[var(--color-line-soft)]"
        aria-hidden="true"
      />
      <Button
        variant="ghost"
        size="icon"
        class="size-9 flex-none"
        :class="
          isActive('workIntegration')
            ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
            : 'text-[var(--color-mut)]'
        "
        :aria-label="t('workIntegration.railLabel')"
        :title="t('workIntegration.railLabel')"
        :aria-current="isActive('workIntegration') ? 'page' : undefined"
        data-testid="rail-work-integration"
        @click="pageStore.toggle('workIntegration')"
      >
        <FeishuLogo class="size-[22px]" />
      </Button>

      <!-- 分类入口与第三方 Agent 之间：与顶部同款的 20px 细分隔线 -->
      <span
        data-testid="rail-divider"
        class="my-1 h-px w-8 flex-none bg-[var(--color-line-soft)]"
        aria-hidden="true"
      />

      <ExternalEndpointRail />
    </div>

    <span class="flex-none" aria-hidden="true" />

    <div data-testid="rail-account">
      <UserBlock compact />
    </div>
    <Button
      variant="ghost"
      size="icon"
      class="size-9 flex-none"
      :class="isActive('settings') ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]' : 'text-[var(--color-mut)]'"
      :aria-current="isActive('settings') ? 'page' : undefined"
      :aria-label="t('sidebar.user.settings')"
      :title="t('sidebar.user.settings')"
      @click="settingsStore.openSettings('general')"
    >
      <Settings :size="22" class="size-[22px]" aria-hidden="true" />
    </Button>
  </nav>
</template>
