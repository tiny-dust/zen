<script setup lang="ts">
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui'

withDefaults(defineProps<{
  min?: number
  max?: number
  step?: number
  modelValue?: number
  disabled?: boolean
  ariaLabel?: string
  ariaValuetext?: string
}>(), { min: 0, max: 100, step: 1, modelValue: 0 })
const emit = defineEmits<{ 'update:modelValue': [value: number], change: [] }>()
function update(values: number[] | undefined) {
  if (values?.length) emit('update:modelValue', values[0]!)
}
</script>

<template>
  <SliderRoot
    data-slot="slider"
    class="relative flex h-5 w-full touch-none items-center select-none data-[disabled]:opacity-50"
    :min="min" :max="max" :step="step" :disabled="disabled"
    :model-value="[modelValue]" @update:model-value="update" @value-commit="emit('change')"
  >
    <SliderTrack data-slot="slider-track" class="relative h-1.5 grow overflow-hidden rounded-full bg-muted">
      <SliderRange data-slot="slider-range" class="absolute h-full bg-primary" />
    </SliderTrack>
    <SliderThumb
      data-slot="slider-thumb" class="block size-3.5 rounded-full border border-primary bg-background shadow-sm focus-visible:border-ring"
      :aria-label="ariaLabel" :aria-valuetext="ariaValuetext"
    />
  </SliderRoot>
</template>
