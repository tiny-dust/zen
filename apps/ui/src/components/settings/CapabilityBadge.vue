<script setup lang="ts">
import { computed } from "vue";

import { Tag } from "@/components/ui/tag";

const props = defineProps<{
  label: string;
  tone?: "default" | "accent";
}>();

const rootClass = computed(() =>
  props.tone === "accent"
    ? "border-[color-mix(in_srgb,var(--color-accent)_40%,transparent)] bg-[color-mix(in_srgb,var(--color-accent)_12%,transparent)] text-[var(--color-accent)]"
    : "border-[var(--color-line)] bg-[var(--color-menu-active)] text-[var(--color-txt)]",
);
</script>

<template>
  <Tag size="compact" variant="outline" :class="rootClass">{{ label }}</Tag>
</template>
