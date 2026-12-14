<script setup lang="ts">
import { ChevronRight, CornerDownRight, MessageCircleQuestion, Pause, Play } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { Loader } from "@/components/ai-elements/loader";
import { Response } from "@/components/ai-elements/response";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useChatStore } from "@/stores/chat";
import { getMessageRun, type ChatMessage } from "@vela/shared";
import DelegationGroup from "./DelegationGroup.vue";
import ToolCallRow from "./ToolCallRow.vue";
import { replySections, summarizeTools } from "./message-groups";
import { toolDisplay, type ToolPart } from "./tool-part";

const props = defineProps<{
  message?: ChatMessage;
  beforeTools?: ToolPart[];
  afterTools?: ToolPart[];
  streaming?: boolean;
}>();
const emit = defineEmits<{ review: [] }>();
const { t } = useI18n();
const chat = useChatStore();
const open = ref(false);
const sections = computed(() => replySections(props.message, props.beforeTools, props.afterTools));
const tools = computed(() => sections.value.activity.filter((part): part is ToolPart => part.type === "tool"));
const attention = computed(() => summarizeTools(tools.value).states.filter(item =>
  !["ok", "running", "input-streaming"].includes(item.state),
));

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60
    ? t("chat.bubble.secondsShort", { n: seconds })
    : t("chat.bubble.minutesSeconds", { m: Math.floor(seconds / 60), s: String(seconds % 60).padStart(2, "0") });
}

const elapsed = ref(0);
watch(() => props.streaming, (active, _, onCleanup) => {
  if (!active) return;
  const started = chat.runStartedAt ?? Date.now();
  const tick = () => { elapsed.value = Date.now() - started; };
  tick();
  const timer = window.setInterval(tick, 1000);
  onCleanup(() => window.clearInterval(timer));
}, { immediate: true });

const heading = computed(() => {
  if (props.streaming) {
    if (chat.isPaused) return t("chat.bubble.paused");
    const last = props.afterTools?.at(-1) ?? props.message?.parts?.at(-1) ?? props.beforeTools?.at(-1);
    if (last?.type === "tool") return toolDisplay(last.toolName, last.args).label;
    return t(last?.type === "text" ? "chat.bubble.running" : "chat.bubble.thinking");
  }
  if (!tools.value.length) return t("chat.bubble.thoughts");
  return t(tools.value.length === sections.value.activity.length ? "chat.bubble.toolActivity" : "chat.bubble.activity");
});
const timing = computed(() => {
  if (props.streaming) return duration(elapsed.value);
  const run = props.message && getMessageRun(props.message);
  if (run?.startedAt == null || run.endedAt == null || run.endedAt < run.startedAt) return "";
  return t("chat.bubble.elapsed", { time: duration(run.endedAt - run.startedAt) });
});

function toggle(value: boolean) {
  open.value = value;
  if (value) emit("review");
}
</script>

<template>
  <Collapsible
    v-if="sections.activity.length || streaming"
    class="reply-activity"
    :open="open"
    @update:open="toggle"
  >
    <div class="activity-line" :role="streaming ? 'status' : undefined">
      <Loader v-if="streaming && !chat.isPaused" :size="14" class="text-[var(--color-accent)]" aria-hidden="true" />
      <CollapsibleTrigger v-if="sections.activity.length" class="activity-toggle">
        <ChevronRight class="activity-arrow size-3.5 shrink-0" aria-hidden="true" />
        <span class="activity-title">{{ heading }}</span>
        <span v-if="timing" class="activity-meta" aria-live="off">{{ timing }}</span>
        <span v-if="tools.length" class="activity-meta">{{ t('chat.bubble.toolCount', tools.length) }}</span>
        <span v-for="item in attention" :key="item.state" class="activity-state" :data-state="item.state">{{ item.label }}</span>
      </CollapsibleTrigger>
      <span v-else>{{ heading }} <span class="activity-meta" aria-live="off">{{ timing }}</span></span>
      <Button
        v-if="streaming"
        variant="ghost" size="icon-xs"
        :aria-label="t(chat.isPaused ? 'chat.bubble.resumeRun' : 'chat.bubble.pauseRun')"
        :title="t(chat.isPaused ? 'chat.resume' : 'chat.bubble.pause')"
        @click="chat.isPaused ? chat.resume() : chat.pause()"
      >
        <Play v-if="chat.isPaused" class="size-3.5" />
        <Pause v-else class="size-3.5" />
      </Button>
    </div>
    <CollapsibleContent class="activity-content">
      <template v-for="(part, index) in sections.activity" :key="part.type === 'tool' ? part.toolCallId : 'thought-' + index">
        <ToolCallRow v-if="part.type === 'tool'" :part="part" />
        <div v-else class="reasoning-dim">
          <Response :content="part.text" :streaming="!!streaming && !part.done" />
        </div>
      </template>
    </CollapsibleContent>
  </Collapsible>

  <template v-for="item in sections.body" :key="item.key">
    <Response
      v-if="item.type === 'text'"
      :content="item.text" :streaming="!!streaming && item.streaming"
      class="md-content w-full min-w-0 max-w-full"
    />
    <DelegationGroup v-else-if="item.type === 'delegates'" :parts="item.tools" :fresh="streaming" />
    <!-- 尚待作答时由输入区的 AskUserCard 接管，同一个问题只展示一次。 -->
    <dl v-else-if="item.answer || !streaming" class="reply-question">
      <div>
        <dt>
          <MessageCircleQuestion class="size-4 shrink-0" aria-hidden="true" />
          <span>{{ item.agentName ? t("chat.ask.agentAsks", { name: item.agentName }) : t("chat.ask.title") }}</span>
        </dt>
        <dd>{{ item.question }}</dd>
      </div>
      <div class="reply-answer">
        <dt>
          <CornerDownRight class="size-4 shrink-0" aria-hidden="true" />
          <span>{{ t("chat.ask.yourAnswer") }}</span>
        </dt>
        <dd :class="{ 'no-answer': !item.answer }">{{ item.answer || t("chat.ask.unanswered") }}</dd>
      </div>
    </dl>
  </template>
</template>

<style scoped>
.reply-activity {
  width: 100%;
  min-width: 0;
  font-size: var(--font-size-sm);
  color: var(--color-mut);
  overflow-wrap: anywhere;
}
.activity-line, .activity-toggle {
  display: flex;
  align-items: center;
  gap: 4px 6px;
  min-width: 0;
  max-width: 100%;
  min-height: var(--control-h-sm);
  font-variant-numeric: tabular-nums;
}
.activity-toggle {
  padding: 4px 8px 4px 4px;
  border-radius: var(--radius-sm);
  background: var(--color-side);
  color: inherit;
  text-align: left;
  transition: color var(--motion-fast), background-color var(--motion-fast);
  cursor: pointer;
}
.activity-toggle:hover, .activity-toggle:focus-visible, .activity-toggle[aria-expanded="true"] {
  background: var(--color-menu-hover);
  color: var(--color-txt-strong);
}
.activity-toggle:focus-visible { outline: 1px solid var(--ring); outline-offset: 3px; }
.activity-title { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.activity-meta, .activity-state { flex: none; font-size: var(--font-size-xs); white-space: nowrap; }
.activity-meta::before { content: "·"; margin-right: 6px; }
.activity-state { color: var(--agent-approval); }
.activity-state[data-state="error"], .activity-state[data-state="denied"] { color: var(--agent-danger); }
.activity-arrow { transition: transform var(--motion-fast) var(--ease-enter); }
.activity-toggle[aria-expanded="true"] .activity-arrow { transform: rotate(90deg); }
.activity-content {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  margin: 8px 0 4px 10px;
  padding: 4px 0 4px 12px;
  border-left: 1px solid var(--color-line-strong);
}
.reasoning-dim { line-height: 1.6; min-width: 0; }
.reply-question {
  container-type: inline-size;
  margin: 0;
  width: 100%;
  min-width: 0;
  border-radius: var(--radius-lg);
  border: 1px solid var(--color-line);
  overflow-wrap: anywhere;
}
.reply-question > div {
  display: grid;
  grid-template-columns: minmax(96px, 22%) minmax(0, 1fr);
  align-items: baseline;
  gap: 4px 12px;
  padding: 12px;
}
.reply-answer {
  border-top: 1px solid var(--color-line-soft);
  background: var(--color-side);
  border-radius: 0 0 var(--radius-lg) var(--radius-lg);
}
.reply-question dt {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--color-mut);
  font-size: var(--font-size-xs);
}
.reply-question dd {
  margin: 0;
  white-space: pre-wrap;
  color: var(--color-txt-strong);
  font-size: var(--font-size-md);
  line-height: 1.6;
}
.reply-question .no-answer { color: var(--color-mut); font-size: var(--font-size-sm); }
@container (max-width: 440px) {
  .reply-question > div { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .activity-toggle { flex-wrap: wrap; }
}
@media (prefers-reduced-motion: reduce) {
  .activity-arrow, .activity-toggle { transition: none; }
}
</style>
