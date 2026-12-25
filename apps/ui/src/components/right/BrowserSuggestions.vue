<script setup lang="ts">
import type { BrowserHistoryItem } from "@vela/shared";

import { Button } from "@/components/ui/button";

/**
 * 浏览历史联想列表：地址栏（BrowserPanel）与工具起始页（PanelHome）共用。
 * attached=true 时贴在输入框下方（地址栏样式），false 时作为独立浮层。
 */
withDefaults(
  defineProps<{
    suggestions: BrowserHistoryItem[];
    activeIndex?: number;
    attached?: boolean;
  }>(),
  { activeIndex: -1, attached: true },
);

const emit = defineEmits<{ pick: [url: string] }>();
</script>

<template>
  <div
    data-browser-suggestions
    role="listbox"
    class="absolute top-full right-0 left-0 z-[var(--z-popup)] max-h-48 overflow-auto border border-[var(--color-line)] bg-[var(--color-raise)] py-1 shadow-[var(--shadow-menu)]"
    :class="attached ? 'rounded-b-[var(--radius-sm)]' : 'mt-1.5 rounded-[var(--radius-sm)]'"
  >
    <Button
      v-for="(item, index) in suggestions"
      :key="item.url"
      variant="ghost"
      role="option"
      :aria-selected="index === activeIndex"
      class="flex h-auto w-full flex-col items-start justify-start gap-0.5 rounded-none px-2.5 py-1.5 text-left font-normal"
      :class="
        index === activeIndex
          ? 'bg-[var(--color-menu-active)] hover:bg-[var(--color-menu-active)] dark:hover:bg-[var(--color-menu-active)]'
          : 'hover:bg-[var(--color-menu-hover)] dark:hover:bg-[var(--color-menu-hover)]'
      "
      @mousedown.prevent
      @click="emit('pick', item.url)"
    >
      <span class="max-w-full truncate text-[12px] text-[var(--color-txt-strong)]">{{
        item.title || item.url
      }}</span>
      <span
        class="max-w-full truncate font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-dim)]"
        >{{ item.url }}</span
      >
    </Button>
  </div>
</template>
