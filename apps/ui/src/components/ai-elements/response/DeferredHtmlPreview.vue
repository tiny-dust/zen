<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { CODE_PREVIEWERS } from "vue-stream-markdown";

defineOptions({ inheritAttrs: false });
const host = ref<HTMLElement>();
const opened = ref(false);
let observer: IntersectionObserver | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

// Markdown 用 v-show 切换源码和预览。切换会话、恢复滚动位置时，屏外节点
// 也可能短暂获得宽度。仅在预览进入视口并停留后创建沙箱，之后保留交互状态。
onMounted(() => {
  if (!host.value || typeof IntersectionObserver === "undefined") {
    opened.value = true;
    return;
  }
  observer = new IntersectionObserver((entries) => {
    clearTimeout(timer);
    const entry = entries.at(-1);
    if (!entry?.isIntersecting || !entry.intersectionRect.width || !entry.intersectionRect.height) return;
    timer = setTimeout(() => {
      opened.value = true;
      observer?.disconnect();
    }, 120);
  });
  observer.observe(host.value);
});
onBeforeUnmount(() => {
  clearTimeout(timer);
  observer?.disconnect();
});
</script>

<template>
  <!-- 保留内置 HTML 预览器的初始高度，避免出现后挤动下面的消息。 -->
  <div ref="host" class="w-full min-w-0" :class="{ 'h-[360px]': !opened }" :aria-busy="!opened">
    <component :is="CODE_PREVIEWERS.html" v-if="opened" v-bind="$attrs" />
  </div>
</template>
