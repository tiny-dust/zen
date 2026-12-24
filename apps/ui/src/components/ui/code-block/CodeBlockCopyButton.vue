<script setup lang="ts">
import { CheckIcon, CopyIcon } from "@lucide/vue";
import { onBeforeUnmount, ref, watch } from "vue";
import { Button, type ButtonVariants } from "@/components/ui/button";

defineOptions({ inheritAttrs: false });
const props = withDefaults(defineProps<{
  value: string;
  variant?: ButtonVariants["variant"];
  size?: ButtonVariants["size"];
  copy?: (value: string) => Promise<void | boolean> | void | boolean;
  label?: string;
  copiedLabel?: string;
  errorLabel?: string;
}>(), {
  variant: "toolbar",
  size: "icon-xs",
  label: "复制代码",
  copiedLabel: "已复制",
  errorLabel: "复制失败",
});
const emit = defineEmits<{ error: [reason: unknown] }>();
const status = ref<"idle" | "copied" | "error">("idle");
let timer: ReturnType<typeof setTimeout>;
let revision = 0;
function reset() {
  revision++;
  clearTimeout(timer);
  status.value = "idle";
}
onBeforeUnmount(reset);
watch(() => props.value, reset);
async function copyValue() {
  reset();
  const current = revision;
  try {
    const result = await (props.copy ? props.copy(props.value) : navigator.clipboard.writeText(props.value));
    if (result === false) throw new Error(props.errorLabel);
    if (current === revision) status.value = "copied";
  } catch (error) {
    if (current !== revision) return;
    status.value = "error";
    emit("error", error);
  }
  if (current === revision) timer = setTimeout(reset, 1600);
}
</script>

<template>
  <Button
    type="button"
    :variant="variant"
    :size="size"
    data-slot="code-block-copy-button"
    :data-copied="status === 'copied' || undefined"
    :title="status === 'copied' ? copiedLabel : label"
    :aria-label="status === 'copied' ? copiedLabel : label"
    v-bind="$attrs"
    @click="copyValue"
  >
    <CheckIcon v-if="status === 'copied'" aria-hidden="true" />
    <CopyIcon v-else aria-hidden="true" />
  </Button>
  <span aria-live="polite" class="sr-only">{{ status === "idle" ? "" : status === "error" ? errorLabel : copiedLabel }}</span>
</template>
