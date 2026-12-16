<script setup lang="ts">
import { IconChevronRight } from "@tabler/icons-vue";
import { useI18n } from "vue-i18n";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

defineProps<{ count: number }>();
const { t } = useI18n();
</script>

<template>
  <Collapsible v-slot="{ open }">
    <CollapsibleTrigger class="flex min-h-7 w-full items-center gap-1 rounded-[var(--radius-sm)] px-1 text-left text-[length:var(--font-size-xs)] text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)]">
      <IconChevronRight class="size-3.5 flex-none" :class="{ 'rotate-90': open }" aria-hidden="true" />
      {{ t("panels.activitySummary", { n: count }) }}
    </CollapsibleTrigger>
    <CollapsibleContent class="mt-1 grid min-w-0 grid-cols-1 gap-2 rounded-[var(--radius-md)] bg-[var(--color-sunken)] p-2 text-[length:var(--font-size-xs)] text-[var(--color-mut)] [overflow-wrap:anywhere]">
      <slot />
    </CollapsibleContent>
  </Collapsible>
</template>
