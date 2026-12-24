<script setup lang="ts">
import { Markdown } from "vue-stream-markdown";
import "vue-stream-markdown/index.css";

import {
  codeThemeId,
  compactCodeOptions,
  streamMarkdownExtensions,
} from "@/components/ai-elements/response/extensions";
import MessageLink from "./MessageLink.vue";
import ResponseCode from "@/components/ai-elements/response/ResponseCode.vue";

withDefaults(
  defineProps<{
    content: string;
    role: "user" | "assistant";
    title?: string;
    streaming?: boolean;
  }>(),
  { streaming: false },
);

const markdownComponents = { a: MessageLink };
</script>

<template>
  <div class="message-body" :class="`message-body--${role}`" :data-role="role">
    <p v-if="title" class="message-body__title">{{ title }}</p>
    <p v-if="role === 'user'" class="message-body__text">{{ content }}</p>
    <Markdown
      v-else
      :key="codeThemeId"
      class="md-content message-body__md"
      :content="content"
      :mode="streaming ? 'streaming' : 'static'"
      :extensions="streamMarkdownExtensions"
      :code-options="compactCodeOptions"
      :components="markdownComponents"
      :ui-components="{ CodeBlock: ResponseCode }"
    />
  </div>
</template>

<style scoped>
.message-body {
  min-width: 0;
  max-width: 100%;
}

.message-body__title {
  margin: 0 0 6px;
  color: var(--color-mut);
  font-size: 12px;
  font-weight: 600;
}

.message-body__text {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--color-txt-strong);
  font-size: 14px;
  line-height: 1.75;
  user-select: text;
}

.message-body__md {
  min-width: 0;
  max-width: 100%;
}

/* 代码块横向滚动：fenced 代码不折行，超出宽度在块内滚动 */
.message-body__md :deep(pre) {
  overflow-x: auto;
}

.message-body__md :deep(pre code) {
  white-space: pre;
}
</style>
