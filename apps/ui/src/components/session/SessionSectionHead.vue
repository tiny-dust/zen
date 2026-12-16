<script setup lang="ts">
import { IconChevronDown as ChevronDown, IconInfoCircle as Info } from "@tabler/icons-vue";
import type { Component } from "vue";

import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/tag";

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
  <div class="sec-head flex min-w-0 items-center gap-1">
    <Button
      type="button" variant="ghost" size="xs"
      class="min-w-0 flex-1 justify-start gap-1.5 px-1 text-[var(--color-mut)] aria-expanded:bg-transparent"
      :aria-expanded="open" :title="hint || title"
      @click="emit('toggle')"
    >
      <component :is="icon" class="size-3.5" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate text-left text-[length:var(--font-size-sm)] font-semibold text-[var(--color-txt)]">{{ title }}</span>
      <Info v-if="hint" class="size-3.5" :aria-label="hint" role="img" />
      <Tag v-if="alertCount" size="compact" variant="destructive" class="tabular-nums">{{ alertCount }}</Tag>
      <Tag v-if="count" size="compact" variant="secondary" class="tabular-nums">{{ count }}</Tag>
      <ChevronDown class="size-3 transition-transform" :class="{ '-rotate-90': !open }" aria-hidden="true" />
    </Button>
    <slot name="actions" />
  </div>
</template>
