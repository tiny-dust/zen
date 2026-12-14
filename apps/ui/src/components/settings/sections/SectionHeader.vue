<script setup lang="ts">
import type { Component } from "vue";

/**
 * 设置页小节标题：图标 + 标题 + 说明 + 可选右侧操作。
 * Agent / 记忆这类「多小节并列」的页面靠统一头部建立层级，避免标题与正文平铺。
 */
defineProps<{
  icon: Component;
  title: string;
  desc?: string;
}>();
</script>

<template>
  <div class="flex flex-wrap items-start gap-3">
    <span
      class="flex size-6 flex-none items-center justify-center text-[var(--color-accent)]"
      aria-hidden="true"
    >
      <component :is="icon" :size="19" />
    </span>
    <div class="flex min-w-0 flex-[1_1_180px] flex-col gap-1 [overflow-wrap:anywhere]">
      <h3 class="m-0 text-[15px] leading-6 font-semibold text-[var(--color-txt-strong)]">{{ title }}</h3>
      <p v-if="desc" class="m-0 text-[13px] leading-relaxed text-[var(--color-mut)]">{{ desc }}</p>
    </div>
    <div v-if="$slots.actions" class="flex max-w-full flex-wrap items-center gap-2">
      <slot name="actions" />
    </div>
  </div>
</template>
