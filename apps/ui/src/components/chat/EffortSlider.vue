<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import { SliderRange } from "@/components/ui/slider";

import { REASONING_EFFORTS } from "@vela/shared";

import type { ReasoningEffort } from "@vela/shared";

const props = defineProps<{
  modelValue: ReasoningEffort;
  allowed?: readonly ReasoningEffort[];
  /** 小屏底栏：只显示信号条，档位文字进 title */
  compact?: boolean;
}>();

const emit = defineEmits<{
  "update:modelValue": [value: ReasoningEffort];
}>();

const { t } = useI18n();

const open = ref(false);
const rootEl = ref<HTMLElement | null>(null);

const effortOrder = REASONING_EFFORTS.map((item) => item.id);
const configuredSteps = computed(() => (props.allowed?.length ? props.allowed : effortOrder));
const steps = computed(() =>
  [...configuredSteps.value].sort((a, b) => effortOrder.indexOf(a) - effortOrder.indexOf(b)),
);

const index = computed(() => {
  const i = steps.value.indexOf(props.modelValue);
  if (i >= 0) {
    return i;
  }
  // 排序只影响显示，默认档位仍取配置列表的中间项。
  const fallback = configuredSteps.value[Math.floor(configuredSteps.value.length / 2)];
  return fallback ? steps.value.indexOf(fallback) : 0;
});

const label = computed(() => {
  const id = steps.value[index.value] ?? "off";
  return REASONING_EFFORTS.find((item) => item.id === id)?.label ?? t("chat.effort.off");
});

const sliderMax = computed(() => Math.max(steps.value.length - 1, 0));

/** 信号条动态填充：按当前档位在可选档位中的占比点亮 1–3 格（MiMo 同构） */
const filledBars = computed(() => {
  if (steps.value.length <= 1) {
    return 0;
  }
  return Math.min(3, Math.max(1, Math.ceil(((index.value + 1) / steps.value.length) * 3)));
});

function onInput(next: number) {
  const id = steps.value[next];
  if (id) {
    emit("update:modelValue", id);
  }
}

function toggle() {
  if (steps.value.length <= 1) {
    return;
  }
  open.value = !open.value;
  if (open.value) void nextTick(() => rootEl.value?.querySelector<HTMLInputElement>("input[type=range]")?.focus());
}

function onDocClick(event: MouseEvent) {
  const el = rootEl.value;
  if (el && !el.contains(event.target as Node)) {
    open.value = false;
  }
}

function leavePicker(event: FocusEvent) {
  if (event.relatedTarget instanceof Node && !rootEl.value?.contains(event.relatedTarget)) open.value = false;
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape" && open.value) {
    event.stopPropagation();
    open.value = false;
    rootEl.value?.querySelector("button")?.focus({ preventScroll: true });
  }
}

onMounted(() => {
  document.addEventListener("mousedown", onDocClick);
});

onBeforeUnmount(() => {
  document.removeEventListener("mousedown", onDocClick);
});
</script>

<template>
  <div ref="rootEl" class="relative" @keydown="onKeydown" @focusout="leavePicker">
    <Button
      variant="ghost"
      class="h-auto min-h-8 gap-1.5 px-1.5 font-normal text-[12px] md:text-[12px] text-[var(--color-txt-strong)] hover:bg-[var(--color-menu-hover)] dark:hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt-strong)] aria-expanded:bg-transparent aria-expanded:text-[var(--color-txt-strong)] disabled:cursor-not-allowed disabled:opacity-55"
      :disabled="steps.length <= 1"
      :aria-expanded="open"
      aria-haspopup="dialog"
      :aria-description="label"
      :aria-label="t('chat.effort.title')"
      :title="compact ? label : undefined"
      @click="toggle"
    >
      <span class="inline-flex h-3 items-end gap-0.5" aria-hidden="true">
        <i
          class="block h-[5px] w-[2.5px] rounded-[1px]"
          :class="filledBars >= 1 ? 'bg-[var(--color-accent)]' : 'bg-[var(--color-line-strong)]'"
        />
        <i
          class="block h-2 w-[2.5px] rounded-[1px]"
          :class="filledBars >= 2 ? 'bg-[var(--color-accent)]' : 'bg-[var(--color-line-strong)]'"
        />
        <i
          class="block h-[11px] w-[2.5px] rounded-[1px]"
          :class="filledBars >= 3 ? 'bg-[var(--color-accent)]' : 'bg-[var(--color-line-strong)]'"
        />
      </span>
      <span v-if="!compact">{{ label }}</span>
      <span v-else class="sr-only">{{ label }}</span>
    </Button>

    <div
      v-if="open"
      class="absolute bottom-[calc(100%+10px)] left-1/2 z-[var(--z-popup)] w-[220px] -translate-x-1/2 rounded-xl border border-[var(--color-line-strong)] bg-[var(--color-popover)] px-3.5 pt-3 pb-2.5 shadow-[var(--shadow-menu)]"
      role="dialog"
      :aria-label="t('chat.effort.title')"
    >
      <div class="mb-2.5 flex items-center justify-between">
        <span class="text-[12px] font-semibold text-[var(--color-txt-strong)]">{{ t("chat.effort.title") }}</span>
        <span class="text-[12px] font-semibold text-[var(--color-accent)]">{{ label }}</span>
      </div>
      <SliderRange
        :model-value="index"
        :min="0"
        :max="sliderMax"
        :step="1"
        :aria-label="t('chat.effort.title')"
        :aria-valuetext="label"
        @update:model-value="onInput"
      />
      <div class="mt-1.5 flex justify-between text-[10px] text-[var(--color-dim)]">
        <span v-for="id in steps" :key="id">
          {{ REASONING_EFFORTS.find((item) => item.id === id)?.label ?? id }}
        </span>
      </div>
    </div>
  </div>
</template>
