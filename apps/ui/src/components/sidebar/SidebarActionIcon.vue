<script setup lang="ts">
import { IconDots, IconLoader2, IconPin, IconPinnedOff, IconPlus, IconSearch, IconFilter } from "@tabler/icons-vue";

defineProps<{ name: "add" | "loading" | "pin" | "unpin" | "more" | "search" | "filter" }>();
const icons = { add: IconPlus, loading: IconLoader2, pin: IconPin, unpin: IconPinnedOff, more: IconDots, search: IconSearch, filter: IconFilter };
</script>

<template>
  <component
    :is="icons[name]"
    :size="16"
    :stroke-width="1.75"
    class="size-4 shrink-0"
    :class="name === 'loading' ? 'animate-spin motion-reduce:animate-none' : undefined"
    :data-sidebar-icon="name"
    aria-hidden="true"
  />
</template>
