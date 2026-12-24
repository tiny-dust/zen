<script setup lang="ts">
import { IconAlertTriangle as AlertTriangle, IconLayoutSidebarLeftCollapse, IconLayoutSidebarLeftExpand } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { useI18n } from "vue-i18n";

import SystemInfoButton from "@/components/topbar/SystemInfoButton.vue";
import { Button } from "@/components/ui/button";
import { useRightPanelStore } from "@/stores/right-panel";
import { useWorkbenchPageStore } from "@/stores/workbench-page";
import { useLayoutStore } from "@/stores/layout";

const emit = defineEmits<{ toggle: [] }>();
const pages = useWorkbenchPageStore();
const tools = useRightPanelStore();
function showErrors() {
  pages.close();
  tools.ensureTab("errors");
}

const { t } = useI18n();
const layoutStore = useLayoutStore();
const { leftCollapsed, rightCollapsed } = storeToRefs(layoutStore);
</script>

<template>
  <Button
    variant="toolbar"
    size="icon-sm"
    :aria-label="leftCollapsed ? t('sidebar.expandPanel') : t('sidebar.collapsePanel')"
    :title="leftCollapsed ? t('sidebar.expandPanel') : t('sidebar.collapsePanel')"
    :aria-expanded="!leftCollapsed"
    data-toggle-sessions
    @click="emit('toggle')"
  >
    <IconLayoutSidebarLeftExpand v-if="leftCollapsed" />
    <IconLayoutSidebarLeftCollapse v-else />
  </Button>
  <Button
    variant="toolbar"
    size="icon-sm"
    :aria-label="t('app.panel.errors')"
    :title="t('app.panel.errors')"
    :aria-current="pages.isChat && !rightCollapsed && tools.activeTab?.kind === 'errors' ? 'page' : undefined"
    data-show-errors
    @click="showErrors"
  >
    <AlertTriangle />
  </Button>
  <SystemInfoButton />
</template>
