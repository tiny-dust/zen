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
  <section class="flex-none border-t border-[var(--color-line)] px-3 py-3" data-environment-section="actions">
    <div class="environment-actions">
      <Button
        variant="outline"
        size="sm"
        class="h-8 min-w-0 gap-2 rounded-[var(--radius-sm)] px-2 text-[12px]"
        data-testid="environment-workspace-management"
        :title="t('workspaceManagement.title')"
        @click="openWorkspaceManagement"
      >
        <FolderCog class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
        <span class="truncate">{{ t("workspaceManagement.title") }}</span>
      </Button>
      <Button
        variant="outline"
        size="sm"
        class="h-8 min-w-0 gap-2 rounded-[var(--radius-sm)] px-2 text-[12px]"
        :disabled="!chatStore.sessionId"
        :title="t('features.exportSessionTitle')"
        @click="exportOpen = true"
      >
        <Download class="size-3.5 flex-none text-[var(--color-mut)]" aria-hidden="true" />
        <span class="truncate">{{ t("features.exportSession") }}</span>
      </Button>
      <ExportSessionDialog
        v-model:open="exportOpen"
        :session-id="chatStore.sessionId"
        :session-title="chatStore.sessionName"
      />
    </div>
  </section>
</template>

<style scoped>
.environment-actions { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(min(128px, 100%), 1fr)); }
</style>
