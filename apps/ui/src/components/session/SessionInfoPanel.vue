<script setup lang="ts">
import { IconFolderCog as FolderCog, IconRoute as RouteIcon, IconChevronRight } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import AgentsSection from "@/components/session/AgentsSection.vue";
import ReferencesSection from "@/components/session/ReferencesSection.vue";
import SessionChangesSection from "@/components/session/SessionChangesSection.vue";
import ServicesSection from "@/components/session/ServicesSection.vue";
import TaskListSection from "@/components/session/TaskListSection.vue";
import TeamDiscussionSection from "@/components/session/TeamDiscussionSection.vue";
import { countSessionTrace } from "@/lib/trace/document";
import { useChatStore } from "@/stores/chat";
import { useRightPanelStore } from "@/stores/right-panel";
import { useLayoutStore } from "@/stores/layout";
import { useWorkbenchPageStore } from "@/stores/workbench-page";

withDefaults(
  defineProps<{
    embedded?: boolean;
  }>(),
  {
    embedded: false,
  },
);

const { t } = useI18n();
const chatStore = useChatStore();
const rightPanel = useRightPanelStore();
const { messages } = storeToRefs(chatStore);

/** 入口行：轮次数 · 工具调用数（与 Nomi 的「运行轨迹 N 轮 · M 工具」同构） */
const traceCount = computed(() => countSessionTrace(messages.value));

function openTrace() {
  rightPanel.ensureTab("trace");
  useLayoutStore().infoOpen = false;
}

function openWorkspaceManagement() {
  useWorkbenchPageStore().openWorkspace(chatStore.sessionWorkspaceId || "");
  useLayoutStore().infoOpen = false;
}
</script>

<template>
  <aside
    class="docked-rail flex min-w-0 flex-col overflow-hidden"
    :class="embedded ? 'is-embedded' : 'h-full'"
    :aria-label="t('shell.sessionInfo')"
    data-select-text
  >
    <div class="rail-scroll min-h-0 min-w-0 flex-1 overflow-y-auto">
      <section class="flex flex-col gap-1">
        <Button
          type="button" variant="ghost" size="sm"
          class="min-w-0 justify-start gap-1.5 px-1 text-[var(--color-mut)]"
          data-testid="environment-workspace-management"
          @click="openWorkspaceManagement"
        >
          <FolderCog class="size-3.5" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate text-left text-[12px] font-medium">{{ t("workspaceManagement.title") }}</span>
          <IconChevronRight class="size-3" aria-hidden="true" />
        </Button>
        <SessionChangesSection />
        <Button
          type="button" variant="ghost" size="sm"
          class="min-w-0 justify-start gap-1.5 px-1 text-[var(--color-mut)]"
          data-environment-section="trace" @click="openTrace"
        >
          <RouteIcon class="size-3.5" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate text-left font-semibold">{{ t("trace.sessionTraceRow") }}</span>
          <span class="text-[length:var(--font-size-xs)] tabular-nums">{{ t("trace.sessionTraceSummary", { turns: traceCount.turns, tools: traceCount.tools }) }}</span>
          <IconChevronRight class="size-3" aria-hidden="true" />
        </Button>
      </section>
      <TaskListSection />
      <ReferencesSection />
      <ServicesSection />
      <AgentsSection />
      <TeamDiscussionSection />
    </div>
  </aside>
</template>

<style scoped>
.docked-rail {
  color: var(--color-txt);
  background: var(--color-main-bg);
  font-size: var(--font-size-sm);
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.docked-rail.is-embedded {
  max-height: min(720px, var(--reka-popover-content-available-height, 80vh));
  background: var(--color-raise);
}

/* 条件分区直接作为滚动区子项，隐藏时一并收起内边距与分隔线。 */
.rail-scroll > :deep(section) {
  min-width: 0;
  padding: 8px 12px;
  gap: 6px;
}

.rail-scroll > :deep(section + section) {
  border-top: 1px solid var(--color-line-soft);
}
</style>
