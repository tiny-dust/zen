<script setup lang="ts">
import { IconPuzzle } from "@tabler/icons-vue";
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import ResourceNotice from "@/components/base/ResourceNotice.vue";
import { pluginPanels } from "@/lib/plugin-extensions";

const props = defineProps<{ panelId: string }>();
const { t } = useI18n();

const panel = computed(() => pluginPanels.value.find((item) => item.id === props.panelId));
</script>

<template>
  <div v-if="panel" class="flex h-full min-h-0 min-w-0 flex-1 flex-col">
    <div class="flex h-9 flex-none items-center justify-between gap-2 border-b border-[var(--color-line-soft)] px-3">
      <span class="truncate text-[12px] font-medium text-[var(--color-txt-strong)]">{{ panel.title }}</span>
      <span class="truncate text-[11px] text-[var(--color-dim)]">{{ panel.pluginName }}</span>
    </div>
    <iframe
      class="h-full w-full min-h-0 flex-1 border-0 bg-[var(--color-panel)]"
      :title="panel.title"
      :srcdoc="panel.html"
      sandbox="allow-scripts allow-forms allow-popups"
    />
  </div>
  <ResourceNotice v-else :icon="IconPuzzle" :title="t('plugins.panelUnavailable')" />
</template>
