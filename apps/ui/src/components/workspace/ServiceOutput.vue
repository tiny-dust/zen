<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { serviceOutputSpans } from "./service-output";

const props = defineProps<{ label: string; text?: string }>();
const { t } = useI18n();
const spans = computed(() => {
  const output = serviceOutputSpans(props.text ?? "");
  if (!output.length) output.push({ text: t("workspaceManagement.noLogs") });
  return output;
});
const viewport = ref<HTMLPreElement>();
let following = true;
function recordPosition() {
  const el = viewport.value;
  if (el) following = el.scrollHeight - el.scrollTop - el.clientHeight < 16;
}
function follow() {
  if (viewport.value && following) viewport.value.scrollTop = viewport.value.scrollHeight;
}
onMounted(follow);
watch(() => props.text, follow, { flush: "post" });
</script>

<template>
  <pre ref="viewport" class="service-output" role="region" tabindex="0" :aria-label="label" @scroll="recordPosition"><span
    v-for="(part, index) in spans" :key="index" :class="part.cls" :style="part.style"
  >{{ part.text }}</span></pre>
</template>

<style scoped>
.service-output { min-width:0; margin:6px 0 0; max-height:min(320px,46vh); overflow:auto; overscroll-behavior:contain; white-space:pre-wrap; overflow-wrap:anywhere; padding:10px; border-radius:var(--radius-sm); background:var(--color-code-bg); color:var(--color-code-fg); font:var(--font-size-xs)/1.6 var(--font-mono); }
.service-output:focus-visible { outline:1px solid var(--ring); }
span[style] {
  color:color-mix(in srgb, var(--ansi-color, var(--color-code-fg)) 27%, var(--color-code-fg));
  background:color-mix(in srgb, var(--ansi-background, transparent) 8%, transparent);
}
.ansi-b, .log-error, .log-warning, .log-success, .log-info { font-weight:600; }
.ansi-i { font-style:italic; }
.ansi-u { text-decoration:underline; }
.ansi-strike { text-decoration:line-through; }
.log-error { color:var(--color-err); }
.log-warning { color:var(--agent-approval); }
.log-success { color:var(--color-ok); }
.log-info, .log-address { color:var(--color-link); }
</style>
