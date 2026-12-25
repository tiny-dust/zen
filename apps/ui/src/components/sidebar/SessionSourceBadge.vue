<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";

import { Tag } from "@/components/ui/tag";
import type { SessionRecord } from "@vela/shared";

const props = defineProps<{ session: SessionRecord & { source?: string } }>();
const { t } = useI18n();
const source = computed(() => {
  const value = props.session.source;
  return value === "lark" || value === "automation" ? value : null;
});
</script>

<template>
  <Tag
    v-if="source"
    :data-session-source="source"
    size="compact"
    variant="outline"
    class="shrink-0 text-[var(--color-side-item)]"
    :title="t(`sidebar.sessionSource.${source}.title`)"
    :aria-label="t(`sidebar.sessionSource.${source}.title`)"
  >{{ t(`sidebar.sessionSource.${source}.label`) }}</Tag>
</template>
