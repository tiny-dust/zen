<script setup lang="ts">
import { IconRoute as RouteIcon, IconChevronRight } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import AgentsSection from "@/components/session/AgentsSection.vue";
import EnvInfoSection from "@/components/session/EnvInfoSection.vue";
import ReferencesSection from "@/components/session/ReferencesSection.vue";
import SessionChangesSection from "@/components/session/SessionChangesSection.vue";
import ServicesSection from "@/components/session/ServicesSection.vue";
import TaskListSection from "@/components/session/TaskListSection.vue";
import TeamDiscussionSection from "@/components/session/TeamDiscussionSection.vue";
import { Button } from "@/components/ui/button";
import WorkspaceContext from "@/components/workspace/WorkspaceContext.vue";
import { countSessionTrace } from "@/lib/trace/document";
import { useChatStore } from "@/stores/chat";
import { useRightPanelStore } from "@/stores/right-panel";
import { useLayoutStore } from "@/stores/layout";
import { useSessionWorktreeStore } from "@/stores/session-worktree";
import { useWorkspaceStore } from "@/stores/workspace";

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
const workspaces = useWorkspaceStore();
const worktrees = useSessionWorktreeStore();
const workspace = computed(() => workspaces.groups.find(group => group.id === chatStore.sessionWorkspaceId && group.kind !== "common"));
const executionPath = computed(() => worktrees.cwd(chatStore.sessionId, workspace.value?.path ?? undefined));

const traceCount = computed(() => countSessionTrace(messages.value));

function openTrace() {
  rightPanel.ensureTab("trace");
  useLayoutStore().infoOpen = false;
}

</script>

<template>
  <aside
    class="environment flex min-h-0 min-w-0 flex-col"
    :class="{ 'h-full overflow-hidden': !embedded }"
    :aria-label="t('shell.sessionInfo')"
    data-select-text
  >
    <WorkspaceContext
      v-if="workspace"
      class="shrink-0 border-b border-[var(--color-line)] px-4 py-3"
      :name="workspace.name"
      :path="executionPath"
    />
    <div class="environment-sections" :class="{ 'min-h-0 flex-1 overflow-y-auto': !embedded }">
      <SessionChangesSection />
      <section class="flex min-w-0 flex-col" data-environment-section="trace">
        <Button
          variant="ghost"
          class="h-8 w-full justify-start gap-2 rounded-[var(--radius-sm)] px-1 text-[13px] font-medium leading-5 text-[var(--color-txt-strong)] hover:bg-[var(--color-side-hover)]"
          @click="openTrace"
        >
          <RouteIcon class="size-4 shrink-0 text-[var(--color-mut)]" aria-hidden="true" />
          <span class="shrink-0">{{ t("trace.sessionTraceRow") }}</span>
          <span class="min-w-0 flex-1 truncate text-end text-[12px] font-normal tabular-nums text-[var(--color-mut)]">
            {{ t("trace.sessionTraceSummary", { turns: traceCount.turns, tools: traceCount.tools }) }}
          </span>
          <IconChevronRight class="size-3.5 shrink-0 text-[var(--color-dim)]" aria-hidden="true" />
        </Button>
      </section>
      <TaskListSection data-environment-section="tasks" />
      <ReferencesSection data-environment-section="references" />
      <ServicesSection />
      <AgentsSection />
      <TeamDiscussionSection />
    </div>
    <EnvInfoSection />
  </aside>
</template>

<style scoped>
.environment { container: environment / inline-size; }
.environment-sections { padding-inline: 12px; scrollbar-width: thin; }
.environment-sections > section { padding-block: 10px; }
.environment-sections > section + section { border-top: 1px solid var(--color-line-soft); }
</style>
