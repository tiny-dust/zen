<script setup lang="ts">
import { IconCopy, IconFolder } from "@tabler/icons-vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";

const props = defineProps<{ name: string; path?: string }>();
const { t } = useI18n();

async function copyPath() {
  if (!props.path) return;
  try {
    await navigator.clipboard.writeText(props.path);
    toast.ok(t("common.copied"));
  } catch {
    toast.err(t("panels.copyClipboardFailed"));
  }
}
</script>

<template>
  <div class="flex min-w-0 items-center gap-2">
    <IconFolder class="size-4 shrink-0 text-[var(--color-accent)]" aria-hidden="true" />
    <div class="min-w-0 flex-1">
      <h2 class="m-0 truncate text-[14px] font-semibold leading-5 text-[var(--color-txt-strong)]" :title="name">{{ name }}</h2>
      <p v-if="path" class="m-0 truncate font-[family-name:var(--font-mono)] text-[12px] leading-5 text-[var(--color-mut)]" data-select-text :title="path">{{ path }}</p>
    </div>
    <Button v-if="path" variant="ghost" size="icon-xs" :title="t('panels.copyAbsolutePath')" :aria-label="t('panels.copyAbsolutePath')" @click="copyPath">
      <IconCopy class="size-3.5 text-[var(--color-mut)]" />
    </Button>
  </div>
</template>
