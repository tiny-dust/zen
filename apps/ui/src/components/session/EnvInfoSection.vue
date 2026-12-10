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
 * 环境卡片底部操作，保留工作区管理与导出，不重复展示会话运行状态。
 */
const { t } = useI18n();
const chatStore = useChatStore();

// 导出会话：统一走 ExportSessionDialog（格式 + 是否含思考）
const exportOpen = ref(false);
function openWorkspaceManagement() {
  useWorkbenchPageStore().openWorkspace(chatStore.sessionWorkspaceId || "");
  useLayoutStore().infoOpen = false;
}
</script>

<template>
  <section class="flex min-w-0 flex-col border-t border-[var(--color-line-soft)] pt-2" data-environment-section="actions">
    <div class="flex min-w-0 flex-col gap-1">
      <Button
        variant="ghost"
        class="h-7 w-full justify-start gap-2 rounded-[var(--radius-sm)] px-1 text-[12px] font-normal leading-4 text-[var(--color-txt)] hover:bg-[var(--color-side-hover)]"
        data-testid="environment-workspace-management"
        @click="openWorkspaceManagement"
      >
        <FolderCog class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
        <span class="min-w-0 flex-1 text-left">{{ t("workspaceManagement.title") }}</span>
      </Button>
      <Button
        variant="ghost"
        class="h-7 w-full justify-start gap-2 rounded-[var(--radius-sm)] px-1 text-[12px] font-normal leading-4 text-[var(--color-txt)] hover:bg-[var(--color-side-hover)]"
        :disabled="!chatStore.sessionId"
        :title="t('features.exportSessionTitle')"
        @click="exportOpen = true"
      >
        <Download class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
        <span class="min-w-0 flex-1 text-left">{{ t("features.exportSession") }}</span>
      </Button>
      <ExportSessionDialog
        v-model:open="exportOpen"
        :session-id="chatStore.sessionId"
        :session-title="chatStore.sessionName"
      />
    </div>
  </section>
</template>
