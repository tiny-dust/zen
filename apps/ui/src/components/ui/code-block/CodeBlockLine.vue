<script setup lang="ts">
withDefaults(defineProps<{ variant?: "default" | "added" | "removed" | "highlighted" }>(), {
  variant: "default",
});
</script>

<template>
  <span data-slot="code-block-line" :class="variant === 'default' ? undefined : variant" :data-variant="variant"><slot /></span>
</template>

<style scoped>
/* Keep original +/- markers and newline characters in the slot. Generated
   line numbers are presentation only and never enter clipboard text. */
[data-slot="code-block-line"] {
  display: block;
  min-height: 1lh;
  position: relative;
  padding-inline: 13px;
}
[data-numbered] [data-slot="code-block-line"] {
  counter-increment: code-line;
  padding-inline-start: 5.5ch;
}
[data-numbered] [data-slot="code-block-line"]::before {
  content: counter(code-line);
  position: absolute;
  inset-inline-start: 5px;
  width: 3.5ch;
  text-align: right;
  user-select: none;
  color: color-mix(in srgb, currentColor 62%, transparent);
}
[data-variant="added"] {
  background: color-mix(in srgb, var(--color-add, var(--success)) 11%, transparent);
}
[data-variant="removed"] {
  background: color-mix(in srgb, var(--color-danger-fg, var(--danger)) 11%, transparent);
}
[data-variant="highlighted"] {
  background: var(--tint, var(--color-menu-active));
}
</style>
