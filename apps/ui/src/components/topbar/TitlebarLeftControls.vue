<script setup lang="ts">
import { IconLayoutSidebar as PanelLeft } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { useI18n } from "vue-i18n";

import SystemInfoButton from "@/components/topbar/SystemInfoButton.vue";
import { Button } from "@/components/ui/button";
import { useLayoutStore } from "@/stores/layout";

const { t } = useI18n();
const layoutStore = useLayoutStore();
const { leftCollapsed } = storeToRefs(layoutStore);
</script>

<template>
  <Button
    variant="ghost"
    size="icon-sm"
    class="ml-auto text-[var(--color-mut)] hover:text-[var(--color-txt-strong)]"
    :aria-label="leftCollapsed ? t('sidebar.expandPanel') : t('sidebar.collapsePanel')"
    :title="leftCollapsed ? t('sidebar.expandPanel') : t('sidebar.collapsePanel')"
    :aria-pressed="!leftCollapsed"
    @click="layoutStore.toggleLeft()"
  >
    <PanelLeft />
  </Button>
  <SystemInfoButton />
</template>
