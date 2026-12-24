<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "@/lib/utils";

const props = defineProps<{ class?: HTMLAttributes["class"] }>();
</script>

<template>
  <div
    data-slot="code-block-header"
    :class="cn('flex min-w-0 shrink-0 items-center gap-2 px-3 py-1 text-xs text-[var(--color-mut)] select-none', props.class)"
  >
    <slot />
  </div>
</template>
