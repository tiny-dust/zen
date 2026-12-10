<script lang="ts">
/** token 缩写：166.1K / 1.0M→1M / 22.4M（小于 1K 直接显示整数；整数倍不带 .0） */
export function formatTokens(value: number): string {
  if (value < 1000) {
    return String(value);
  }
  if (value < 1_000_000) {
    return `${Math.round((value / 1000) * 10) / 10}K`;
  }
  return `${Math.round((value / 1_000_000) * 10) / 10}M`;
}
</script>

<script setup lang="ts">
import { IconGitBranch as GitBranch } from "@tabler/icons-vue";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/tag";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useChatStore } from "@/stores/chat";
import { useGitStore } from "@/stores/git";

/** /context 打开可键盘操作的上下文详情，不占用输入工具栏。 */
const emit = defineEmits<{ closed: [] }>();

const { t } = useI18n();
const chatStore = useChatStore();
const gitStore = useGitStore();

const open = ref(false);

const usage = computed(() => chatStore.contextUsage ?? 0);
const usageHigh = computed(() => usage.value >= 80);

/** 展示用输入 tokens：真实 usage 优先，未上报时用本地估算 */
const inputTokens = computed(
  () => chatStore.lastInputTokens ?? chatStore.estimatedInputTokens ?? 0,
);
const windowTokens = computed(() => Math.round(chatStore.contextWindowTokens ?? 0));
const cacheHit = computed(() => chatStore.cacheHitRate);
const sessionTokens = computed(() => chatStore.sessionTotalTokens);
const branch = computed(() => gitStore.branch);

/** 压缩重点保留的预置选项：id 稳定（i18n 换语言不影响选中判断），标签进 compressFocus */
const focusOptions = computed(() => [
  { id: "code", label: t("chat.context.focus.code") },
  { id: "goal", label: t("chat.context.focus.goal") },
  { id: "errors", label: t("chat.context.focus.errors") },
  { id: "files", label: t("chat.context.focus.files") },
  { id: "decisions", label: t("chat.context.focus.decisions") },
  { id: "recent", label: t("chat.context.focus.recent") },
]);

/** 选项选中判定 = 标签出现在 compressFocus 文本里（单一数据源，无并行状态） */
function isFocusSelected(label: string): boolean {
  return chatStore.compressFocus.includes(label);
}

/** 点选项：选中→从文本摘除该标签；未选中→追加（用顿号分隔，与中文输入习惯一致） */
function toggleFocus(label: string): void {
  const focus = chatStore.compressFocus;
  if (isFocusSelected(label)) {
    const next = focus
      .split(/[,，、;；]/)
      .map((part) => part.trim())
      .filter((part) => part && part !== label)
      .join("、");
    chatStore.compressFocus = next;
    return;
  }
  const trimmed = focus.replace(/[,，、;；\s]+$/, "");
  chatStore.compressFocus = trimmed ? `${trimmed}、${label}` : label;
}

function restoreFocus(event: Event) {
  event.preventDefault();
  emit("closed");
}

onMounted(() => {
  gitStore.startStatusWatch();
});
onBeforeUnmount(() => {
  gitStore.stopStatusWatch();
});

/** 供斜杠命令 /context 打开详情。 */
defineExpose({
  openPanel: () => {
    open.value = true;
  },
});
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[min(80vh,560px)] overflow-y-auto gap-0 sm:max-w-[360px]" @close-auto-focus="restoreFocus">
      <DialogDescription class="sr-only">{{ t("chat.context.compressHint") }}</DialogDescription>
      <!-- 标题行：本轮上下文 + 用量% -->
      <div class="flex items-center justify-between gap-2 pr-6">
        <DialogTitle class="text-[14px] font-medium text-[var(--color-txt)]">
          {{ t("chat.context.panelTitle") }}
        </DialogTitle>
        <span
          class="font-[family-name:var(--font-mono)] text-[12px]"
          :class="usageHigh ? 'text-[var(--color-err)]' : 'text-[var(--color-mut)]'"
        >
          {{ usage }}%
        </span>
      </div>
      <!-- 灰色用量进度条 -->
      <div class="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--color-menu-hover)]">
        <div
          class="h-full rounded-full transition-[width] duration-300"
          :class="usageHigh ? 'bg-[var(--color-err)]' : 'bg-[var(--color-mut)]'"
          :style="{ width: `${Math.min(100, usage)}%` }"
        />
      </div>

      <!-- tokens / 缓存命中 -->
      <div class="mt-2.5 flex items-center justify-between gap-2 text-[12px]">
        <span class="font-[family-name:var(--font-mono)] text-[var(--color-txt)]">
          {{ formatTokens(inputTokens) }} / {{ windowTokens > 0 ? formatTokens(windowTokens) : "—" }}
        </span>
        <span
          v-if="cacheHit != null"
          class="font-[family-name:var(--font-mono)] text-[var(--color-mut)]"
          :title="t('chat.context.cacheHitTitle')"
        >
          {{ t("chat.context.cacheHit", { rate: cacheHit }) }}
        </span>
        <span
          v-else
          class="text-[var(--color-dim)]"
          :title="t('chat.context.cacheHitNoneTitle')"
        >
          {{ t("chat.context.cacheHitNone") }}
        </span>
      </div>
      <!-- 会话累计消耗 -->
      <div class="mt-1 text-[12px] text-[var(--color-mut)]">
        <template v-if="sessionTokens > 0">
          {{ t("chat.context.sessionTotal", { tokens: formatTokens(sessionTokens) }) }}
        </template>
        <template v-else>{{ t("chat.context.sessionTotalZero") }}</template>
      </div>

      <!-- 压缩时重点保留 -->
      <div class="mt-3 border-t border-[var(--color-line-soft)] pt-2.5">
        <div class="text-[12px] font-medium text-[var(--color-txt)]">
          {{ t("chat.context.compressTitle") }}
        </div>
        <div class="mt-1.5 flex flex-wrap gap-1.5">
          <Tag
            v-for="option in focusOptions"
            :key="option.id"
            as="button"
            variant="outline"
            size="compact"
            :class="
              isFocusSelected(option.label)
                ? 'border-[var(--color-accent)] bg-[var(--color-accent)]/10 text-[var(--color-accent)]'
                : 'border-[var(--color-line-strong)] text-[var(--color-mut)] hover:border-[var(--color-line-strong)] hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt)]'
            "
            :aria-pressed="isFocusSelected(option.label)"
            @click="toggleFocus(option.label)"
          >
            {{ option.label }}
          </Tag>
        </div>
        <Input
          v-model="chatStore.compressFocus"
          variant="ghost"
          class="mt-2 h-7 px-2 text-[12px] text-[var(--color-txt)] placeholder:text-[var(--color-mut)]"
          :placeholder="t('chat.context.focus.customPlaceholder')"
          :title="t('shell.compressFocusTitle')"
        />
        <div class="mt-1 text-[11px] leading-4 text-[var(--color-dim)]">
          {{ t("chat.context.compressHint") }}
        </div>
      </div>

      <!-- 底部：分支 + 绿色用量条 -->
      <div class="mt-3 flex items-center justify-between gap-2 border-t border-[var(--color-line-soft)] pt-2.5">
        <span
          class="flex min-w-0 items-center gap-1.5 font-[family-name:var(--font-mono)] text-[12px] text-[var(--color-mut)]"
          :title="branch || t('shell.noPullRequest')"
        >
          <GitBranch class="size-3.5 flex-none" aria-hidden="true" />
          <span class="truncate">{{ branch || t("shell.selectBranch") }}</span>
        </span>
        <span class="flex flex-none items-center gap-1.5">
          <span class="h-1 w-14 overflow-hidden rounded-full bg-[var(--color-menu-hover)]">
            <span
              class="block h-full rounded-full bg-[var(--color-add)] transition-[width] duration-300"
              :style="{ width: `${Math.min(100, usage)}%` }"
            />
          </span>
          <span class="font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-mut)]">
            {{ usage }}%
          </span>
        </span>
      </div>
    </DialogContent>
  </Dialog>
</template>
