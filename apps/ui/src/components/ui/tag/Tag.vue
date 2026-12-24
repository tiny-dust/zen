<script setup lang="ts">
import { Button } from "@/components/ui/button";
import { X } from "@lucide/vue";
import { Primitive, type PrimitiveProps } from "reka-ui";
import type { HTMLAttributes } from "vue";

import { cn } from "@/lib/utils";
import { tagVariants, type TagSize, type TagVariants } from ".";

const props = withDefaults(defineProps<PrimitiveProps & {
  variant?: TagVariants["variant"];
  size?: TagSize;
  class?: HTMLAttributes["class"];
  interactive?: boolean;
  removable?: boolean;
  removeLabel?: string;
  disabled?: boolean;
}>(), {
  as: "span",
  size: "default",
  removeLabel: "移除",
});

const emit = defineEmits<{
  activate: [event: MouseEvent];
  remove: [event: MouseEvent];
}>();
</script>

<template>
  <Primitive
    :as="interactive || removable ? 'span' : as"
    :as-child="asChild"
    data-slot="tag"
    :data-size="size"
    :data-variant="variant ?? 'default'"
    :class="cn(tagVariants({ variant }), props.class)"
    :disabled="as === 'button' && !interactive && !removable ? disabled : undefined"
    :type="as === 'button' && !interactive && !removable ? 'button' : undefined"
  >
    <slot v-if="asChild" />
    <template v-else>
      <Primitive
        :as="interactive ? 'button' : 'span'"
        class="zen-tag__content"
        :type="interactive ? 'button' : undefined"
        :disabled="interactive ? disabled : undefined"
        @click="interactive && emit('activate', $event)"
      >
        <span v-if="$slots.icon" class="zen-tag__icon" aria-hidden="true"><slot name="icon" /></span>
        <span class="zen-tag__label"><slot /></span>
        <span v-if="$slots.meta" class="zen-tag__meta"><slot name="meta" /></span>
      </Primitive>
      <slot name="trailing" />
      <Button variant="bare"
        v-if="removable"
        type="button"
        class="zen-tag__remove"
        :aria-label="removeLabel"
        :disabled="disabled"
        @click.stop="emit('remove', $event)"
      ><X aria-hidden="true" /></Button>
    </template>
  </Primitive>
</template>

<style scoped>
.zen-tag {
  --tag-height: 24px;
  --tag-padding: 6px;
  --tag-font-size: 12px;
  --tag-line-height: 16px;
  --tag-icon-size: 14px;
  --tag-gap: 4px;
  display: inline-flex;
  box-sizing: border-box;
  align-items: center;
  justify-content: center;
  gap: var(--tag-gap);
  min-width: 0;
  max-width: 100%;
  min-height: var(--tag-height);
  padding: 0 var(--tag-padding);
  border-radius: var(--radius-xs);
  font-family: var(--font-sans);
  font-size: var(--tag-font-size);
  font-weight: 500;
  line-height: var(--tag-line-height);
  vertical-align: middle;
  white-space: nowrap;
}
.zen-tag[data-size="compact"] { --tag-height: 20px; }
.zen-tag[data-size="attachment"] { --tag-height: 28px; --tag-padding: 8px; }
.zen-tag__content {
  display: inline-flex;
  flex: 1 1 auto;
  min-width: 0;
  align-items: center;
  justify-content: inherit;
  gap: var(--tag-gap);
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  line-height: inherit;
  text-align: inherit;
}
button.zen-tag__content { align-self: stretch; cursor: pointer; }
.zen-tag__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 var(--tag-icon-size);
  width: var(--tag-icon-size);
  height: var(--tag-icon-size);
}
.zen-tag__icon :deep(svg), .zen-tag__icon :deep(img) {
  display: block;
  width: var(--tag-icon-size);
  height: var(--tag-icon-size);
  min-width: 0;
  min-height: 0;
  flex: none;
  margin: 0;
  object-fit: contain;
  border-radius: 0;
}
.zen-tag__label {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  line-height: var(--tag-line-height);
}
.zen-tag__meta {
  display: block;
  flex: none;
  color: var(--color-mut);
  font: inherit;
  line-height: var(--tag-line-height);
}
.zen-tag__remove {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 18px;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--color-mut);
  cursor: pointer;
}
/* A 24px target without adding visual padding to the tag. */
.zen-tag__remove::before { content: ""; position: absolute; inset: -3px; }
.zen-tag__remove :deep(svg) { display: block; width: 12px; height: 12px; }
.zen-tag__remove:hover { color: var(--color-txt); }
.zen-tag:focus-visible, .zen-tag__content:focus-visible, .zen-tag__remove:focus-visible {
  outline: none;
  background-color: var(--color-menu-hover);
}
.zen-tag:disabled, .zen-tag__content:disabled, .zen-tag__remove:disabled { cursor: default; opacity: 0.5; }
</style>
