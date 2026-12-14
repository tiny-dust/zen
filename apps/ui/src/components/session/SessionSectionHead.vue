<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
import { IconChevronDown as ChevronDown, IconInfoCircle as Info } from "@tabler/icons-vue";
import type { Component } from "vue";

import { Button } from "@/components/ui/button";

/**
 * 会话信息卡节头：统一紧凑行盒，图标、文字与计数居中对齐。
 * hint 为可选说明文案：给一个问号图标，悬浮时以原生 tooltip 展示（图标在
 * 折叠按钮之外，避免按钮内嵌交互元素导致点击/键盘焦点串味）。
 */
defineProps<{
  icon: Component;
  title: string;
  open: boolean;
  /** 计数徽标文案（如 2/5），缺省不显示 */
  count?: string;
  /** 节说明：hover 时展示 */
  hint?: string;
}>();

const emit = defineEmits<{
  toggle: [];
}>();
</script>

<template>
  <div class="flex min-w-0 items-center gap-1">
    <Button
      variant="ghost"
      class="flex h-auto min-h-8 min-w-0 flex-1 items-center gap-2 rounded-[var(--radius-sm)] px-1 text-left text-[13px] font-medium leading-5 text-[var(--color-txt-strong)] aria-expanded:bg-transparent hover:bg-[var(--color-side-hover)] aria-expanded:hover:bg-[var(--color-side-hover)]"
      :aria-expanded="open"
      @click="emit('toggle')"
    >
      <component :is="icon" class="size-4 flex-none text-[var(--color-mut)]" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate" :title="title">{{ title }}</span>
      <Tag
        v-if="count"
        size="compact"
        variant="secondary"
        class="bg-[var(--color-sunken)] font-medium tabular-nums text-[var(--color-mut)]"
      >
        {{ count }}
      </Tag>
      <ChevronDown
        class="size-3.5 flex-none text-[var(--color-dim)] transition-transform duration-[var(--motion-fast)]"
        :class="open ? '' : '-rotate-90'"
        aria-hidden="true"
      />
    </Button>
    <!-- 说明图标：原生 title 悬浮提示，不占折叠按钮的点击区 -->
    <span
      v-if="hint"
      class="flex-none cursor-help text-[var(--color-dim)] transition-colors duration-[var(--motion-fast)] hover:text-[var(--color-mut)]"
      :title="hint"
      :aria-label="hint"
      role="img"
    >
      <Info class="size-3.5" aria-hidden="true" />
    </span>
  </div>
</template>
