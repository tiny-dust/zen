<script setup lang="ts">
import { ChevronRight, Sparkles } from "@lucide/vue";
import { IconBrain as Brain } from "@tabler/icons-vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { Loader } from "@/components/ai-elements/loader";
import { Response } from "@/components/ai-elements/response";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import ToolCallRow from "./ToolCallRow.vue";
import type { ReplyStage } from "./message-groups";
import { stageSummary, type replyProgress } from "./reply-progress";
import type { ToolPart } from "./tool-part";

const props = defineProps<{
  stage?: ReplyStage;
  progress?: ReturnType<typeof replyProgress>;
  open: boolean;
}>();
const emit = defineEmits<{ toggle: [open: boolean] }>();
const { t } = useI18n();

const summary = computed(() => (props.stage && !props.progress ? stageSummary(props.stage) : undefined));
const label = computed(() => props.progress?.headline ?? summary.value?.label);

// 二级层层展开状态：思考内容和工具调用列表默认先收起，需用户二次点击才展示大段内容
const thoughtsExpanded = ref(false);
const toolsExpanded = ref(true);

// 当阶段外层被关闭或切换时，重置内层折叠
watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) {
      thoughtsExpanded.value = false;
    }
  },
);

const tools = computed(() =>
  props.stage?.parts.filter((part): part is ToolPart => part.type === "tool") ?? [],
);

const thoughts = computed(() =>
  props.stage?.parts.filter((part): part is { type: "reasoning"; text: string; done?: boolean } => part.type === "reasoning" && !!part.text) ?? [],
);
</script>

<template>
  <Collapsible class="reply-stage" :open="open" @update:open="emit('toggle', $event)">
    <div class="stage-line">
      <component :is="stage ? CollapsibleTrigger : 'span'" class="stage-toggle" :title="label">
        <Loader v-if="progress && !progress.waiting" :size="14" class="progress-spinner shrink-0" aria-hidden="true" role="presentation" />
        <component v-else-if="summary" :is="summary.icon ?? Sparkles" class="size-3.5 shrink-0" aria-hidden="true" />
        <span v-if="progress" class="stage-title live-progress" role="status" aria-atomic="true">{{ label }}</span>
        <span v-else class="stage-title">{{ label }}</span>
        <ChevronRight v-if="stage" class="stage-arrow size-3 shrink-0" aria-hidden="true" />
      </component>
      <slot />
    </div>

    <CollapsibleContent v-if="stage" class="stage-details">
      <!-- 1. 思考内容：层层点击展开，默认先收拢隐藏长篇推理 -->
      <div v-if="thoughts.length" class="sub-collapsible-group">
        <button
          type="button"
          class="sub-stage-toggle"
          :class="{ active: thoughtsExpanded || !!progress }"
          :aria-expanded="thoughtsExpanded || !!progress"
          @click="thoughtsExpanded = !thoughtsExpanded"
        >
          <Brain class="size-3 shrink-0 text-[var(--color-dim)]" aria-hidden="true" />
          <span class="sub-stage-title">{{ t("chat.bubble.thoughts") }} ({{ thoughts.length }})</span>
          <ChevronRight
            class="sub-stage-arrow size-3 shrink-0 transition-transform duration-150"
            :class="{ 'rotate-90': thoughtsExpanded || !!progress }"
            aria-hidden="true"
          />
        </button>
        <!-- 流式输出时自动呈现，完成后走用户受控折叠 -->
        <div v-show="thoughtsExpanded || !!progress" class="thoughts-content pl-4 pt-1">
          <div v-for="(thought, idx) in thoughts" :key="'thought-' + idx" class="reasoning-dim">
            <Response :content="thought.text" :streaming="!!progress && !thought.done" />
          </div>
        </div>
      </div>

      <!-- 2. 工具调用：逐项展示或汇总收拢 -->
      <div v-if="tools.length" class="sub-collapsible-group">
        <div class="tools-content flex flex-col gap-1">
          <ToolCallRow v-for="tool in tools" :key="tool.toolCallId" compact :part="tool" />
        </div>
      </div>
    </CollapsibleContent>
  </Collapsible>
</template>

<style scoped>
.reply-stage {
  width: 100%;
  min-width: 0;
  color: var(--color-mut);
  font-size: var(--font-size-sm);
  line-height: 1.55;
}
.stage-line, .stage-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  min-height: var(--control-h-sm);
}
.stage-toggle {
  border-radius: var(--radius-xs);
  text-align: left;
  color: inherit;
}
button.stage-toggle { cursor: pointer; transition: color var(--motion-fast); }
button.stage-toggle:hover, .stage-toggle:focus-visible { color: var(--color-txt-strong); }
.stage-toggle:focus-visible { outline: 1px solid var(--ring); outline-offset: 2px; }
.stage-title { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.stage-arrow { transition: transform var(--motion-fast) var(--ease-enter); }
.stage-toggle[aria-expanded="true"] .stage-arrow { transform: rotate(90deg); }
.stage-details {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 4px 0 2px 6px;
  padding-left: 14px;
  border-left: 1px solid var(--color-line);
}

.sub-collapsible-group {
  display: flex;
  flex-direction: column;
}

.sub-stage-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 6px;
  border-radius: 4px;
  font-size: 11.5px;
  color: var(--color-dim);
  background: var(--color-side, #191d23);
  border: 1px solid var(--color-line-soft);
  cursor: pointer;
  width: fit-content;
  transition: color 0.12s ease, background 0.12s ease;
}
.sub-stage-toggle:hover {
  color: var(--color-txt-strong);
  background: var(--color-side-hover);
}
.sub-stage-toggle.active {
  color: var(--color-txt-strong);
}

.sub-stage-title {
  font-weight: 500;
}

.thoughts-content {
  border-left: 1px dashed var(--color-line-soft);
  margin-left: 8px;
  margin-top: 4px;
}

.reasoning-dim {
  overflow-wrap: anywhere;
  line-height: 1.65;
  color: var(--color-dim);
  font-size: 12px;
}

@media (prefers-reduced-motion: reduce) {
  .progress-spinner { animation: none; }
  button.stage-toggle, .stage-arrow { transition: none; }
}
</style>
