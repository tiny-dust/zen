<script setup lang="ts">
import { IconPhoto as ImagePlus, IconWorld as Globe, IconX as X } from "@tabler/icons-vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import FileIcon from "@/components/files/FileIcon.vue";
import { Button } from "@/components/ui/button";
import { Tag } from "@/components/ui/tag";
import { formatElementDetail } from "@/lib/browser-element";
import { useRightPanelStore } from "@/stores/right-panel";
import type { ComposerElementMark } from "@/lib/browser-element";
import type { ComposerAttachment } from "@/stores/chat-types";

const props = defineProps<{ attachments: ComposerAttachment[]; elementMarks: ComposerElementMark[]; imageUrls: ReadonlyMap<string, string>; hoveredAttachmentId: string | null }>();
const emit = defineEmits<{ remove: [id: string] }>();
const { t } = useI18n();
const rightPanel = useRightPanelStore();
const imageAttachments = computed(() => props.attachments.filter(att => att.isImage));
const fileAttachments = computed(() => props.attachments.filter(att => !att.isImage));
function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  return bytes >= 1024 ? `${Math.max(1, Math.round(bytes / 1024))}KB` : `${bytes}B`;
}
function previewAttachment(att: { path: string }) { rightPanel.revealFile(att.path); }
function formatElementLabel(mark: ComposerElementMark) { return formatElementDetail(mark.ref); }
function revealElement(mark: ComposerElementMark) {
  const file = mark.ref.sourceFiles?.[0];
  if (file) rightPanel.revealFile(file);
}
</script>

<template>
  <div v-if="attachments.length || elementMarks.length" class="composer-attachment-tray" :aria-label="t('composerSurface.attachment')">
    <!-- 页面元素引用：与正文里的 `$el:名称` token 一一对应，悬浮 token 会点亮对应 chip -->
    <div
      v-if="elementMarks.length"
      class="mb-1.5 flex flex-wrap items-center gap-1.5"
      :aria-label="t('chat.composer.elementRefs')"
    >
      <Tag
        v-for="mark in elementMarks"
        :key="mark.id"
        size="attachment"
        variant="outline"
        interactive
        class="max-w-[260px]"
        :class="
          hoveredAttachmentId === mark.id
            ? 'border-[var(--color-accent)] bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
            : 'border-[var(--color-line)] bg-[var(--color-composer-surface)] text-[var(--color-txt)]'
        "
        :title="mark.ref.sourceFiles?.length ? t('chat.composer.elementReveal') : formatElementLabel(mark)"
        @activate="revealElement(mark)"
      >
        <template #icon><Globe class="text-[var(--color-accent)]" aria-hidden="true" /></template>
        {{ mark.label }}
      </Tag>
    </div>

    <!-- 附件区：图片给缩略图（能直接看清是哪张），其它文件给信息行，两类视觉上分开 -->
    <div v-if="attachments.length" data-composer-attachments="" class="mb-2 flex flex-col gap-1.5">
      <div v-if="imageAttachments.length" class="flex flex-wrap items-start gap-1.5">
        <div
          v-for="att in imageAttachments"
          :key="att.id"
          class="group/att relative size-[68px] overflow-hidden rounded-lg border transition-colors"
          :class="
            hoveredAttachmentId === att.id
              ? 'border-[var(--color-accent)]'
              : 'border-[var(--color-line)] hover:border-[var(--color-line-strong)]'
          "
        >
          <Button
            variant="ghost"
            class="block size-full rounded-none p-0 hover:bg-transparent"
            :title="`${att.name} · ${formatSize(att.size)}`"
            @click="previewAttachment(att)"
          >
            <img
              v-if="imageUrls.get(att.id)"
              :src="imageUrls.get(att.id)"
              :alt="att.name"
              class="size-full object-cover"
            >
            <span v-else class="grid size-full place-items-center bg-[var(--color-np-btn-bg)]">
              <ImagePlus class="size-4 text-[var(--color-dim)]" aria-hidden="true" />
            </span>
          </Button>
          <span
            class="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-[color-mix(in_srgb,var(--color-side)_82%,transparent)] px-1 py-0.5 text-[10px] leading-tight text-[var(--color-txt)] opacity-0 transition-opacity group-hover/att:opacity-100"
          >
            {{ formatSize(att.size) }}
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            class="absolute right-0.5 top-0.5 size-[18px] rounded-md bg-[color-mix(in_srgb,var(--color-side)_82%,transparent)] text-[var(--color-txt)] opacity-0 transition-opacity hover:text-[var(--color-txt-strong)] focus-visible:opacity-100 group-hover/att:opacity-100"
            :aria-label="t('chat.removeAttachment')"
            :title="t('common.delete')"
            @click="emit('remove', att.id)"
          >
            <X class="size-3" />
          </Button>
        </div>
      </div>

      <div v-if="fileAttachments.length" class="flex flex-wrap items-center gap-1.5">
        <Tag
          v-for="att in fileAttachments"
          :key="att.id"
          size="attachment"
          variant="outline"
          interactive
          removable
          class="group/file max-w-[280px]"
          :class="
            hoveredAttachmentId === att.id
              ? 'border-[var(--color-accent)] bg-[var(--color-menu-active)]'
              : 'border-[var(--color-line)] bg-[var(--color-composer-surface)] hover:border-[var(--color-line-strong)]'
          "
          :title="att.path"
          :remove-label="t('chat.removeAttachment')"
          @activate="previewAttachment(att)"
          @remove="emit('remove', att.id)"
        >
          <template #icon><FileIcon :path="att.name" /></template>
          {{ att.name }}
          <template #meta>{{ formatSize(att.size) }}</template>
        </Tag>
      </div>
    </div>

  </div>
</template>

<style scoped>
.composer-attachment-tray { max-height:180px; overflow:auto; padding:2px 2px 8px; }
</style>
