<script setup lang="ts">
import type { TaskRunSelection, TaskUsage } from "@vela/shared";
import { frameworkLabel } from "@/locales/framework";
import { useI18n } from "vue-i18n";
import { computed } from "vue";
import { useModelsStore } from "@/stores/models";

const props = defineProps<{ selection: Partial<TaskRunSelection>; usage?: TaskUsage }>();
const { t } = useI18n();
const models = useModelsStore();
const target = computed(() => {
  const { framework, providerId, model } = props.selection;
  const provider = models.providers.find(item => item.id === providerId);
  return [frameworkLabel(framework ?? "vela", t), provider?.name ?? providerId, model]
    .filter(Boolean).join(" · ");
});
</script>

<template>
  <span class="block min-w-0 [overflow-wrap:anywhere]">{{ target }}</span>
  <span v-if="usage" class="block text-[var(--color-mut)] tabular-nums">
    <template v-if="usage.reported ?? Boolean(usage.inputTokens || usage.outputTokens)">
      {{ t("chat.band.tokens", { input: usage.inputTokens, output: usage.outputTokens }) }}
      <template v-if="usage.cachedInputTokens != null"> · {{ t("framework.cached") }} {{ usage.cachedInputTokens }}</template>
    </template>
    <template v-else>{{ t("framework.missing") }}</template>
  </span>
</template>
