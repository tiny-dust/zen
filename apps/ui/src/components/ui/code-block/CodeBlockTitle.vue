<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { cn } from "@/lib/utils";

const props = defineProps<{ class?: HTMLAttributes["class"] }>();
</script>

<template>
  <div data-slot="code-block-title" :class="cn('min-w-0 truncate font-medium', props.class)">
    <slot />
  </div>
</template>
