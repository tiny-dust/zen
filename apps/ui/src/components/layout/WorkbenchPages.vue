<script setup lang="ts">
import { IconAlertCircle, IconLoader2 } from "@tabler/icons-vue";
import { defineAsyncComponent, h, ref, type AsyncComponentLoader, type Component } from "vue";
import { useI18n } from "vue-i18n";

import ResourceNotice from "@/components/base/ResourceNotice.vue";
import { Button } from "@/components/ui/button";
import { useWorkbenchPageStore, type WorkbenchPage } from "@/stores/workbench-page";

const pageStore = useWorkbenchPageStore();
const { t } = useI18n();
const attempt = ref(0);

// 对话首屏不解析次级页面。切换时由 Vue 卸载旧的加载器，迟到的结果不会覆盖当前页。
function lazyPage(loader: AsyncComponentLoader) {
  return defineAsyncComponent({
    loader,
    delay: 150,
    loadingComponent: () => h(ResourceNotice, {
      class: "flex-1", icon: IconLoader2, title: t("common.loading"),
    }),
    errorComponent: () => h(ResourceNotice, {
      class: "flex-1", icon: IconAlertCircle, title: t("shell.pageLoadFailed"),
    }, () => h(Button, { variant: "outline", onClick: () => attempt.value++ }, () => t("common.retry"))),
  });
}

const pages: Record<WorkbenchPage, Component | null> = {
  chat: null,
  workspace: null, // 工作区管理在右栏
  fleet: lazyPage(() => import("@/components/fleet/FleetPage.vue")),
  scheduler: lazyPage(() => import("@/components/sidebar/SchedulerDialog.vue")),
  plugins: lazyPage(() => import("@/components/sidebar/PluginsPage.vue")),
  skills: lazyPage(() => import("@/components/sidebar/SkillsDialog.vue")),
  mcp: lazyPage(() => import("@/components/sidebar/McpDialog.vue")),
  features: lazyPage(() => import("@/components/sidebar/FeaturesDialog.vue")),
  inbox: lazyPage(() => import("@/components/sidebar/ActivityInboxDialog.vue")),
  settings: lazyPage(() => import("@/components/settings/SettingsPage.vue")),
  tasks: lazyPage(() => import("@/components/tasks/TasksPage.vue")),
  workIntegration: lazyPage(() => import("@/components/work-integration/WorkIntegrationPage.vue")),
};
</script>

<template>
  <component :is="pages[pageStore.page]" :key="attempt" />
</template>
