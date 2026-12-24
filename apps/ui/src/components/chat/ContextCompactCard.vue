<script setup lang="ts">
import { IconChevronRight as ChevronRight, IconFoldDown as FoldVertical } from "@tabler/icons-vue";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Separator } from "@/components/ui/separator";

const props = defineProps<{
  /** 摘要全文（meta.output） */
  summary: string;
  /** 折叠掉的更早消息条数 */
  compactedCount?: number;
  /** 时间线上的简短标签（meta.summary） */
  label?: string;
}>();

const { t } = useI18n();
const open = ref(false);

const countText = computed(() => {
  const n = props.compactedCount;
  if (n != null && n > 0) {
    return t("chat.compact.compactedCount", { n });
  }
  return props.label || t("chat.compact.fallback");
});
</script>

<template>
  <Collapsible v-model:open="open" class="w-full min-w-0 max-w-[min(100%,72ch)]">
    <Card size="sm" class="gap-0 overflow-hidden py-0">
      <CollapsibleTrigger as-child>
        <Button
          variant="ghost"
          class="compact-head h-auto w-full justify-start gap-2 rounded-none px-3 py-2.5 font-normal"
          :aria-label="open ? t('chat.compact.collapse') : t('chat.compact.expand')"
        >
          <FoldVertical class="size-3.5 shrink-0 text-[var(--color-mut)]" aria-hidden="true" />
          <span class="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-left">
            <span class="text-[13px] font-medium text-[var(--color-txt-strong)]">{{ t("chat.compact.title") }}</span>
            <span class="text-[11px] tabular-nums text-[var(--color-dim)]">{{ countText }}</span>
          </span>
          <ChevronRight
            class="size-3.5 shrink-0 text-[var(--color-dim)] transition-transform duration-[var(--motion-fast)]"
            :class="{ 'rotate-90': open }"
            aria-hidden="true"
          />
        </Button>
      </CollapsibleTrigger>

      <CollapsibleContent>
        <Separator />
        <pre class="m-0 max-h-[280px] overflow-auto whitespace-pre-wrap break-words bg-[var(--color-code-bg)] px-3 py-2.5 font-mono text-[11px] leading-relaxed text-[var(--color-mut)]">{{ summary }}</pre>
      </CollapsibleContent>
    </Card>
  </Collapsible>
</template>

<style scoped>
.compact-head:hover {
  background: var(--color-menu-hover);
}
</style>
