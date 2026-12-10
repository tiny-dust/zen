<script setup lang="ts">
import { onBeforeUnmount, ref } from "vue";

const props = defineProps<{
  axis: "x" | "y";
  value: number;
  min: number;
  max: number;
  label: string;
  /** Right and bottom panels grow against the pointer/arrow direction. */
  reverse?: boolean;
}>();
const emit = defineEmits<{ resize: [delta: number] }>();
const dragging = ref(false);
let pointer: { id: number; coordinate: number; element: HTMLElement; selection: string } | null = null;

function finish(event?: PointerEvent) {
  if (!pointer || (event && event.pointerId !== pointer.id)) return;
  const current = pointer;
  pointer = null;
  dragging.value = false;
  document.documentElement.style.userSelect = current.selection;
  try {
    if (current.element.hasPointerCapture?.(current.id)) current.element.releasePointerCapture(current.id);
  } catch {
    // Capture may already have been released by the browser during cancel/unmount.
  }
}

function start(event: PointerEvent) {
  if (pointer || event.button !== 0 || event.isPrimary === false) return;
  const element = event.currentTarget;
  if (!(element instanceof HTMLElement)) return;
  event.preventDefault();
  element.focus({ preventScroll: true });
  pointer = { id: event.pointerId, coordinate: props.axis === "x" ? event.clientX : event.clientY, element, selection: document.documentElement.style.userSelect };
  document.documentElement.style.userSelect = "none";
  dragging.value = true;
  try {
    element.setPointerCapture?.(event.pointerId);
  } catch {
    finish();
  }
}

function move(event: PointerEvent) {
  if (!pointer || event.pointerId !== pointer.id) return;
  const coordinate = props.axis === "x" ? event.clientX : event.clientY;
  const delta = coordinate - pointer.coordinate;
  pointer.coordinate = coordinate;
  if (delta) emit("resize", props.reverse ? -delta : delta);
}

function keydown(event: KeyboardEvent) {
  const previous = props.axis === "x" ? "ArrowLeft" : "ArrowUp";
  const next = props.axis === "x" ? "ArrowRight" : "ArrowDown";
  let delta: number;
  if (event.key === "Home") delta = props.min - props.value;
  else if (event.key === "End") delta = props.max - props.value;
  else if (event.key === previous || event.key === next) {
    delta = (event.shiftKey ? 1 : 10) * (event.key === previous ? -1 : 1) * (props.reverse ? -1 : 1);
  } else return;
  event.preventDefault();
  if (delta) emit("resize", delta);
}

onBeforeUnmount(() => finish());
</script>

<template>
  <div
    role="separator"
    tabindex="0"
    data-resize-handle
    :data-axis="axis"
    :data-dragging="dragging || undefined"
    :aria-label="label"
    :aria-orientation="axis === 'x' ? 'vertical' : 'horizontal'"
    :aria-valuenow="value"
    :aria-valuemin="min"
    :aria-valuemax="max"
    class="relative flex flex-none touch-none select-none items-center justify-center bg-transparent outline-none after:absolute after:bg-[var(--color-line)] after:transition-colors after:duration-[var(--motion-fast)] hover:after:bg-[var(--color-accent)] focus-visible:after:bg-[var(--color-accent)] data-[dragging=true]:after:bg-[var(--color-accent)]"
    :class="axis === 'x' ? 'h-full w-[9px] cursor-col-resize after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2' : 'h-[9px] w-full cursor-row-resize after:inset-x-0 after:top-1/2 after:h-px after:-translate-y-1/2'"
    @pointerdown="start"
    @pointermove="move"
    @pointerup="finish"
    @pointercancel="finish"
    @lostpointercapture="finish"
    @keydown="keydown"
  />
</template>
