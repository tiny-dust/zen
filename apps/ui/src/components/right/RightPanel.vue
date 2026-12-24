<script setup lang="ts">
import { storeToRefs } from "pinia";
import { useI18n } from "vue-i18n";

import AgentsPanel from "@/components/right/AgentsPanel.vue";
import BrowserPanel from "@/components/right/BrowserPanel.vue";
import ErrorsPanel from "@/components/right/ErrorsPanel.vue";
import ExternalSessionsPanel from "@/components/right/ExternalSessionsPanel.vue";
import FilePanel from "@/components/right/FilePanel.vue";
import GitPanel from "@/components/right/GitPanel.vue";
import PanelHome from "@/components/right/PanelHome.vue";
import PluginPanel from "@/components/right/PluginPanel.vue";
import RightTerminalsPanel from "@/components/right/RightTerminalsPanel.vue";
import ServicesPanel from "@/components/right/ServicesPanel.vue";
import SideChatPanel from "@/components/right/SideChatPanel.vue";
import TeamDiscussionPanel from "@/components/right/TeamDiscussionPanel.vue";
import SkillPanel from "@/components/right/SkillPanel.vue";
import TraceWorkbench from "@/components/trace/TraceWorkbench.vue";
import WorkspaceManagementPanel from "@/components/workspace/WorkspaceManagementPanel.vue";
import WorkflowPanel from "@/components/workflow/WorkflowDialog.vue";
import { useChatStore } from "@/stores/chat";
import { sideChatRecordId, useRightPanelStore } from "@/stores/right-panel";

/**
 * 右侧面板本体（对齐 nomi）：标签条在顶栏右段（RightPanelTabs），
 * 这里只按当前标签渲染内容，与中央区共享同一个圆角工作区。
 */
const { t } = useI18n();
const rightPanel = useRightPanelStore();
const chatStore = useChatStore();
const { activeId, activeTab } = storeToRefs(rightPanel);

</script>

<template>
  <!--
    w-full 不能省：面板宽度由外层分栏给定，aside 若按内容宽度排，
    轨迹面板这类「子项全可收缩」的内容会把整栏压到 0 宽，看起来就是一片空白
  -->
  <aside class="inspector flex h-full w-full min-w-0 flex-col overflow-hidden" :aria-label="t('panels.panelAria')">
    <div
      class="inspector-content flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      :data-tool="activeTab?.kind"
      role="tabpanel"
      :id="`panel-content-${activeId}`"
      :aria-labelledby="`panel-tab-${activeId}`"
      tabindex="0"
    >
      <div v-show="activeTab?.kind === 'browser'" class="flex min-h-0 min-w-0 flex-1 flex-col">
        <BrowserPanel />
      </div>
      <template v-if="activeTab?.kind !== 'browser'">
      <FilePanel v-if="activeTab?.kind === 'files'" />
      <PanelHome v-else-if="activeTab?.kind === 'home'" />
      <GitPanel v-else-if="activeTab?.kind === 'git'" />
      <AgentsPanel v-else-if="activeTab?.kind === 'agents'" />
      <RightTerminalsPanel v-else-if="activeTab?.kind === 'terminals'" />
      <ServicesPanel v-else-if="activeTab?.kind === 'services'" />
      <WorkspaceManagementPanel v-else-if="activeTab?.kind === 'workspace'" :key="rightPanel.workspaceScope" :workspace-id="rightPanel.workspaceTargetId || chatStore.sessionWorkspaceId || ''" />
      <SkillPanel v-else-if="activeTab?.kind === 'skill'" />
      <ErrorsPanel v-else-if="activeTab?.kind === 'errors'" />
      <ExternalSessionsPanel v-else-if="activeTab?.kind === 'external'" />
      <TraceWorkbench v-else-if="activeTab?.kind === 'trace'" />
      <TeamDiscussionPanel v-else-if="activeTab?.kind === 'discussion'" />
      <SideChatPanel
        v-else-if="activeTab?.kind === 'side-chat'"
        :key="activeTab.id"
        :chat-id="sideChatRecordId(activeTab.id)"
      />
      <PluginPanel
        v-else-if="activeTab?.kind?.startsWith('plugin:')"
        :key="activeTab.kind"
        :panel-id="activeTab.kind.slice('plugin:'.length)"
      />
      </template>
      <WorkflowPanel v-show="activeTab?.kind === 'workflow'" :active="activeTab?.kind === 'workflow'" />
    </div>
  </aside>
</template>
