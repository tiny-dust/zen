<script setup lang="ts">
import { IconFolder, IconFolderPlus } from "@tabler/icons-vue";
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import ResourceNotice from "@/components/base/ResourceNotice.vue";
import { Button } from "@/components/ui/button";
import { useWorkspaceStore } from "@/stores/workspace";
import { useChatStore } from "@/stores/chat";
import { toast } from "@/components/ui/toast";

const { t } = useI18n();
const busy = ref(false);
const workspace = useWorkspaceStore();
const chat = useChatStore();
const available = !!window.vela?.workspace?.create;

async function openFolder() {
  if (busy.value || !available) return;
  const origin = chat.sessionId;
  busy.value = true;
  try {
    if (!await workspace.create() || chat.sessionId !== origin) return;
    // 与侧栏新建一致。保留现有对话的草稿，不把公共区会话移进项目。
    await chat.newTask(workspace.activeId);
  } catch (error) {
    toast.err(error instanceof Error ? error.message : String(error));
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <ResourceNotice
    class="my-auto" :icon="IconFolder" :title="t('panels.workspaceUnbound')"
    :description="t('panels.workspaceFileHint')"
  >
    <Button v-if="available" variant="outline" size="sm" :aria-busy="busy" :disabled="busy" @click="openFolder">
      <IconFolderPlus aria-hidden="true" />{{ t("panels.openFolderInChat") }}
    </Button>
  </ResourceNotice>
</template>
