<script setup lang="ts">
import {
  IconBug as Bug,
  IconCheck as Check,
  IconLayoutSidebarRightCollapse as PanelCollapse,
  IconMessagePlus as MessagePlus,
  IconPlus as Plus,
  IconX as X,
} from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import FeatureIcon, { type FeatureIconName } from "@/components/icon/FeatureIcon.vue";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useChatStore } from "@/stores/chat";
import { useGitStore } from "@/stores/git";
import { useLayoutStore } from "@/stores/layout";
import {
  PANEL_TITLES,
  useRightPanelStore,
  type ManagedPanelKind,
} from "@/stores/right-panel";
import { useSideChatStore } from "@/stores/side-chat";
import { cn } from "@/lib/utils";

import type { SideChatRecord } from "@vela/shared";

const { t } = useI18n();
const layoutStore = useLayoutStore();
const rightPanel = useRightPanelStore();
const gitStore = useGitStore();
const chatStore = useChatStore();
const sideChatStore = useSideChatStore();
const { tabs, activeId } = storeToRefs(rightPanel);

/** 当前主会话的侧边对话（最近更新在前），历史菜单直接列它 */
const sideChats = computed(() => sideChatStore.list);
const hasSession = computed(() => !!chatStore.sessionId);

/** 切换主会话，或重新展开右栏时刷新侧边对话。 */
watch(
  () => chatStore.sessionId,
  (id) => {
    void sideChatStore.load(id ?? "");
  },
  { immediate: true },
);

/** 面板标签的双色图标：errors 没有对应语义色，沿用线条 Bug（状态形状保留） */
const PANEL_FEATURES: Partial<Record<ManagedPanelKind, FeatureIconName>> = {
  files: "file",
  environment: "session",
  trace: "trace",
  browser: "browser",
  git: "git",
  agents: "agent",
  terminals: "terminal",
  services: "service",
  workspace: "workspace",
  skill: "tool",
  workflow: "trace",
  external: "agent",
};

const PANEL_ITEMS = (
  [
    "environment",
    "files",
    "git",
    "browser",
    "trace",
    "agents",
    "terminals",
    "services",
    "workspace",
    "skill",
    "workflow",
    "errors",
    "external",
  ] as ManagedPanelKind[]
).map((kind) => ({ kind, feature: PANEL_FEATURES[kind] ?? null }));

function featureFor(kind: string): FeatureIconName | null {
  if (kind === "side-chat") {
    return "chat";
  }
  return PANEL_FEATURES[kind as ManagedPanelKind] ?? null;
}

/** 新建侧边对话：主进程建记录（独立落库），再打开它的标签 */
async function newSideChat() {
  if (!chatStore.sessionId) {
    return;
  }
  const record = await sideChatStore.create(chatStore.sessionId);
  if (record) {
    rightPanel.ensureSideChat(record);
  }
}

/** 历史里重开：同一条记录只保留一个标签，记录本身一直在 */
function openSideChat(record: SideChatRecord) {
  rightPanel.ensureSideChat(record);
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

// 通过文件链接、快捷键等切换时也让选项卡出现在视口中，不抢编辑焦点。
watch(activeId, async () => {
  await nextTick();
  tabListEl.value?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}, { immediate: true });

function tabCls(id: string) {
  return cn(
    "h-8 min-w-0 max-w-[124px] justify-start gap-1.5 rounded-[var(--radius-sm)] px-2 text-left text-[12px] font-medium hover:bg-transparent! dark:hover:bg-transparent!",
    id === activeId.value
      ? "text-[var(--color-accent)]"
      : "text-[var(--color-mut)] hover:text-[var(--color-txt)]",
  );
}

function focusActiveTab() {
  tabListEl.value?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
}

function onTabKeydown(event: KeyboardEvent, id: string) {
  const index = tabs.value.findIndex((tab) => tab.id === id);
  if (index < 0) return;
  let nextIndex: number;
  switch (event.key) {
    case "ArrowRight": nextIndex = (index + 1) % tabs.value.length; break;
    case "ArrowLeft": nextIndex = (index - 1 + tabs.value.length) % tabs.value.length; break;
    case "Home": nextIndex = 0; break;
    case "End": nextIndex = tabs.value.length - 1; break;
    case "Delete":
      if (tabs.value.length > 1) { event.preventDefault(); closeTab(id); }
      return;
    default: return;
  }
  event.preventDefault();
  rightPanel.activate(tabs.value[nextIndex].id);
  void nextTick(focusActiveTab);
}

function closeTab(id: string) {
  rightPanel.closeTab(id);
  void nextTick(focusActiveTab);
}
</script>

<template>
  <div class="flex min-w-0 items-center gap-1 px-1.5 text-[var(--color-mut)]">
    <div ref="tabListEl" class="flex h-full min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:thin]" role="tablist" :aria-label="t('panels.panelAria')">
      <div
        v-for="tab in tabs"
        :key="tab.id"
        class="relative flex h-full min-w-0 max-w-full flex-none items-center transition-colors duration-[var(--motion-fast)]"
        :class="tab.id === activeId ? 'after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:bg-[var(--color-accent)]' : 'hover:bg-[var(--color-menu-hover)]'"
      >
        <Button
          variant="ghost"
          :class="tabCls(tab.id)"
          role="tab"
          :id="`panel-tab-${tab.id}`"
          :aria-controls="`panel-content-${tab.id}`"
          :aria-selected="tab.id === activeId"
          :tabindex="tab.id === activeId ? 0 : -1"
          @click="rightPanel.activate(tab.id)"
          @keydown="onTabKeydown($event, tab.id)"
        >
          <FeatureIcon
            v-if="featureFor(tab.kind)"
            :name="featureFor(tab.kind)!"
            class="size-3.5 flex-none"
            :class="tab.kind === 'git' && gitStore.loading ? 'animate-spin' : ''"
          />
          <Bug
            v-else
            class="size-3.5 flex-none"
            :class="tab.kind === 'git' && gitStore.loading ? 'animate-spin' : ''"
            aria-hidden="true"
          />
          <span class="min-w-0 truncate">{{ tab.kind === 'side-chat' ? tab.title : PANEL_TITLES[tab.kind] }}</span>
        </Button>
        <Button
          v-if="tabs.length > 1"
          variant="ghost"
          size="icon-xs"
          class="mr-1 size-4 flex-none rounded text-[var(--color-dim)] hover:text-[var(--color-txt)]"
          :aria-label="`${t('panels.closeTab')}: ${tab.kind === 'side-chat' ? tab.title : PANEL_TITLES[tab.kind]}`"
          @click="closeTab(tab.id)"
        >
          <X class="size-3" />
        </Button>
      </div>
    </div>

    <div class="flex flex-none items-center gap-0.5">
      <!-- 侧边对话：新建 + 当前会话的历史记录（没有主会话时不显示入口） -->
      <DropdownMenu v-if="hasSession" :modal="false">
        <DropdownMenuTrigger as-child>
          <Button
            variant="ghost"
            size="icon-sm"
            :aria-label="t('sideChat.newChat')"
            :title="t('sideChat.newChat')"
            data-testid="side-chat-menu"
          >
            <MessagePlus />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" class="min-w-[200px]">
          <DropdownMenuItem class="gap-2" data-testid="side-chat-create" @select="newSideChat">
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

      <DropdownMenu :modal="false">
        <DropdownMenuTrigger as-child>
          <Button
            variant="ghost"
            size="icon-sm"
            :aria-label="t('panels.openPanel')"
            :title="t('panels.openPanel')"
          >
            <Plus />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" class="min-w-[160px]">
          <DropdownMenuItem
            v-for="item in PANEL_ITEMS"
            :key="item.kind"
            class="gap-2"
            @select="rightPanel.ensureTab(item.kind)"
          >
            <FeatureIcon v-if="item.feature" :name="item.feature" class="size-4" />
            <Bug v-else class="size-4 text-[var(--color-mut)]" aria-hidden="true" />
            <span class="flex-1">{{ PANEL_TITLES[item.kind] }}</span>
            <Check v-if="rightPanel.hasKind(item.kind)" class="size-3.5 text-[var(--color-accent)]" aria-hidden="true" />
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        variant="ghost"
        size="icon-sm"
        class="text-[var(--color-mut)]"
        :aria-label="t('panels.collapsePanel')"
        :title="t('panels.collapsePanel')"
        @click="layoutStore.toggleRight()"
      >
        <PanelCollapse />
      </Button>
    </div>
  </div>
</template>
