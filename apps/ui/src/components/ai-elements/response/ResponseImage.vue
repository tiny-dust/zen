<script setup lang="ts">
import { IconPhotoOff } from "@tabler/icons-vue";
import { computed, inject, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { localPathFromMarker } from "./local-file-links";
import { localImagePreview } from "./local-image-cache";
import { Button } from "@/components/ui/button";
import { isOpenInAppBrowser, openAppLink } from "@/lib/open-link";
import { useRightPanelStore } from "@/stores/right-panel";

defineOptions({ inheritAttrs: false });
const emit = defineEmits<{ load: []; error: [] }>();
const props = defineProps<{ src?: string; alt?: string; title?: string }>();
const { t } = useI18n();
const insideLink = inject("response-inside-link", false);
const path = computed(() => localPathFromMarker(props.src));
const resolved = computed(() => path.value ? localImagePreview(props.src) : props.src);
const failed = ref(false);
const decoded = ref(false);
watch(resolved, (value) => {
  decoded.value = false;
  failed.value = false;
  if (value === null) emit("error");
}, { immediate: true });
const name = computed(() => props.alt || props.title || path.value?.split(/[\\/]/).pop() || "");
const interactive = computed(() => !insideLink && (path.value || (props.src && isOpenInAppBrowser(props.src))));

function open() {
  if (path.value) useRightPanelStore().revealFile(path.value);
  else if (props.src && isOpenInAppBrowser(props.src)) void openAppLink(props.src);
}
</script>

<template>
  <component
    :is="interactive ? Button : 'span'"
    v-if="src"
    v-bind="interactive ? { type: 'button', variant: 'ghost', 'aria-label': t('chat.previewImage', { name }) } : {}"
    class="response-picture"
    :class="{ 'picture-pending': path && resolved && !failed && !decoded }"
    :data-local-picture="path ? '' : undefined"
    :title="title || name"
    @click="interactive && open()"
  >
    <img
      v-if="resolved && !failed"
      :src="resolved"
      :alt="alt ?? ''"
      class="zen-local-image"
      loading="lazy"
      decoding="async"
      @load="decoded = true; emit('load')"
      @error="failed = true; emit('error')"
    >
    <span v-else-if="resolved === undefined" class="zen-local-image-loading" role="status">{{ t("chat.loadingImage") }}</span>
    <span v-else class="image-missing">
      <IconPhotoOff class="size-4" aria-hidden="true" />
      {{ t("chat.imageUnavailable") }} {{ name }}
    </span>
  </component>
</template>

<style scoped>
.response-picture {
  display: inline-flex;
  vertical-align: middle;
  min-width: 0;
  max-width: 100%;
  height: auto;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--color-line-soft);
  border-radius: var(--radius-lg);
  background: var(--color-code-bg);
  color: var(--color-mut);
  white-space: normal;
  font-size: var(--font-size-sm);
  overflow-wrap: anywhere;
}
/* 历史长对话中，尚未进入视口的懒加载图也要有可见的滚动与点击目标。 */
.response-picture.picture-pending {
  width: min(100%, 26rem);
  aspect-ratio: 16 / 10;
  max-height: min(48vh, 420px);
}
button.response-picture { cursor: zoom-in; }
button.response-picture:hover { border-color: var(--color-line-strong); }
button.response-picture:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
.zen-local-image {
  display: block;
  max-width: 100%;
  max-height: min(48vh, 420px);
  object-fit: contain;
}
.zen-local-image-loading, .image-missing {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 10px 12px;
}
</style>
