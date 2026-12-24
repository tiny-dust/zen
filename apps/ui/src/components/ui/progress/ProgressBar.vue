<script setup lang="ts">
import { computed, type HTMLAttributes } from "vue";
import { reactiveOmit } from "@vueuse/core";
import { ProgressIndicator, ProgressRoot, type ProgressRootProps } from "reka-ui";
import { cn } from "@/lib/utils";

// The reka-nova example assumes percentages. Downloads report bytes or
// an unknown total, so keep the ARIA range in its original units.
const props = withDefaults(defineProps<ProgressRootProps & { class?: HTMLAttributes["class"] }>(), {
  modelValue: 0,
  max: 100,
});
const delegated = reactiveOmit(props, "class");
const width = computed(() =>
  props.modelValue == null ? "32%" : Math.min(100, Math.max(0, (props.modelValue / props.max) * 100)) + "%",
);
</script>
<template>
  <ProgressRoot
    data-slot="progress"
    v-bind="delegated"
    :class="cn('flex h-1 w-full overflow-hidden rounded-full', props.class)"
  >
    <ProgressIndicator data-slot="progress-indicator" :style="{ width }" />
  </ProgressRoot>
</template>
<style scoped>
[data-slot="progress"] {
  background: var(--color-line);
}
[data-slot="progress-indicator"] {
  background: var(--color-accent, var(--accent));
}
@media (prefers-reduced-motion: no-preference) {
  [data-slot="progress-indicator"][data-state="indeterminate"] {
    animation: pending 1.4s ease-in-out infinite alternate;
  }
}
@keyframes pending {
  to {
    transform: translateX(210%);
  }
}
</style>
