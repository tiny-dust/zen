<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
import {
  ChevronDown,
  ExternalLink,
  FileUp,
  FolderOpen,
  Globe,
  Link2,
} from "@lucide/vue";
import type { Component } from "vue";
import { computed, reactive, ref } from "vue";
import { useI18n } from "vue-i18n";

import FilePreviewDialog from "@/components/base/FilePreviewDialog.vue";
import SiteFavicon from "@/components/brand/SiteFavicon.vue";
import FileLabel from "@/components/files/FileLabel.vue";
import { resolveFileRefPath } from "@/components/files/file-ref";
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

/** 用户上传文件点击 → 独立文件预览面板（不走右侧文件浏览器） */
const previewPath = ref("");
const previewOpen = ref(false);

function openPreview(path: string) {
  previewPath.value = path;
  previewOpen.value = true;
}

/** 每组独立折叠：用户上传 / 项目文件 / 网络搜索 */
const groupOpen = reactive<Record<string, boolean>>({
  user: true,
  project: true,
  web: true,
});

const groups = computed(() => {
  const items = refs.value;
  return [
    {
      key: "user",
      label: t("app.sessionReferences.userUploads"),
      icon: FileUp as Component,
      items: items.filter((item) => item.source === "user"),
    },
    {
      key: "project",
      label: t("app.sessionReferences.projectFiles"),
      icon: FolderOpen as Component,
      items: items.filter((item) => item.source === "project"),
    },
    {
      key: "web",
      label: t("app.sessionReferences.webSearch"),
      icon: Globe as Component,
      items: items.filter((item) => (item.source ?? "web") === "web"),
    },
  ].filter((group) => group.items.length);
});

function reveal(path: string) {
  rightPanel.revealFile(path);
}

function toggleGroup(key: string) {
  groupOpen[key] = !groupOpen[key];
}
</script>

<template>
  <section class="flex flex-col">
    <SessionSectionHead
      :icon="Link2"
      :title="t('app.sessionReferences.title')"
      :open="open"
      :count="refs.length ? String(refs.length) : undefined"
      @toggle="open = !open"
    />
    <div v-if="open" class="mt-1 flex flex-col gap-2 pb-1">
      <!-- 空态文字与节内行文字同列（27px，见 EnvInfoSection noteIndentCls） -->
      <p v-if="!refs.length" class="m-0 pl-[27px] text-[12px] text-[var(--color-dim)]">{{ t("app.sessionReferences.empty") }}</p>

      <div v-for="group in groups" :key="group.key" class="flex flex-col gap-1">
        <Button
          variant="ghost"
          class="flex h-auto items-center gap-1.5 px-1 text-left text-[11px] font-normal text-[var(--color-dim)] hover:bg-transparent hover:text-[var(--color-mut)] dark:hover:bg-transparent aria-expanded:bg-transparent aria-expanded:text-[var(--color-dim)]"
          :aria-expanded="groupOpen[group.key] !== false"
          @click="toggleGroup(group.key)"
        >
          <component :is="group.icon" class="size-3 flex-none" aria-hidden="true" />
          <span class="min-w-0 flex-1">{{ group.label }}</span>
          <span class="tabular-nums">{{ group.items.length }}</span>
          <ChevronDown
            class="size-3 flex-none transition-transform duration-[var(--motion-fast)]"
            :class="groupOpen[group.key] === false ? '-rotate-90' : ''"
            aria-hidden="true"
          />
        </Button>
        <ul
          v-if="groupOpen[group.key] !== false"
          class="m-0 flex list-none flex-col gap-1 p-0"
        >
          <li v-for="item in group.items" :key="item.id" class="flex items-start gap-1.5 pl-1">
            <!-- ml-px：补上非 web 行按钮的 1px 边框，让站点图标与文件图标同列（15px）；
                 站点图标由主进程抓取，取不到时回退 Globe -->
            <span
              v-if="group.key === 'web'"
              class="ml-px mt-0.5 flex size-3 flex-none items-center justify-center"
              aria-hidden="true"
            >
              <SiteFavicon :url="item.url" :size="12">
                <Globe class="size-3 flex-none text-[var(--color-mut)]" aria-hidden="true" />
              </SiteFavicon>
            </span>
            <a
              v-if="group.key === 'web'"
              :href="item.url"
              target="_blank"
              rel="noreferrer"
              class="min-w-0 flex-1 truncate font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-mut)] hover:text-[var(--color-txt)]"
              :title="item.url"
              @click.stop
            >
              {{ item.title || item.url }}
            </a>
            <Button
              v-else
              variant="ghost"
              class="h-auto min-w-0 flex-1 justify-start truncate text-left font-[family-name:var(--font-mono)] text-[11px] font-normal hover:bg-transparent hover:text-[var(--color-txt)] dark:hover:bg-transparent"
              :title="group.key === 'user'
                ? t('app.sessionReferences.openPreview')
                : sessionRoot
                  ? resolveFileRefPath(item.url, sessionRoot)
                  : item.url"
              @click="group.key === 'user' ? openPreview(item.url) : reveal(item.url)"
            >
              <FileLabel
                :path="item.url"
                :name="group.key === 'user' ? item.title || undefined : undefined"
                :root="sessionRoot"
              />
            </Button>
            <Tag
            size="compact"
            variant="secondary"
              v-if="item.agent"
              class="bg-[var(--color-menu-active)] text-[var(--color-mut)]"
              :title="t('app.sessionReferences.fromAgent', { name: item.agent })"
            >{{ item.agent }}</Tag>
            <ExternalLink
              v-if="group.key === 'web'"
              class="mt-0.5 size-3 flex-none text-[var(--color-dim)]"
              aria-hidden="true"
            />
          </li>
        </ul>
      </div>
    </div>

    <FilePreviewDialog
      v-model:open="previewOpen"
      :path="previewPath"
    />
  </section>
</template>
