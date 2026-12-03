<script setup lang="ts">
import { IconChevronRight as ChevronRight, IconListCheck as ListChecks, IconLoader2 as Loader2 } from "@tabler/icons-vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { useChatStore } from "@/stores/chat";
import { toolsExpandedByDefault, useTranscriptView } from "@/stores/transcript-view";

import DelegateCard from "@/components/chat/DelegateCard.vue";
import { summarizeTools } from "@/components/chat/message-groups";
import ToolCallRow from "@/components/chat/ToolCallRow.vue";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

import type { ToolPart } from "@/components/chat/tool-part";

const props = defineProps<{ tools: ToolPart[] }>();
const { t } = useI18n();
const chatStore = useChatStore();
const { view } = useTranscriptView(() => chatStore.sessionId);
// 「详细」档默认展开工具步骤；切档时同步，用户手动开合后仍以本地为准
const open = ref(toolsExpandedByDefault(view.value));
watch(
  () => toolsExpandedByDefault(view.value),
  (next) => {
    open.value = next;
  },
);
// 委派里程碑单独成卡（不折叠），其余工具仍收在同一折叠组里；两组各自保持原时间顺序
const delegateTools = computed(() => props.tools.filter((tool) => tool.toolName === "spawnAgent"));
const stepTools = computed(() => props.tools.filter((tool) => tool.toolName !== "spawnAgent"));
const summary = computed(() => summarizeTools(stepTools.value));
</script>

<template>
  <div class="tool-group">
    <DelegateCard v-for="tool in delegateTools" :key="tool.toolCallId" :part="tool" />
    <Collapsible v-if="stepTools.length" v-model:open="open" class="tool-group-steps">
      <CollapsibleTrigger
        class="tool-group-trigger"
        :aria-label="open ? t('chat.tool.collapseRecords', { label: summary.label }) : t('chat.tool.expandRecords', { label: summary.label })"
      >
        <ChevronRight class="size-3.5 shrink-0" :class="{ 'rotate-90': open }" aria-hidden="true" />
        <Loader2 v-if="summary.active" class="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
        <ListChecks v-else class="size-3.5 shrink-0" aria-hidden="true" />
        <span class="tool-group-label">{{ summary.label }}</span>
        <span v-for="status in summary.states" :key="status.state" class="tool-group-state" :data-state="status.state">
          {{ status.label }}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent class="tool-group-content">
        <ToolCallRow v-for="tool in stepTools" :key="tool.toolCallId" :part="tool" />
      </CollapsibleContent>
    </Collapsible>
  </div>
</template>

<style scoped>
.tool-group {
  display: flex;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  flex-direction: column;
  gap: 6px;
}

/* 折叠组本体不自带布局，竖排间距由 .tool-group 统一控制 */
.tool-group-steps {
  width: 100%;
  min-width: 0;
}

.tool-group-trigger {
  display: flex;
  width: fit-content;
  max-width: 100%;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 7px;
  padding: 4px 0;
  color: var(--color-mut);
  text-align: left;
  font-size: 12px;
  line-height: 1.6;
  cursor: pointer;
}

.tool-group-trigger:hover {
  color: var(--color-txt-strong);
}

.tool-group-label {
  min-width: 0;
  overflow-wrap: anywhere;
}

.tool-group-state {
  font-size: 11px;
  white-space: nowrap;
  color: var(--color-dim);
}

.tool-group-state[data-state="error"] {
  color: var(--color-err);
}

.tool-group-state[data-state="denied"],
.tool-group-state[data-state="awaiting-approval"] {
  color: var(--color-accent-2);
}

.tool-group-content {
  display: flex;
  min-width: 0;
  max-width: 100%;
  flex-direction: column;
  align-items: stretch;
  gap: 3px;
  margin-top: 4px;
  margin-left: 6px;
  padding-left: 12px;
  border-left: 1px solid var(--color-line);
}
</style>
