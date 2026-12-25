<script setup lang="ts" generic="T extends string | number | boolean | undefined">
import { computed, ref } from 'vue'
import Select from './Select.vue'
import SelectContent from './SelectContent.vue'
import SelectGroup from './SelectGroup.vue'
import SelectItem from './SelectItem.vue'
import SelectTrigger from './SelectTrigger.vue'
import SelectValue from './SelectValue.vue'

defineOptions({ inheritAttrs: false })
const props = defineProps<{
  modelValue?: T
  options: ReadonlyArray<{ value: T, label: string, disabled?: boolean }>
  disabled?: boolean
  placeholder?: string
}>()
const emit = defineEmits<{ 'update:modelValue': [value: T] }>()
const trigger = ref<InstanceType<typeof SelectTrigger>>()
const dialog = ref<HTMLElement>()
// Reka reserves an empty value for the placeholder. Keep the domain value
// (root path, boolean, automatic setting or number) intact at the boundary.
const key = (value: T | undefined) => typeof value + ':' + String(value)
const selected = computed(() => props.options.find(o => Object.is(o.value, props.modelValue)))
function choose(value: unknown) {
  const option = props.options.find(o => key(o.value) === value)
  if (option && !props.disabled && !option.disabled) emit('update:modelValue', option.value)
}
function onOpen(open: boolean) {
  if (open) dialog.value = trigger.value?.$el?.closest('dialog[open]') ?? undefined
}
defineExpose({
  focus: () => trigger.value?.$el?.focus(),
  scrollIntoView: (options?: ScrollIntoViewOptions) => trigger.value?.$el?.scrollIntoView?.(options),
})
</script>

<template>
  <Select
    :model-value="selected ? key(modelValue) : ''"
    :disabled="disabled"
    @update:open="onOpen"
    @update:model-value="choose"
  >
    <SelectTrigger ref="trigger" v-bind="$attrs" class="field-select" :title="selected?.label" type="button">
      <SelectValue :placeholder="placeholder">{{ selected?.label ?? placeholder }}</SelectValue>
    </SelectTrigger>
    <SelectContent
      :portal-to="dialog"
      class="field-options"
      align="start"
      position="popper"
      :collision-padding="8"
    >
      <SelectGroup>
        <SelectItem v-for="o in options" :key="key(o.value)" :value="key(o.value)" :disabled="o.disabled" :text-value="o.label">
          <span class="truncate" :title="o.label">{{ o.label }}</span>
        </SelectItem>
      </SelectGroup>
    </SelectContent>
  </Select>
</template>

<style scoped>
.field-select {
  display: inline-flex;
  min-width: 0;
  max-width: 100%;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
  text-align: start;
}
.field-select :deep([data-slot=select-value]) {
  display: block;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.field-options {
  min-width: min(var(--reka-select-trigger-width), 90vw);
  max-width: min(max(26rem, var(--reka-select-trigger-width)), 90vw);
  max-height: min(20rem, var(--reka-select-content-available-height));
}
.field-options :deep([data-slot=select-item] > span:last-child) { min-width: 0; }
</style>
