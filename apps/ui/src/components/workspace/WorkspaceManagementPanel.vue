<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import WorkspaceManagementPage from "./WorkspaceManagementPage.vue";
import { useWorkspaceStore } from "@/stores/workspace";

const props = defineProps<{ workspaceId: string }>();
const { t } = useI18n();
const workspaces = useWorkspaceStore();
const hasWorkspace = computed(() => !!props.workspaceId && props.workspaceId !== "common"
  && workspaces.groups.find(item => item.id === props.workspaceId)?.kind !== "common");
</script>

<template>
  <WorkspaceManagementPage v-if="hasWorkspace" :workspace-id="workspaceId" embedded />
  <div v-else class="workspace-panel-empty" role="status" data-testid="workspace-management-empty">
    <p>{{ t("workspaceManagement.noWorkspace") }}</p>
    <p>{{ t("workspaceManagement.noWorkspaceHint") }}</p>
  </div>
</template>

<style scoped>
.workspace-panel-empty { padding:20px 12px; color:var(--color-mut); font-size:13px; line-height:1.7; }
.workspace-panel-empty p { margin:0 0 8px; }
</style>
