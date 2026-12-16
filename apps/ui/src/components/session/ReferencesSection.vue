<script setup lang="ts">
import { ExternalLink, Link2 } from "@lucide/vue";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";

import FilePreviewDialog from "@/components/base/FilePreviewDialog.vue";
import SessionSectionHead from "@/components/session/SessionSectionHead.vue";
import { Button } from "@/components/ui/button";
import { useSessionRoot } from "@/composables/useSessionRoot";
import { citedWebUrls, siteHost, siteKey } from "@/lib/site-url";
import { useChatStore } from "@/stores/chat";
import { useRightPanelStore } from "@/stores/right-panel";
import { useSessionInfoStore } from "@/stores/session-info";

const { t } = useI18n();
const sessionInfo = useSessionInfoStore();
const chat = useChatStore();
const rightPanel = useRightPanelStore();
const sessionRoot = useSessionRoot();
const open = ref(true);

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i;
const HTML_EXT = /\.html?$/i;

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

const refs = computed(() => {
  const files = sessionInfo.references.filter((item) => item.source === "user" || item.source === "project");
  const searchResults = new Map(
    sessionInfo.references
      .filter((item) => (item.source ?? "web") === "web")
      .map((item) => [siteKey(item.url), item]),
  );
  const cited = new Map<string, (typeof sessionInfo.references)[number]>();
  for (const message of chat.messages) {
    if (message.role !== "assistant") continue;
    for (const url of citedWebUrls(message.content)) {
      const key = siteKey(url);
      if (!cited.has(key)) {
        cited.set(key, searchResults.get(key) ?? { id: key, title: siteHost(url), url, source: "web" });
      }
    }
  }
  return [...files, ...cited.values()];
});

/** 扁平参考列表（1:1 对齐 vela.html .ref-list）：类型标签 + 名称 + 右侧元信息。 */
const rows = computed(() => {
  let imageIndex = 0;
  return refs.value.map((item) => {
    const source = item.source ?? "web";
    const isFile = source !== "web";
    const target = isFile ? basename(item.url) : (item.title || item.url);
    if (source === "web") {
      return { item, source, tag: "WEB", tagClass: "ref-tag--web", name: target, meta: "", mono: false };
    }
    const isImage = IMAGE_EXT.test(item.url);
    const isHtml = HTML_EXT.test(item.url);
    if (isImage) imageIndex += 1;
    const meta = isImage
      ? t("app.sessionReferences.imageIndex", { n: imageIndex })
      : source === "user"
        ? t("app.sessionReferences.fileMeta")
        : t("app.sessionReferences.projectMeta");
    return {
      item,
      source,
      tag: isImage ? "IMG" : isHtml ? "HTML" : "FILE",
      tagClass: isImage ? "ref-tag--img" : isHtml ? "ref-tag--html" : "ref-tag--img",
      name: target,
      meta,
      mono: true,
    };
  });
});

const previewPath = ref("");
const previewOpen = ref(false);

function openPreview(path: string) {
  previewPath.value = path;
  previewOpen.value = true;
}

function reveal(path: string) {
  rightPanel.revealFile(path);
}

function titleOf(item: (typeof refs.value)[number]): string {
  const path = item.source === "user"
    ? t("app.sessionReferences.openPreview")
    : sessionRoot
      ? `${sessionRoot}/${item.url}`
      : item.url;
  const base = item.source === "web" ? item.url : path;
  return item.agent ? `${base} · ${t("app.sessionReferences.fromAgent", { name: item.agent })}` : base;
}
</script>

<template>
  <section class="flex min-w-0 flex-col">
    <SessionSectionHead
      :icon="Link2"
      :title="t('app.sessionReferences.title')"
      :open="open"
      :count="refs.length ? String(refs.length) : undefined"
      @toggle="open = !open"
    />
    <div v-if="open" class="mt-0 flex min-w-0 flex-col gap-0.5">
      <p v-if="!refs.length" class="m-0 text-[11.5px] leading-[1.45] text-[var(--color-dim)]">
        {{ t("app.sessionReferences.empty") }}
      </p>
      <ul v-else class="m-0 flex list-none flex-col gap-0.5 p-0">
        <li
          v-for="row in rows"
          :key="row.item.id"
          class="-mx-1.5 flex min-w-0 items-center justify-between gap-2 rounded-[6px] px-1.5 py-[5px] hover:bg-[var(--color-side-hover)]"
          :title="titleOf(row.item)"
        >
          <div class="flex min-w-0 items-center gap-[7px]">
            <span class="ref-tag" :class="row.tagClass">{{ row.tag }}</span>
            <a
              v-if="row.source === 'web'"
              :href="row.item.url"
              target="_blank"
              rel="noreferrer"
              class="min-w-0 truncate text-[12px] text-[var(--color-txt)] hover:text-[var(--color-link)]"
              @click.stop
            >
              {{ row.name }}
            </a>
            <Button
              v-else
              variant="ghost"
              class="h-auto min-w-0 justify-start truncate px-0 py-0 text-left text-[12px] font-normal leading-[1.45] text-[var(--color-txt)] hover:bg-transparent hover:text-[var(--color-link)] dark:hover:bg-transparent"
              :class="row.mono ? 'font-[family-name:var(--font-mono)]' : ''"
              @click="row.source === 'user' ? openPreview(row.item.url) : reveal(row.item.url)"
            >
              <span class="truncate">{{ row.name }}</span>
            </Button>
          </div>
          <div class="flex flex-none items-center gap-1.5">
            <span v-if="row.meta" class="text-[11px] text-[var(--color-dim)]">{{ row.meta }}</span>
            <ExternalLink
              v-if="row.source === 'web'"
              class="size-[11px] flex-none text-[var(--color-dim)]"
              aria-hidden="true"
            />
          </div>
        </li>
      </ul>
    </div>

    <FilePreviewDialog v-model:open="previewOpen" :path="previewPath" />
  </section>
</template>

<style scoped>
.ref-tag {
  display: inline-flex;
  flex: none;
  align-items: center;
  padding: 1px 5px;
  border-radius: 4px;
  font-family: var(--font-mono);
  font-size: 9.5px;
  font-weight: 700;
  line-height: 1.4;
}

.ref-tag--img {
  background: color-mix(in srgb, var(--color-blue) 16%, transparent);
  color: var(--color-blue);
}

.ref-tag--html {
  background: color-mix(in srgb, var(--agent-approval) 16%, transparent);
  color: var(--agent-approval);
}

.ref-tag--web {
  background: var(--diff-add-bg);
  color: var(--color-add);
}
</style>
