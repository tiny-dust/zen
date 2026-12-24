<script setup lang="ts">
import { IconArrowUpRight, IconWorld } from "@tabler/icons-vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import ResponseImage from "@/components/ai-elements/response/ResponseImage.vue";
import { localImageMarker } from "@/components/ai-elements/response/local-file-links";
import { Button } from "@/components/ui/button";
import { openAppLink } from "@/lib/open-link";
import type { ToolPart } from "./tool-part";
import { toolResultState } from "./tool-result";

const props = defineProps<{ calls: ToolPart[] }>();
const { t } = useI18n();
const expanded = ref(false);
const opening = ref("");
const failed = ref("");
const limit = 3;

type Artifact =
  | { kind: "page"; url: string; host: string; title: string }
  | { kind: "image"; path: string; name: string };

// 只采信已执行的工具结果，绝不因流式参数或失败记录触发图片加载、网页预取。
const results = computed(() => {
  const items = new Map<string, Artifact>();
  for (const call of props.calls) {
    if (!["browserOpen", "browserScreenshot", "viewImage", "imageGeneration"].includes(call.toolName) || toolResultState(call) !== "ok") continue;
    if (!call.output || typeof call.output !== "object") continue;
    const output = call.output as Record<string, unknown>;
    if (output.ok === false || output.download || output.cancelled) continue;
    if (call.toolName === "browserOpen") {
      if (typeof output.url !== "string" || !URL.canParse(output.url)) continue;
      const url = new URL(output.url);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) continue;
      // 地址栏可能包含授权码；卡片及其可访问名只展示站点与非地址标题。
      const title = typeof output.title === "string" ? output.title.trim() : "";
      items.set(url.href, {
        kind: "page", url: url.href, host: url.host,
        title: title && !/https?:\/\/|[?&]\S+=/i.test(title) ? title : t("chat.pageOpened"),
      });
    } else {
      const path = output.savedPath ?? output.absolutePath ?? output.path;
      if (typeof path !== "string" || !/\.(?:png|jpe?g|webp)$/i.test(path) || /^[a-z]+:\/\//i.test(path)) continue;
      items.set(path, { kind: "image", path, name: path.split(/[\\/]/).pop() || path });
    }
  }
  return [...items.values()];
});
const visible = computed(() => expanded.value ? results.value : results.value.slice(0, limit));
watch(() => props.calls[0]?.toolCallId, () => {
  expanded.value = false;
  failed.value = "";
});

async function visit(url: string) {
  if (opening.value) return;
  opening.value = url;
  failed.value = "";
  try {
    await openAppLink(url);
  } catch {
    failed.value = url;
  } finally {
    opening.value = "";
  }
}
</script>

<template>
  <div v-if="visible.length" class="reply-artifacts">
    <template v-for="item in visible" :key="item.kind === 'page' ? item.url : item.path">
      <div v-if="item.kind === 'page'" class="page-result">
        <Button
          type="button"
          variant="outline"
          class="page-open"
          :aria-label="t('chat.reopenPage', { page: item.title + ' · ' + item.host })"
          :aria-busy="opening === item.url"
          :disabled="!!opening"
          @click="visit(item.url)"
        >
          <span class="page-icon"><IconWorld class="size-5" aria-hidden="true" /></span>
          <span class="page-info">
            <span class="page-title" :title="item.title">{{ item.title }}</span>
            <span class="page-host">{{ item.host }}</span>
          </span>
          <IconArrowUpRight class="size-4" aria-hidden="true" />
        </Button>
        <span v-if="failed === item.url" role="alert">{{ t("chat.pageOpenFailed") }}</span>
      </div>
      <ResponseImage v-else :src="localImageMarker(item.path)" :alt="item.name" />
    </template>
    <Button
      v-if="results.length > limit"
      type="button" size="sm" variant="ghost"
      :aria-expanded="expanded" @click="expanded = !expanded"
    >
      {{ expanded ? t("chat.fewerResults") : t("chat.moreResults", { count: results.length - limit }) }}
    </Button>
  </div>
</template>

<style scoped>
.reply-artifacts {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  width: min(100%, 26rem);
  gap: 8px;
}
.page-result { width: 100%; min-width: 0; }
.page-open {
  width: 100%;
  height: auto;
  text-align: start;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--color-line);
  border-radius: var(--radius-lg);
  background: var(--color-composer-surface);
  color: var(--color-mut);
  white-space: normal;
  overflow-wrap: anywhere;
  font-size: var(--font-size-md);
}
.page-open:hover { background: var(--color-menu-hover); }
.page-open:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
.page-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 34px;
  height: 34px;
  background: var(--color-chip-bg);
  border-radius: var(--radius-md);
  color: var(--color-txt);
}
.page-info { flex: 1; min-width: 0; line-height: 1.4; }
.page-title {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  color: var(--color-txt-strong);
}
.page-host { font-size: var(--font-size-sm); font-weight: 400; }
.page-result [role=alert] { color: var(--color-danger-fg); font-size: var(--font-size-sm); }
</style>
