<script setup lang="ts">
import { computed, ref } from "vue";
import { IconCircleCheck as CheckCircle2, IconPencil as Pencil, IconPlus as Plus, IconRefresh as RefreshCw, IconSearch as Search, IconTrash as Trash2 } from "@tabler/icons-vue";
import { useI18n } from "vue-i18n";
import { classes } from "rattail";

import { Tag } from "@/components/ui/tag";
import VendorLogo from "@/components/brand/VendorLogo.vue";
import CapabilityLine from "@/components/settings/CapabilityLine.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";

import type { ProviderModel } from "@vela/shared";

const props = defineProps<{
  models: ProviderModel[];
  providerId: string;
  selectionProviderId: string | null;
  selectionModelId: string | null;
  fetching?: boolean;
}>();

const emit = defineEmits<{
  select: [modelId: string];
  toggleEnabled: [model: ProviderModel, enabled: boolean];
  edit: [model: ProviderModel];
  remove: [model: ProviderModel];
  refresh: [];
  add: [];
}>();

const { t } = useI18n();

const query = ref("");

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) {
    return props.models;
  }
  return props.models.filter(
    (item) => item.name.toLowerCase().includes(q) || item.id.toLowerCase().includes(q),
  );
});

const enabledCount = computed(() => props.models.filter((item) => item.enabled).length);

function rowClass(model: ProviderModel) {
  const selected =
    props.selectionProviderId === props.providerId && props.selectionModelId === model.id;
  return classes(
    "list-row w-full text-[var(--color-txt)] transition-colors",
    [selected, "bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]"],
    [!model.enabled, "opacity-55"],
    [!selected && model.enabled, "hover:bg-[var(--color-menu-hover)]"],
  );
}

function onSelect(model: ProviderModel) {
  if (!model.enabled) {
    return;
  }
  emit("select", model.id);
}
</script>

<template>
  <section class="flex min-w-0 flex-col gap-2 pt-2.5 pb-1">
    <div class="flex items-center justify-between gap-2">
      <span class="flex items-center gap-1.5 text-[length:var(--font-size-sm)] text-[var(--color-txt-strong)]">
        <CheckCircle2 v-if="enabledCount > 0" class="size-3.5 flex-none text-[var(--color-add)]" aria-hidden="true" />
        {{ t("settings.models.modelCount", { enabled: enabledCount, total: models.length }) }}
      </span>
      <div class="flex items-center gap-1">
        <Button variant="outline" size="sm" @click="emit('add')">
          <Plus data-icon="inline-start" />
          {{ t("settings.models.addModel") }}
        </Button>
        <Button
          variant="outline"
          size="sm"
          :aria-label="t('settings.models.refreshModelsAria')"
          :disabled="fetching"
          @click="emit('refresh')"
        >
          <RefreshCw :class="fetching ? 'animate-spin' : ''" />
          {{ t("settings.models.refreshModels") }}
        </Button>
      </div>
    </div>

    <div class="relative">
      <Search
        class="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-[var(--color-mut)]"
        aria-hidden="true"
      />
      <Input
        v-model="query"
        class="h-8 pl-7 text-[length:var(--font-size-sm)]"
        :placeholder="t('settings.models.searchModelPlaceholder')"
      />
    </div>

    <ul
      v-if="filtered.length"
      class="m-0 flex list-none flex-col divide-y divide-[var(--color-line-soft)] overflow-hidden rounded-[8px] border border-[var(--color-line)] bg-[var(--color-sunken)]"
    >
      <li
        v-for="model in filtered"
        :key="model.id"
        :class="[rowClass(model), 'items-start gap-1 px-2.5 py-1.5 hover:bg-[var(--color-menu-hover)]']"
      >
        <!-- 两行：上行名称 + 能力徽标，下行模型 id 与上下文/输出上限 -->
        <Button
          variant="ghost"
          class="mt-0.5 flex h-auto min-w-0 flex-1 flex-col items-start gap-0.5 px-0 text-left font-normal hover:bg-transparent dark:hover:bg-transparent"
          :disabled="!model.enabled"
          @click="onSelect(model)"
        >
          <span class="flex min-w-0 max-w-full items-center gap-1.5">
            <VendorLogo :vendor="model.id" :size="16" class="flex-none" />
            <span class="truncate text-[length:var(--font-size-sm)] font-medium text-[var(--color-txt-strong)]">
              {{ model.name }}
            </span>
            <Tag size="compact" variant="outline"
              v-if="model.custom"
              class="border-[var(--color-line-strong)] text-[var(--color-mut)]"
            >
              {{ t("settings.models.customTag") }}
            </Tag>
            <CapabilityLine :capabilities="model.capabilities" class="shrink-0" />
          </span>
          <span
            class="flex min-w-0 max-w-full items-center gap-1.5 pl-6 text-[length:var(--font-size-xs)] text-[var(--color-dim)]"
          >
            <span
              v-if="model.id !== model.name"
              class="truncate font-[family-name:var(--font-mono)]"
            >
              {{ model.id }}
            </span>
            <CapabilityLine :capabilities="model.capabilities" show-limits class="shrink-0" />
          </span>
        </Button>
        <Switch
          class="mt-1 shrink-0 scale-90 data-checked:bg-[var(--color-add)]"
          :model-value="model.enabled"
          :aria-label="t('settings.models.enableModelAria')"
          @update:model-value="(next) => emit('toggleEnabled', model, next === true)"
        />
        <Button
          variant="ghost"
          size="icon-sm"
          class="shrink-0 text-[var(--color-mut)] hover:text-[var(--color-txt-strong)]"
          :aria-label="t('settings.models.editModel')"
          :title="t('settings.models.editModel')"
          @click="emit('edit', model)"
        >
          <Pencil class="size-3.5" />
        </Button>
        <!-- 仅手动添加的模型可删除；供应商拉取的模型用开关控制启用 -->
        <Button
          v-if="model.custom"
          variant="ghost"
          size="icon-sm"
          class="shrink-0 text-[var(--color-mut)] hover:text-[var(--color-err)]"
          :aria-label="t('settings.models.deleteModel')"
          :title="t('settings.models.deleteModel')"
          @click="emit('remove', model)"
        >
          <Trash2 class="size-3.5" />
        </Button>
      </li>
    </ul>
    <p v-else class="m-0 p-3 text-center text-[12px] text-[var(--color-mut)]">{{ t("settings.models.noMatch") }}</p>
  </section>
</template>
