<script setup lang="ts">
import { Comment, Fragment, Text, h, type FunctionalComponent, type VNode } from "vue";
import CodeBlockLine from "./CodeBlockLine.vue";

withDefaults(defineProps<{
  wrap?: boolean;
  lineNumbers?: boolean;
  startLine?: number;
}>(), { startLine: 1 });

// Split plain text only when numbering is requested. Rich slots already
// provide their own lines and must retain syntax tokens and raw newlines.
function getText(nodes: VNode[]): string | null {
  let text = "";
  for (const node of nodes) {
    if (node.type === Comment) continue;
    if (node.type === Text) text += node.children as string;
    else if (node.type === Fragment && Array.isArray(node.children)) {
      const part = getText(node.children as VNode[]);
      if (part === null) return null;
      text += part;
    } else return null;
  }
  return text;
}
const NumberedLines: FunctionalComponent = (_, { slots }) => {
  const nodes = slots.default?.() ?? [];
  const text = getText(nodes);
  if (text === null) return nodes;
  return text.split(/(?<=\n)/).map((line, index) =>
    h(CodeBlockLine, { key: index }, () => line),
  );
};
</script>

<template>
  <pre
    data-slot="code-block-content"
    :data-wrap="wrap || undefined"
    :data-numbered="lineNumbers || undefined"
    :style="lineNumbers ? { counterReset: 'code-line ' + (startLine - 1) } : undefined"
    :class="{ wrap }"
    dir="ltr"
    tabindex="0"
  ><code data-slot="code-block-code"><NumberedLines v-if="lineNumbers"><slot /></NumberedLines><slot v-else /></code></pre>
</template>

<style scoped>
pre[data-slot="code-block-content"] {
  margin: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: inherit;
  padding-block: 9px;
  padding-inline: 0;
  min-width: 0;
  max-height: min(420px, 55vh);
  overflow: auto;
  overscroll-behavior-x: contain;
  white-space: pre;
  overflow-wrap: normal;
  tab-size: 2;
  font: inherit;
  font-family: var(--font-mono, ui-monospace, monospace);
  line-height: 1.65;
}
pre[data-slot="code-block-content"]:focus-visible {
  outline: 2px solid var(--color-accent, var(--accent));
  outline-offset: -2px;
}
pre[data-slot="code-block-content"] > code {
  display: block;
  width: max-content;
  min-width: 100%;
  white-space: inherit;
  overflow-wrap: inherit;
  color: inherit;
  font: inherit;
  padding: 0;
  background: transparent;
}
pre[data-slot="code-block-content"] > code:not(:has(> [data-slot="code-block-line"])) {
  padding-inline: 13px;
}
pre[data-slot="code-block-content"].wrap,
pre[data-slot="code-block-content"].wrap > code {
  width: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
