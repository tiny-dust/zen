<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "@/lib/utils";

const props = defineProps<{ class?: HTMLAttributes["class"] }>();
</script>

<template>
  <div data-slot="code-block-actions" :class="cn('flex shrink-0 items-center gap-1', props.class)">
    <slot />
  </div>
</template>

<style scoped>
/* Markdown resets margins, including auto margins from utility layers. */
[data-slot="code-block-actions"] { margin-inline-start: auto; }
</style>
