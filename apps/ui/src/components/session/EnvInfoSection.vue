<script setup lang="ts">
import { IconDownload as Download, IconFolderCog as FolderCog } from "@tabler/icons-vue";
import { ref } from "vue";
import { useI18n } from "vue-i18n";

import ExportSessionDialog from "@/components/session/ExportSessionDialog.vue";
import { Button } from "@/components/ui/button";
import { useChatStore } from "@/stores/chat";
import { useLayoutStore } from "@/stores/layout";
import { useWorkbenchPageStore } from "@/stores/workbench-page";

/**
 * 环境卡片底部操作（1:1 对齐 vela.html .rail-footer）：
 * 30px 双列轻量按钮，surface 底 + hairline 描边 + hover 提亮。
 */
const { t } = useI18n();
const chatStore = useChatStore();

const exportOpen = ref(false);
function openWorkspaceManagement() {
  useWorkbenchPageStore().openWorkspace(chatStore.sessionWorkspaceId || "");
  useLayoutStore().infoOpen = false;
}
</script>

<template>
  <section class="flex min-w-0 flex-col" data-environment-section="actions">
    <div class="grid min-w-0 grid-cols-2 gap-2">
      <Button
        variant="ghost"
        class="footer-action h-[30px] w-full justify-center gap-1.5 rounded-[6px] border border-[var(--color-line-soft)] bg-[var(--color-sunken)] px-2 text-[12px] font-medium leading-4 text-[var(--color-mut)] hover:bg-[var(--color-side-hover)] hover:text-[var(--color-txt-strong)] dark:hover:bg-[var(--color-side-hover)] dark:hover:text-[var(--color-txt-strong)]"
        data-testid="environment-workspace-management"
        @click="openWorkspaceManagement"
      >
        <FolderCog class="size-[13px] flex-none" aria-hidden="true" />
        <span class="min-w-0 truncate">{{ t("workspaceManagement.title") }}</span>
      </Button>
      <Button
        variant="ghost"
        class="footer-action h-[30px] w-full justify-center gap-1.5 rounded-[6px] border border-[var(--color-line-soft)] bg-[var(--color-sunken)] px-2 text-[12px] font-medium leading-4 text-[var(--color-mut)] hover:bg-[var(--color-side-hover)] hover:text-[var(--color-txt-strong)] dark:hover:bg-[var(--color-side-hover)] dark:hover:text-[var(--color-txt-strong)]"
        :disabled="!chatStore.sessionId"
        :title="t('features.exportSessionTitle')"
        @click="exportOpen = true"
      >
        <Download class="size-[13px] flex-none" aria-hidden="true" />
        <span class="min-w-0 truncate">{{ t("features.exportSession") }}</span>
      </Button>
      <ExportSessionDialog
        v-model:open="exportOpen"
        :session-id="chatStore.sessionId"
        :session-title="chatStore.sessionName"
      />
    </div>
  </section>
</template>
