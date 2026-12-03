<script setup lang="ts">
import { IconChevronRight as ChevronRight, IconLoader2 as Loader2 } from "@tabler/icons-vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { useChatStore } from "@/stores/chat";
import { toolsExpandedByDefault, useTranscriptView } from "@/stores/transcript-view";

import DelegationGroup from "@/components/chat/DelegationGroup.vue";
import FeatureIcon from "@/components/icon/FeatureIcon.vue";
import { summarizeTools } from "@/components/chat/message-groups";
import ToolCallRow from "@/components/chat/ToolCallRow.vue";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

import type { ToolPart } from "@/components/chat/tool-part";

const props = defineProps<{ tools: ToolPart[]; fresh?: boolean }>();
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
/**
 * 委派里程碑单独成卡（不折叠），其余工具按原顺序收进折叠组。
 * 按出现顺序切段：委派前后的工具步骤各自成组，不再把委派卡整体提到最前面。
 */
type ToolSegment =
  | { kind: "delegates"; key: string; tools: ToolPart[] }
  | { kind: "steps"; key: string; tools: ToolPart[]; summary: ReturnType<typeof summarizeTools> };

/**
 * 先按顺序切出段落，再算每组摘要（摘要依赖该组最终的工具集合）。
 * 连续的委派合并成一个扇出：共享同一个主会话核心与连线，普通工具/正文仍在原位分段。
 */
const segments = computed<ToolSegment[]>(() => {
  const list: Array<Omit<Extract<ToolSegment, { kind: "steps" }>, "summary"> | Extract<ToolSegment, { kind: "delegates" }>> = [];
  for (const tool of props.tools) {
    const last = list[list.length - 1];
    if (tool.toolName === "spawnAgent") {
      if (last?.kind === "delegates") {
        last.tools.push(tool);
        continue;
      }
      list.push({ kind: "delegates", key: tool.toolCallId, tools: [tool] });
      continue;
    }
    if (last?.kind === "steps") {
      last.tools.push(tool);
      continue;
    }
    list.push({ kind: "steps", key: tool.toolCallId, tools: [tool] });
  }
  return list.map((segment) =>
    segment.kind === "steps" ? { ...segment, summary: summarizeTools(segment.tools) } : segment,
  );
});
</script>

<template>
  <div class="tool-group">
    <template v-for="segment in segments" :key="segment.key">
      <DelegationGroup
        v-if="segment.kind === 'delegates'"
        :parts="segment.tools"
        :fresh="fresh"
      />
      <Collapsible v-else v-model:open="open" class="tool-group-steps">
        <CollapsibleTrigger
          class="tool-group-trigger"
          :aria-label="
            open
              ? t('chat.tool.collapseRecords', { label: segment.summary.label })
              : t('chat.tool.expandRecords', { label: segment.summary.label })
          "
        >
          <ChevronRight class="size-3.5 shrink-0" :class="{ 'rotate-90': open }" aria-hidden="true" />
          <Loader2 v-if="segment.summary.active" class="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
          <FeatureIcon v-else name="tool" class="size-3.5 shrink-0" />
          <span class="tool-group-label">{{ segment.summary.label }}</span>
          <span
            v-for="status in segment.summary.states"
            :key="status.state"
            class="tool-group-state"
            :data-state="status.state"
          >
            {{ status.label }}
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent class="tool-group-content">
          <ToolCallRow v-for="tool in segment.tools" :key="tool.toolCallId" :part="tool" />
        </CollapsibleContent>
      </Collapsible>
    </template>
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
