<script setup lang="ts">
import { ChevronRight, Download, Maximize2, WrapText } from "@lucide/vue";
import { createReusableTemplate } from "@vueuse/core";
import { computed, ref, useSlots } from "vue";
import { UI, useContext, useI18n, type CodeBlockNode, type Extensions } from "vue-stream-markdown";
import { Button } from "@/components/ui/button";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
  codeLines,
  codeLineVariant,
} from "@/components/ui/code-block";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

defineOptions({ inheritAttrs: false });
const props = defineProps<{ node: CodeBlockNode; nodeKey: string }>();
const { beforeDownload } = useContext();
const { t: markdownLabel } = useI18n();
const [DefineContent, Content] = createReusableTemplate();
const expanded = ref(true);
const fullscreen = ref(false);
const wrap = ref(false);
const language = computed(() => props.node.lang?.trim().toLowerCase() || "text");
// Preserve the renderer's sandbox, deferred mount and preview/source switch.
const preview = computed(() => ["html", "mermaid", "mmd"].includes(language.value));
const lines = computed(() => codeLines(props.node.value));
type Highlight = Awaited<ReturnType<NonNullable<Extensions["code"]>["highlight"]>>;
const slots = useSlots();

// vue-stream-markdown 2 supplies an already-highlighted CodeContent VNode.
// Consume its line data during render instead of running Shiki a second time.
// The source remains authoritative while a streamed highlight is catching up.
function contentModel() {
  const model = slots.default?.()[0]?.props as
    | { tokens?: Highlight; showLineNumbers?: boolean; startLine?: number }
    | undefined;
  return {
    numbered: !!lines.value && model?.showLineNumbers !== false,
    startLine: model?.startLine ?? 1,
    rows: lines.value?.map((line, i, rows) => {
      const text = line.replace(/\r$/, "");
      const tokens = model?.tokens?.tokens?.[i];
      return {
        text,
        tokens: tokens?.map((token) => token.content).join("") === text ? tokens : undefined,
        separator: i + 1 === rows.length ? "" : line.endsWith("\r") ? "\r\n" : "\n",
      };
    }),
  };
}

async function download() {
  const content = props.node.value;
  if (!(await beforeDownload({ type: "code", content }))) return;
  const link = document.createElement("a");
  link.download = "code.txt";
  link.href = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
</script>

<template>
  <UI.CodeBlock v-if="preview" :node="node" :node-key="nodeKey"><slot /></UI.CodeBlock>
  <template v-else>
    <DefineContent>
      <CodeBlockContent
        v-for="model in [contentModel()]"
        :key="nodeKey"
        class="shiki"
        :aria-label="language"
        :line-numbers="model.numbered"
        :start-line="model.startLine"
        :wrap="wrap"
      ><template v-if="model.rows"><CodeBlockLine
        v-for="(row, i) in model.rows"
        :key="i"
        :variant="codeLineVariant(row.text, language)"
      ><template v-if="row.tokens"><span
        v-for="(token, j) in row.tokens"
        :key="j"
        :style="token.htmlStyle"
      >{{ token.content }}</span></template><template v-else>{{ row.text }}</template>{{ row.separator }}</CodeBlockLine></template><template v-else>{{ node.value }}</template></CodeBlockContent>
    </DefineContent>
    <Collapsible v-model:open="expanded">
      <CodeBlock data-stream-markdown="code-block" size="sm">
        <CodeBlockHeader class="code-block-header">
          <CodeBlockTitle>
            <CollapsibleTrigger as-child>
              <Button variant="toolbar" size="sm" class="max-w-full min-w-0 shrink" type="button">
                <ChevronRight data-icon="inline-start" :class="{ 'rotate-90': expanded }" />
                <span class="truncate">{{ language }}</span>
              </Button>
            </CollapsibleTrigger>
          </CodeBlockTitle>
          <CodeBlockActions>
            <Button
              variant="toolbar"
              size="icon-xs"
              type="button"
              aria-label="自动换行"
              :aria-pressed="wrap"
              @click="wrap = !wrap"
            >
              <WrapText />
            </Button>
            <CodeBlockCopyButton
              :value="node.value"
              :label="markdownLabel('button.copy')"
              :copied-label="markdownLabel('button.copied')"
            />
            <Button
              variant="toolbar"
              size="icon-xs"
              type="button"
              :aria-label="markdownLabel('button.download')"
              @click="download"
            >
              <Download />
            </Button>
            <Dialog v-model:open="fullscreen">
              <DialogTrigger as-child>
                <Button variant="toolbar" size="icon-xs" type="button" :aria-label="markdownLabel('button.maximize')">
                  <Maximize2 />
                </Button>
              </DialogTrigger>
              <DialogContent
                v-if="fullscreen"
                data-large-panel="true"
                class="md-content"
                :aria-describedby="undefined"
              >
                <DialogTitle>{{ language }}</DialogTitle>
                <Content class="expanded-source" />
              </DialogContent>
            </Dialog>
          </CodeBlockActions>
        </CodeBlockHeader>
        <CollapsibleContent><Content /></CollapsibleContent>
      </CodeBlock>
    </Collapsible>
  </template>
</template>

<style scoped>
.code-block-header :deep(button) {
  border-color: transparent;
}
.md-content [data-slot="code-block-content"].expanded-source {
  max-height: calc(100dvh - 8rem);
}
</style>
