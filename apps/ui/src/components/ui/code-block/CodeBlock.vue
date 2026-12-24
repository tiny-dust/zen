<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "@/lib/utils";

const props = withDefaults(defineProps<{
  variant?: "default" | "destructive";
  size?: "default" | "sm";
  class?: HTMLAttributes["class"];
}>(), { variant: "default", size: "default" });
</script>

<template>
  <div
    data-slot="code-block"
    :data-variant="variant"
    :data-size="size"
    :class="cn('relative flex min-w-0 max-w-full flex-col overflow-hidden rounded-lg', props.class)"
  >
    <slot />
  </div>
</template>

<style scoped>
[data-slot="code-block"] {
  background: var(--color-code-bg, var(--bubble));
  color: var(--color-code-fg, var(--ink));
  border: 1px solid var(--color-line);
  font-size: 13px;
}
[data-slot="code-block"][data-size="sm"] {
  font-size: 12px;
}
[data-slot="code-block"][data-variant="destructive"] {
  border-color: var(--color-danger-fg, var(--danger));
}
</style>
