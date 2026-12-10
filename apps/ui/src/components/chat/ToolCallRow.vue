<script setup lang="ts">
import { IconBan as Ban, IconCheck as Check, IconChevronRight as ChevronRight, IconHourglass as Hourglass, IconLoader2 as Loader2, IconPlayerPause as Pause, IconX as X } from "@tabler/icons-vue";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";

import StatusBadge from "@/components/agent/StatusBadge.vue";
import { toolDisplay, toolStateLabel, toolStatusLine } from "@/components/chat/tool-part";
import ToolResultView from "@/components/chat/ToolResultView.vue";
import { toolFileDiff } from "@/components/chat/tool-file-diff";
import { codeLines, toolResult, toolResultState } from "@/components/chat/tool-result";
import FileLabel from "@/components/files/FileLabel.vue";
import { resolveFileRefPath } from "@/components/files/file-ref";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useSessionRoot } from "@/composables/useSessionRoot";
import { useRightPanelStore } from "@/stores/right-panel";

import type { ToolPart } from "@/components/chat/tool-part";

const props = defineProps<{ part: ToolPart }>();

const { t } = useI18n();
const rightPanel = useRightPanelStore();
const sessionRoot = useSessionRoot();
const open = ref(false);
const display = computed(() => toolDisplay(props.part.toolName, props.part.args));
const result = computed(() => toolResult(props.part));
const state = computed(() => toolResultState(props.part));
const preparing = computed(() => props.part.state === "input-streaming");
const awaitingApproval = computed(() => props.part.state === "awaiting-approval");
const running = computed(() => props.part.state === "running");
const hasDetails = computed(() => result.value !== null);
const statusLabel = computed(() => toolStateLabel(state.value, props.part.percent));
/** 状态语义映射：执行/准备=思考色，等审批=警示色，完成=成功色，失败/拒绝=危险色 */
const statusTone = computed(() => {
  if (preparing.value || running.value) return "thinking" as const;
  if (awaitingApproval.value) return "approval" as const;
  if (state.value === "ok") return "success" as const;
  if (state.value === "error" || state.value === "denied") return "danger" as const;
  return "idle" as const;
});
const statusText = computed(() => toolStatusLine({ ...props.part, state: state.value }));
const failureText = computed(() =>
  ["error", "denied", "cancelled", "interrupted"].includes(state.value)
    ? statusText.value.slice(0, 300)
    : "",
);
const readRange = computed(() => {
  if (props.part.toolName !== "readFile" || result.value?.kind !== "code") return "";
  const count = codeLines(result.value.text).length;
  return count ? (count === 1 ? "L1" : `L1-L${count}`) : t("chat.tool.emptyFile");
});
// 悬浮展示完整路径：相对引用按工作区根绝对化
const targetTitle = computed(() => {
  const text = display.value.target?.text;
  return text && sessionRoot.value ? resolveFileRefPath(text, sessionRoot.value) : text;
});

function revealFile() {
  const target = display.value.target;
  if ((target?.kind !== "file" && target?.kind !== "dir") || !target.text) {
    return;
  }
  // 写/改文件带 diff 时定位到首个改动行（点击瞬间才算，避免每次渲染都做一次 diff）
  const current = result.value;
  const line = target.kind === "file" && current?.kind === "diff"
    ? toolFileDiff(current.before, current.after).firstChangedLine
    : null;
  rightPanel.revealFile(line ? `${target.text}#L${line}` : target.text);
}
</script>

<template>
  <Collapsible v-model:open="open" class="tool-row-wrap">
    <div class="tool-row" :data-state="state">
      <CollapsibleTrigger
        class="tool-action"
        :disabled="!hasDetails"
        :aria-label="display.label + (hasDetails ? (open ? t('chat.tool.collapseResult') : t('chat.tool.viewResult')) : '')"
      >
        <ChevronRight v-if="hasDetails" class="size-3 shrink-0" :class="{ 'rotate-90': open }" aria-hidden="true" />
        <component :is="display.icon" class="size-3.5 shrink-0" aria-hidden="true" />
        <span>{{ display.label }}</span>
      </CollapsibleTrigger>

      <Button
        v-if="(display.target?.kind === 'file' || display.target?.kind === 'dir') && display.target.text"
        variant="link"
        class="tool-file-target"
        :title="targetTitle"
        @click="revealFile"
      >
        <FileLabel
          :path="display.target.text"
          :name="display.target.text"
          :kind="display.target.kind === 'dir' ? 'directory' : 'file'"
          variant="link"
          class="tool-file-path"
          :root="sessionRoot"
        />
      </Button>
      <span v-else-if="display.target?.text && part.toolName !== 'runTerminal'" class="tool-target" :title="display.target.text">
        {{ display.target.text }}
      </span>

      <span v-if="readRange" class="tool-range">{{ readRange }}</span>
      <span v-if="(preparing || running || awaitingApproval) && part.message" class="tool-progress" :title="part.message">
        {{ part.message }}
      </span>
      <StatusBadge
        :status="statusTone"
        :label="statusLabel"
        :title="statusText"
        class="flex-none border-transparent bg-transparent"
        :class="statusTone === 'danger' ? 'text-[var(--color-err)]' : state === 'ok' ? 'text-[var(--color-dim)]' : ''"
      >
        <Loader2 v-if="preparing || running" class="animate-spin" aria-hidden="true" />
        <Hourglass v-else-if="awaitingApproval" aria-hidden="true" />
        <Check v-else-if="state === 'ok'" aria-hidden="true" />
        <Ban v-else-if="state === 'denied'" aria-hidden="true" />
        <Pause v-else-if="state === 'cancelled' || state === 'interrupted'" aria-hidden="true" />
        <X v-else aria-hidden="true" />
      </StatusBadge>
    </div>

    <p v-if="failureText" class="tool-failure" :data-state="state" :title="failureText">{{ failureText }}</p>

    <CollapsibleContent v-if="result">
      <ToolResultView :result="result" />
    </CollapsibleContent>
  </Collapsible>
</template>

<style scoped>
.tool-row-wrap {
  width: 100%;
  min-width: 0;
  max-width: 100%;
}

/* 单行排布：路径按可分配宽度截断（悬浮看全路径），状态徽标始终留在同一行，
   不再因为列窄把「完成 / 失败」挤到下一行 */
.tool-row {
  display: flex;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  flex-wrap: nowrap;
  align-items: center;
  gap: 4px 6px;
  padding: 3px 0;
  font-size: 12px;
  line-height: 1.5;
}

.tool-action {
  display: inline-flex;
  flex: 0 1 auto;
  align-items: center;
  min-width: 0;
  max-width: 100%;
  gap: 5px;
  padding: 0;
  text-align: left;
  color: var(--color-mut);
  cursor: pointer;
}

.tool-action span {
  min-width: 0;
  overflow-wrap: anywhere;
}

.tool-action:hover {
  color: var(--color-txt-strong);
}

.tool-action:disabled {
  cursor: default;
}

.tool-file-target {
  height: auto;
  min-width: 0;
  max-width: 100%;
  flex: 0 1 auto;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  font-size: inherit;
  font-weight: inherit;
  text-decoration: none;
}

.tool-file-path {
  max-width: min(640px, 100%);
  overflow: hidden;
  color: var(--color-mut);
  font-family: var(--font-mono);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tool-target {
  max-width: min(320px, 100%);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-mut);
  font-size: 11px;
}

.tool-range {
  color: var(--color-dim);
  font-family: var(--font-mono);
  font-size: 11px;
}

.tool-progress {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-dim);
}

.tool-failure {
  margin: 0 0 4px;
  max-width: 100%;
  overflow-wrap: anywhere;
  color: var(--color-mut);
  font-size: 12px;
  line-height: 1.6;
}

.tool-failure[data-state="error"],
.tool-failure[data-state="denied"] {
  color: var(--color-err);
}
</style>
