<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
import { IconChevronDown as ChevronDown, IconInfoCircle as Info } from "@tabler/icons-vue";
import type { Component } from "vue";
import { Button } from "@/components/ui/button";

/**
 * 会话信息卡节头 (1:1 对齐 vela.html .sec-head)
 */
defineProps<{
  icon: Component;
  title: string;
  open: boolean;
  count?: string;
  alertCount?: string;
  hint?: string;
}>();

const emit = defineEmits<{
  toggle: [];
}>();
</script>

<template>
  <div class="sec-head flex min-w-0 items-center justify-between gap-1.5" @click="emit('toggle')">
    <div class="sec-head-left flex min-w-0 items-center gap-[7px]">
      <component :is="icon" class="size-[14px] flex-none text-[#96a0af]" aria-hidden="true" />
      <span class="sec-title truncate text-[12.5px] font-semibold leading-[1.35] text-[#e6eaf0]">{{ title }}</span>
      <slot name="title-extra" />
    </div>

    <div class="sec-head-right flex flex-none items-center gap-[5px]">
      <span v-if="alertCount" class="count-chip red tabular text-[10.5px] font-semibold">{{ alertCount }}</span>
      <span v-if="count" class="count-chip tabular text-[10.5px] font-semibold">{{ count }}</span>
      <ChevronDown
        class="chevron size-3 text-[#646e7d] transition-transform duration-150"
        :class="open ? '' : '-rotate-90'"
        aria-hidden="true"
      />
      <slot name="actions" />
    </div>

    <span
      v-if="hint"
      class="flex-none cursor-help text-[#969fad] hover:text-[#f0f2f6]"
      :title="hint"
      :aria-label="hint"
      role="img"
    >
      <Info class="size-3.5" aria-hidden="true" />
    </span>
  </div>
</template>

<style scoped>
.sec-head {
  cursor: pointer;
  user-select: none;
}

.count-chip {
  font-size: 10.5px;
  font-weight: 600;
  padding: 0 6px;
  height: 17px;
  line-height: 17px;
  border-radius: 99px;
  background: var(--bg-surface, #1a1e26);
  color: var(--text-secondary, #96a0af);
}

.count-chip.red {
  background: rgba(248, 113, 113, 0.12);
  color: #f87171;
}
</style>
