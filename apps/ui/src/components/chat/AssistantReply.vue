<script setup lang="ts">
import { ArrowDown, ChevronRight, MessageCircleQuestion, Pause, Play, UserRound } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { Response } from "@/components/ai-elements/response";
import { Button } from "@/components/ui/button";
import { useChatStore } from "@/stores/chat";
import type { ChatMessage } from "@vela/shared";
import DelegationGroup from "./DelegationGroup.vue";
import ReplyArtifacts from "./ReplyArtifacts.vue";
import ReplyStage from "./ReplyStage.vue";
import { useAskNavigation } from "./ask-navigation";
import { delegateResults } from "./delegation-state";
import { replySections, summarizeTools } from "./message-groups";
import { replyProgress } from "./reply-progress";
import type { ToolPart } from "./tool-part";

const props = defineProps<{
  message?: ChatMessage;
  beforeTools?: ToolPart[];
  afterTools?: ToolPart[];
  streaming?: boolean;
}>();
const emit = defineEmits<{ review: [] }>();
const { t } = useI18n();
const chat = useChatStore();
const asks = useAskNavigation();
const open = ref(false);
const sections = computed(() => replySections(props.message, props.beforeTools, props.afterTools));
const tools = computed(() => sections.value.activity.filter((part): part is ToolPart => part.type === "tool"));
const results = computed(() => delegateResults(sections.value.calls));
const summary = computed(() => summarizeTools(tools.value));
const attention = computed(() => summary.value.states.filter(item =>
  !["ok", "running", "input-streaming"].includes(item.state),
));
const pending = computed(() => new Set(props.streaming ? chat.pendingAsks?.map(item => item.askId) : []));

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60
    ? t("chat.bubble.secondsShort", { n: seconds })
    : t("chat.bubble.minutesSeconds", { m: Math.floor(seconds / 60), s: seconds % 60 });
}

const expanded = ref(new Set<string>());
const tail = computed(() => {
  const last = sections.value.timeline.at(-1);
  return last?.type === "stage" ? last : undefined;
});
const visible = computed(() => {
  // 展开时恢复原序，确保派发和问答保持在对应的阶段之间。
  if (!props.streaming) return open.value ? sections.value.timeline : sections.value.body;
  return tail.value ? sections.value.timeline.slice(0, -1) : sections.value.timeline;
});
function toggleStage(key: string, value: boolean) {
  if (value) {
    expanded.value.add(key);
    emit("review");
  } else expanded.value.delete(key);
}
watch(() => props.message?.id, () => {
  expanded.value.clear();
  open.value = false;
});
watch(() => props.streaming, active => {
  // 不打断用户正在查看的阶段。其余回复结束后默认收起。
  if (!active) open.value = expanded.value.size > 0;
});

const progress = computed(() => {
  if (!props.streaming) return;
  const last = props.message?.parts?.at(-1);
  return replyProgress(sections.value.calls, {
    paused: chat.isPaused,
    approving: !!chat.pendingApproval,
    answering: pending.value.size > 0,
    reasoning: last?.type === "reasoning" && !last.done,
    writing: last?.type === "text" ? !last.done : !last && !!props.message?.content,
  });
});
const heading = computed(() => {
  if (timing.value) return timing.value;
  if (!tools.value.length) return t("chat.bubble.thoughts");
  // 摘要只取动作名和成功次数，参数、命令、文件名与完整结果按需展开。
  if (summary.value.completed.length) {
    const actions = summary.value.completed.slice(0, 2)
      .map(([name, count]) => t("chat.bubble.actionCount", { name, count }));
    if (summary.value.completed.length > 2) actions.push(t("chat.bubble.otherActions", { count: summary.value.completed.length - 2 }));
    return actions.join(t("chat.bubble.actionSeparator"));
  }
  return t(tools.value.length === sections.value.activity.length ? "chat.bubble.toolActivity" : "chat.bubble.activity");
});
const timing = computed(() => {
  const ms = sections.value.durationMs;
  return !props.streaming && ms != null ? t("chat.bubble.elapsed", { time: duration(ms) }) : "";
});

function toggle(value: boolean) {
  open.value = value;
  if (value) emit("review");
}
</script>

<template>
  <div v-if="!streaming && sections.activity.length" class="reply-activity">
    <Button variant="bare" type="button" class="activity-toggle" :aria-expanded="open" @click="toggle(!open)">
      <span class="activity-title" :title="heading">{{ heading }}</span>
      <template v-if="!timing">
        <span v-if="tools.length && !summary.completed.length" class="activity-meta">{{ t('chat.bubble.toolCount', tools.length) }}</span>
        <span v-for="item in attention" :key="item.state" class="activity-state" :data-state="item.state">{{ item.label }}</span>
      </template>
      <ChevronRight class="activity-arrow size-3.5 shrink-0" aria-hidden="true" />
    </Button>
  </div>
  <span v-else-if="timing" class="reply-activity">{{ timing }}</span>

  <!-- 摘录可复访的实际结果，收起执行过程时也可直接打开。 -->
  <ReplyArtifacts v-if="sections.calls.length" :calls="sections.calls" />

  <template v-for="item in visible" :key="item.key">
    <ReplyStage v-if="item.type === 'stage'" :stage="item" :open="expanded.has(item.key)" @toggle="toggleStage(item.key, $event)" />
    <Response
      v-else-if="item.type === 'text'"
      :content="item.text" :streaming="!!streaming && item.streaming"
      class="md-content w-full min-w-0 max-w-full"
    />
    <DelegationGroup v-else-if="item.type === 'delegates'" :parts="item.tools" :results="results" :fresh="streaming" @review="emit('review')" />
    <ol v-else class="reply-questions" :aria-label="t('chat.ask.history')">
      <li v-for="question in item.items" :key="question.key" class="reply-question">
        <div class="question-heading">
          <MessageCircleQuestion class="size-4 shrink-0" aria-hidden="true" />
          <span>{{ question.agentName ? t("chat.ask.agentAsks", { name: question.agentName }) : t("chat.ask.title") }}</span>
        </div>
        <p>{{ question.question }}</p>
        <div class="question-answer">
          <template v-if="question.answer">
            <span class="answer-label"><UserRound class="size-3.5 shrink-0" aria-hidden="true" />{{ t("chat.ask.yourAnswer") }}</span>
            <p>{{ question.answer }}</p>
          </template>
          <template v-else-if="question.askId && pending.has(question.askId)">
            <Button variant="ghost" size="sm" class="answer-jump" type="button" @click="asks.emit(question.askId)">
              {{ t(chat.askAnswers[question.askId] ? "chat.ask.editStaged" : "chat.ask.goToAnswer") }}
              <ArrowDown class="size-3.5" aria-hidden="true" />
            </Button>
            <p v-if="chat.askAnswers[question.askId]">{{ chat.askAnswers[question.askId] }}</p>
          </template>
          <span v-else class="answer-label">{{ t("chat.ask.unanswered") }}</span>
        </div>
      </li>
    </ol>
  </template>

  <ReplyStage
    v-if="progress" :stage="tail" :progress="progress" :open="!!tail && expanded.has(tail.key)"
    @toggle="tail && toggleStage(tail.key, $event)"
  >
    <Button
      variant="ghost" size="icon-xs"
      :aria-label="t(chat.isPaused ? 'chat.bubble.resumeRun' : 'chat.bubble.pauseRun')"
      :title="t(chat.isPaused ? 'chat.resume' : 'chat.bubble.pause')"
      @click="chat.isPaused ? chat.resume() : chat.pause()"
    >
      <Play v-if="chat.isPaused" class="size-3.5" />
      <Pause v-else class="size-3.5" />
    </Button>
  </ReplyStage>
</template>

<style scoped>
.reply-activity {
  width: 100%;
  min-width: 0;
  font-size: var(--font-size-sm);
  color: var(--color-mut);
  overflow-wrap: anywhere;
}
.activity-toggle {
  display: flex;
  align-items: center;
  gap: 4px 6px;
  min-width: 0;
  max-width: 100%;
  min-height: var(--control-h-sm);
  font-variant-numeric: tabular-nums;
  flex-wrap: wrap;
  padding: 3px 0;
  border-radius: var(--radius-xs);
  color: inherit;
  text-align: left;
  transition: color var(--motion-fast);
  cursor: pointer;
}
.activity-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.activity-toggle:hover, .activity-toggle:focus-visible { color: var(--color-txt-strong); }
.activity-toggle:focus-visible { outline: 1px solid var(--ring); outline-offset: 3px; }
.activity-meta, .activity-state { font-size: var(--font-size-xs); }
.activity-toggle .activity-meta::before { content: "·"; margin-right: 6px; }
.activity-state { color: var(--agent-approval); }
.activity-state[data-state="error"], .activity-state[data-state="denied"] { color: var(--agent-danger); }
.activity-arrow { transition: transform var(--motion-fast) var(--ease-enter); }
.activity-toggle[aria-expanded="true"] .activity-arrow { transform: rotate(90deg); }
.reply-questions, .reply-question {
  margin: 0;
  padding: 0;
  width: 100%;
  min-width: 0;
  list-style: none;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
}
.reply-question {
  gap: 5px;
  padding: 12px 14px 0;
  background: var(--color-main-bg);
  border-radius: var(--radius-lg);
  border: 1px solid var(--color-line);
  overflow-wrap: anywhere;
}
.question-heading, .answer-label {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--color-mut);
  font-size: var(--font-size-xs);
}
.reply-question p {
  margin: 0;
  white-space: pre-wrap;
  color: var(--color-txt-strong);
  font-size: var(--font-size-md);
  line-height: 1.55;
}
.reply-question > p { font-weight: 500; }
.question-answer {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 5px;
  padding: 10px 14px;
  margin: 5px -14px 0;
  border-radius: 0 0 var(--radius-lg) var(--radius-lg);
  border-top: 1px solid var(--color-line-soft);
  background: var(--color-sunken);
}
.question-answer p { color: var(--color-txt); }
.answer-jump { justify-self: start; margin: -2px 0 -2px -8px; color: var(--agent-thinking); }
@media (prefers-reduced-motion: reduce) {
  .activity-arrow, .activity-toggle { transition: none; }
}
</style>
