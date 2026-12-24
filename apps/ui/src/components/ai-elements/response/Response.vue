<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { computed, useSlots } from 'vue'
import { Markdown } from 'vue-stream-markdown'
import FilePathRenderer from './ResponsePath.vue'
import ResponseCode from './ResponseCode.vue'
import ResponseImage from './ResponseImage.vue'
import DeferredHtmlPreview from './DeferredHtmlPreview.vue'
import { responseParserOptions } from './local-file-links'
import { codeThemeId, compactCodeOptions, streamMarkdownExtensions } from '@/components/ai-elements/response/extensions'
import { useAppTheme } from '@/composables/useAppTheme'
import { cn } from '@/lib/utils'
import 'vue-stream-markdown/index.css'

interface Props {
  content?: string
  /** Keep streaming text visible immediately; animation is opt-in. */
  enableAnimate?: boolean
  /**
   * 内容仍在流式输出中。渲染器默认 mode=streaming，会把最后一个块节点标记为
   * 「未闭合」并在表格/代码块下方显示加载转圈；消息结束后必须切 static，
   * 否则末尾是表格的回复会永久留一个转圈。
   */
  streaming?: boolean
  class?: HTMLAttributes['class']
}

const props = withDefaults(defineProps<Props>(), {
  enableAnimate: false,
  streaming: false,
})

const previewers = { components: { html: DeferredHtmlPreview } }
const slots = useSlots()
const slotContent = computed<string | undefined>(() => {
  const nodes = slots.default?.()
  if (!Array.isArray(nodes)) {
    return undefined
  }
  let text = ''
  for (const node of nodes) {
    if (typeof node.children === 'string') {
      text += node.children
    }
  }
  return text || undefined
})

const md = computed(() => (slotContent.value ?? props.content ?? '') as string)

// 代码高亮深浅跟随应用主题（原为写死 true，亮色主题下代码块观感错误）
const { isDark } = useAppTheme()
</script>

<template>
  <Markdown
    :key="codeThemeId"
    :content="md"
    :enable-animate="props.enableAnimate"
    :mode="props.streaming ? 'streaming' : 'static'"
    :extensions="streamMarkdownExtensions"
    :code-options="compactCodeOptions"
    :previewers="previewers"
    :is-dark="isDark"
    :components="{ code: FilePathRenderer, a: FilePathRenderer }"
    :ui-components="{ Image: ResponseImage, CodeBlock: ResponseCode }"
    :parser-options="responseParserOptions"
    :class="cn('w-full [&>*:first-child]:mt-0! [&>*:last-child]:mb-0!', props.class)"
    v-bind="$attrs"
  />
</template>

<style scoped>
/* 本地图片的 Markdown 源是路径标记，点击图片在文件面板打开，避免下载标记文本。 */
:deep([data-stream-markdown="image-wrapper"]:has([data-local-picture]) [data-stream-markdown="image-mask"]),
:deep(a [data-stream-markdown="image-mask"]) {
  display: none;
}
</style>
