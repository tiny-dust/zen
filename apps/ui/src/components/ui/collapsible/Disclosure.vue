<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { IconChevronRight } from '@tabler/icons-vue'
import Collapsible from './Collapsible.vue'
import CollapsibleContent from './CollapsibleContent.vue'
import CollapsibleTrigger from './CollapsibleTrigger.vue'

withDefaults(defineProps<{
  open?: boolean
  defaultOpen?: boolean
  unmountOnHide?: boolean
  chevron?: boolean
  triggerClass?: HTMLAttributes['class']
  contentClass?: HTMLAttributes['class']
}>(), {
  open: undefined,
  defaultOpen: false,
  unmountOnHide: true,
  chevron: true,
})
defineEmits<{ 'update:open': [value: boolean] }>()
</script>

<template>
  <Collapsible
    v-slot="{ open: expanded }"
    :open="open"
    :default-open="defaultOpen"
    :unmount-on-hide="unmountOnHide"
    @update:open="$emit('update:open', $event)"
  >
    <CollapsibleTrigger class="disclosure-trigger" :class="triggerClass">
      <IconChevronRight v-if="chevron" class="disclosure-arrow" :size="14" aria-hidden="true" />
      <slot name="summary" :open="expanded" />
    </CollapsibleTrigger>
    <CollapsibleContent :class="contentClass">
      <slot :open="expanded" />
    </CollapsibleContent>
  </Collapsible>
</template>

<style scoped>
.disclosure-trigger {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 24px;
  text-align: start;
  cursor: pointer;
}
.disclosure-trigger:focus-visible {
  outline: 2px solid var(--ring, var(--accent));
  outline-offset: -2px;
  border-radius: var(--radius-sm, 5px);
}
.disclosure-arrow {
  flex: none;
}
.disclosure-trigger[aria-expanded="true"] > .disclosure-arrow {
  transform: rotate(90deg);
}
</style>
