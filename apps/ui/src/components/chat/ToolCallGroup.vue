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
import { toolResultState } from "@/components/chat/tool-result";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

import type { ToolPart } from "@/components/chat/tool-part";

const props = defineProps<{ tools: ToolPart[]; fresh?: boolean }>();
const { t } = useI18n();
const chatStore = useChatStore();
const { view } = useTranscriptView(() => chatStore.sessionId);
// Separate activity segments keep their own disclosure state across streaming updates.
// A transcript preference change deliberately reapplies the selected default.
const expandedSegments = ref<Record<string, boolean>>({});
function segmentOpen(key: string): boolean {
  return expandedSegments.value[key] ?? toolsExpandedByDefault(view.value);
}
function setSegmentOpen(key: string, value: boolean): void {
  expandedSegments.value = { ...expandedSegments.value, [key]: value };
}
watch(
  () => toolsExpandedByDefault(view.value),
  () => {
    expandedSegments.value = {};
  },
);
/**
 * 委派里程碑单独成卡（不折叠），其余工具按原顺序收进折叠组。
 * 按出现顺序切段：委派前后的工具步骤各自成组，不再把委派卡整体提到最前面。
 */
type ToolSegment =
  | { kind: "delegates"; key: string; tools: ToolPart[] }
  | { kind: "steps"; key: string; tools: ToolPart[]; current: ToolPart[]; summary: ReturnType<typeof summarizeTools>; attentionStates: ReturnType<typeof summarizeTools>["states"] };

/**
 * 先按顺序切出段落，再算每组摘要（摘要依赖该组最终的工具集合）。
 * 连续的委派合并成一个扇出：共享同一个主会话核心与连线，普通工具/正文仍在原位分段。
 */
const segments = computed<ToolSegment[]>(() => {
  const list: Array<Omit<Extract<ToolSegment, { kind: "steps" }>, "summary" | "current" | "attentionStates"> | Extract<ToolSegment, { kind: "delegates" }>> = [];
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
  return list.map((segment) => {
    if (segment.kind === "delegates") return segment;
    const summary = summarizeTools(segment.tools);
    return {
      ...segment,
      current: segment.tools.filter(tool => toolResultState(tool) !== "ok"),
      summary,
      attentionStates: summary.states.filter(status => status.state !== "ok"),
    };
  });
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
      <Collapsible
        v-else
        :open="segmentOpen(segment.key)"
        class="tool-group-steps"
        @update:open="setSegmentOpen(segment.key, $event)"
      >
        <CollapsibleTrigger
          class="tool-group-trigger"
          :title="segment.summary.states.map(status => status.label).join(' · ')"
          :aria-label="
            segmentOpen(segment.key)
              ? t('chat.tool.collapseRecords', { label: segment.summary.label })
              : t('chat.tool.expandRecords', { label: segment.summary.label })
          "
        >
          <ChevronRight class="size-3.5 shrink-0" :class="{ 'rotate-90': segmentOpen(segment.key) }" aria-hidden="true" />
          <Loader2 v-if="segment.summary.active" class="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
          <FeatureIcon v-else name="tool" class="size-3.5 shrink-0" />
          <span class="tool-group-label">{{ segment.summary.label }}</span>
          <span
            v-for="status in segment.attentionStates"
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
        <div v-if="!segmentOpen(segment.key) && segment.current.length" class="tool-group-current" aria-live="polite">
          <ToolCallRow v-for="tool in segment.current" :key="tool.toolCallId" :part="tool" />
        </div>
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
  padding: 5px 0;
  color: var(--color-mut);
  text-align: left;
  font-size: 12px;
  line-height: 1.6;
  cursor: pointer;
}

.tool-group-trigger:hover,
.tool-group-trigger:focus-visible {
  color: var(--color-txt-strong);
}

.tool-group-trigger:focus-visible {
  border-radius: var(--radius-xs);
  background: var(--color-menu-hover);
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
  gap: 5px;
  margin-top: 5px;
  margin-left: 7px;
  padding: 3px 0 3px 13px;
  border-left: 1px solid var(--color-line-soft);
}

.tool-group-current {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 5px;
  margin-left: 7px;
  padding: 3px 0 3px 13px;
  border-left: 1px solid var(--color-line-soft);
}
</style>
