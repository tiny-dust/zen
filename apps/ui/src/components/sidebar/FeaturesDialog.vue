<script setup lang="ts">
import { IconBlocks as Blocks, IconCircleCheck as CircleCheck, IconCircleOff as CircleOff, IconLoader2 as Loader2, IconRefresh as RefreshCw } from "@tabler/icons-vue";
import { onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import { Tag } from "@/components/ui/tag";
import { Button } from "@/components/ui/button";

import type { FeatureStatus } from "@vela/shared";

const { t, te } = useI18n();

const loading = ref(false);
const errorMsg = ref("");
const entries = ref<FeatureStatus[]>([]);

async function loadList() {
  const zen = window.vela;
  if (!zen?.features) {
    errorMsg.value = t("features.loadFailed", { error: "features API unavailable" });
    return;
  }
  loading.value = true;
  errorMsg.value = "";
  try {
    const result = await zen.features.list();
    // IPC 返回纯对象；落本地 ref 前浅拷贝，避免后续引用被复用
    entries.value = (result.entries ?? []).map((item) => ({ ...item }));
  } catch (error) {
    errorMsg.value = t("features.loadFailed", { error: error instanceof Error ? error.message : String(error) });
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadList();
});

/** i18n 优先（按条目 id），缺失回退注册表兜底文案 */
function nameOf(entry: FeatureStatus): string {
  return te(`features.catalog.${entry.id}.name`) ? t(`features.catalog.${entry.id}.name`) : entry.name;
}

function descOf(entry: FeatureStatus): string {
  return te(`features.catalog.${entry.id}.desc`) ? t(`features.catalog.${entry.id}.desc`) : entry.description;
}

function categoryLabel(entry: FeatureStatus): string {
  return te(`features.category.${entry.category}`) ? t(`features.category.${entry.category}`) : entry.category;
}

function statusLabel(entry: FeatureStatus): string {
  if (entry.available) {
    return t("features.statusAvailable");
  }
  return entry.reason === "unsupported-platform"
    ? t("features.statusUnsupportedPlatform")
    : t("features.statusNotInstalled");
}

function hintOf(entry: FeatureStatus): string {
  return entry.reason === "unsupported-platform"
    ? t("features.unsupportedPlatformHint")
    : t("features.notInstalledHint");
}

function usageOf(entry: FeatureStatus): string {
  return te(`features.catalog.${entry.id}.usage`)
    ? t(`features.catalog.${entry.id}.usage`)
    : entry.usage;
}
</script>

<template>
  <section class="flex h-full min-h-0 flex-col overflow-hidden">
    <header class="flex flex-none items-start gap-3 px-6 pb-3 pt-5">
      <div class="min-w-0 flex-1">
        <h2 class="m-0 truncate text-[16px] font-semibold text-[var(--color-txt-strong)]">
          {{ t("features.title") }}
        </h2>
        <p class="m-0 truncate text-[12px] text-[var(--color-mut)]">{{ t("features.desc") }}</p>
      </div>
      <Button variant="ghost" size="sm" class="flex-none" :disabled="loading" @click="loadList">
        <Loader2 v-if="loading" class="size-3.5 animate-spin" data-icon="inline-start" />
        <RefreshCw v-else :size="13" data-icon="inline-start" />
        {{ t("features.refresh") }}
      </Button>
    </header>

    <div class="min-h-0 flex-1 overflow-y-auto px-6 py-5">
      <p v-if="errorMsg" class="m-0 text-[12px] text-[var(--color-danger-fg)]">{{ errorMsg }}</p>
      <div v-else-if="entries.length" class="flex flex-col gap-1.5">
        <div
          v-for="entry in entries"
          :key="entry.id"
          class="flex items-start gap-2 rounded-lg border border-[var(--color-line)] px-3 py-2"
          :class="entry.available ? '' : 'opacity-70'"
        >
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-1.5">
              <span
                class="text-[12px] font-medium"
                :class="entry.available ? 'text-[var(--color-txt-strong)]' : 'text-[var(--color-mut)]'"
              >
                {{ nameOf(entry) }}
              </span>
              <Tag size="compact" variant="secondary">
                {{ categoryLabel(entry) }}
              </Tag>
              <Tag
                size="compact"
                :class="
                  entry.available
                    ? 'border-transparent bg-[color-mix(in_srgb,var(--color-ok)_14%,transparent)]! text-[var(--color-ok)]!'
                    : ''
                "
                variant="outline"
              >
            <template #icon>
              <CircleCheck v-if="entry.available" data-icon="inline-start" />
                <CircleOff v-else data-icon="inline-start" />
            </template>
            {{ statusLabel(entry) }}
              </Tag>
            </div>
            <p class="m-0 mt-0.5 text-[11px] text-[var(--color-mut)]">{{ descOf(entry) }}</p>
            <p v-if="entry.available" class="m-0 mt-1 text-[11px] text-[var(--color-txt)]">
              <span class="text-[var(--color-dim)]">{{ t("features.usageLabel") }}</span>
              {{ usageOf(entry) }}
            </p>
            <p v-if="!entry.available" class="m-0 mt-0.5 text-[10px] text-[var(--color-dim)]">
              {{ hintOf(entry) }}
            </p>
          </div>
          <Blocks class="mt-0.5 size-4 flex-none text-[var(--color-dim)]" aria-hidden="true" />
        </div>
      </div>
      <p v-else-if="!loading" class="m-0 text-[12px] text-[var(--color-dim)]">
        {{ t("common.empty") }}
      </p>
    </div>
  </section>
</template>
