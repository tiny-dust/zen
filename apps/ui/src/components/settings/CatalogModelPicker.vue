<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { IconChevronDown as ChevronDown, IconChevronRight as ChevronRight, IconLoader2 as Loader2, IconPlus as Plus, IconRefresh as RefreshCw, IconSearch as Search } from "@tabler/icons-vue";
import { useI18n } from "vue-i18n";

import CapabilityLine from "@/components/settings/CapabilityLine.vue";
import VendorLogo from "@/components/brand/VendorLogo.vue";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useModelsStore } from "@/stores/models";

import type { CatalogModel } from "@vela/shared";

const props = defineProps<{
  open: boolean;
  knownIds?: Set<string>;
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
  pickCustom: [prefillId: string];
  pickTemplate: [model: CatalogModel];
}>();

const { t } = useI18n();
const modelsStore = useModelsStore();
const query = ref("");
const expanded = ref<Set<string>>(new Set());
const allModels = ref<CatalogModel[]>([]);
const refreshMessage = ref<string | null>(null);
const refreshFailed = ref(false);

const updatedAtLabel = computed(() => {
  const ts = modelsStore.catalogUpdatedAt;
  if (!ts) {
    return "";
  }
  const date = new Date(ts);
  const sameDay = new Date().toDateString() === date.toDateString();
  const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return sameDay
    ? t("settings.models.catalogToday", { time })
    : date.toLocaleDateString(undefined, { month: "numeric", day: "numeric" });
});

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) {
    return allModels.value;
  }
  return allModels.value.filter(
    (item) =>
      item.name.toLowerCase().includes(q) ||
      item.id.toLowerCase().includes(q) ||
      item.vendorLabel.toLowerCase().includes(q),
  );
});

const groups = computed(() => {
  const map = new Map<string, { vendor: string; label: string; models: CatalogModel[] }>();
  for (const item of filtered.value) {
    const group = map.get(item.vendor) ?? {
      vendor: item.vendor,
      label: item.vendorLabel,
      models: [],
    };
    group.models.push(item);
    map.set(item.vendor, group);
  }
  // 组内模型按发布日期倒序（最新发布在前，无日期的排最后）；
  // 厂商分组也按组内最新发布排序，让「有新模型」的厂商整体靠前
  const result = [...map.values()].map((group) => ({
    ...group,
    models: [...group.models].sort(byReleaseDateDesc),
  }));
  return result.sort(
    (a, b) =>
      releaseTimestamp(a.models[0]) - releaseTimestamp(b.models[0]),
  );
});

/** 发布日期倒序比较器：无日期视为最早 */
function byReleaseDateDesc(a: CatalogModel, b: CatalogModel): number {
  return releaseTimestamp(b) - releaseTimestamp(a) || a.id.localeCompare(b.id);
}

/** releaseDate（YYYY-MM-DD）→ 可比较时间戳；缺省为 0（排最后） */
function releaseTimestamp(model?: CatalogModel): number {
  if (!model?.releaseDate) {
    return 0;
  }
  return Date.parse(model.releaseDate) || 0;
}

function toggleGroup(vendor: string) {
  const next = new Set(expanded.value);
  if (next.has(vendor)) {
    next.delete(vendor);
  } else {
    next.add(vendor);
  }
  expanded.value = next;
}

function isKnown(model: CatalogModel) {
  return props.knownIds?.has(model.id) ?? false;
}

async function load() {
  const rows = await modelsStore.loadCatalogModels();
  allModels.value = rows;
  void modelsStore.loadCatalogUpdatedAt();
  // 默认展开有结果的第一家
  if (!expanded.value.size && rows.length) {
    const first = rows[0];
    if (first) {
      expanded.value = new Set([first.vendor]);
    }
  }
}

/** 一键实时更新目录（models.dev）：成功提示数量，失败提示保留旧目录 */
async function onRefresh() {
  if (modelsStore.refreshingCatalog) {
    return;
  }
  refreshMessage.value = null;
  refreshFailed.value = false;
  try {
    const count = await modelsStore.refreshCatalog();
    if (count !== null) {
      refreshMessage.value = t("settings.models.updatedCount", { count });
      // 新目录可能新增/移除厂商分组，重置展开状态让默认展开逻辑重新生效
      expanded.value = new Set();
      await load();
    }
  } catch (err) {
    refreshFailed.value = true;
    refreshMessage.value =
      err instanceof Error ? err.message : t("settings.models.updateFailedKeep");
  }
}

watch(
  () => props.open,
  (next) => {
    if (next) {
      query.value = "";
      void load();
    }
  },
);

watch(query, () => {
  // 搜索时自动展开所有命中组
  if (!query.value.trim()) {
    return;
  }
  expanded.value = new Set(groups.value.map((g) => g.vendor));
});

onMounted(() => {
  void modelsStore.loadCatalogVendors();
});
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent
      data-large-panel="true"
      class="flex w-[min(920px,calc(100vw-32px))] max-h-[min(720px,calc(100vh-48px))] flex-col gap-0 pt-3.5"
    >
      <DialogHeader class="sr-only absolute h-px w-px overflow-hidden p-0 m-[-1px]">
        <DialogTitle>{{ t("settings.models.pickerTitle") }}</DialogTitle>
      </DialogHeader>

      <div class="flex items-center gap-2 border-b border-[var(--color-line)] px-3 py-2">
        <Search class="size-[15px] shrink-0 text-[var(--color-mut)]" aria-hidden="true" />
        <Input
          v-model="query"
          class="h-7 border-0 bg-transparent p-0 text-[13px] shadow-none"
          :placeholder="t('settings.models.pickerSearchPlaceholder')"
          @keydown.enter.prevent="emit('pickCustom', query.trim())"
        />
      </div>

      <div class="border-b border-[var(--color-line)] px-2 pb-2 pt-1.5">
        <Button
          variant="ghost"
          class="h-auto flex w-full items-start gap-2.5 whitespace-normal rounded-[10px] px-2 py-2.5 text-left font-normal hover:bg-[var(--color-menu-hover)] dark:hover:bg-[var(--color-menu-hover)]"
          @click="emit('pickCustom', query.trim())"
        >
          <Plus class="mt-0.5 size-4 shrink-0 text-[var(--color-mut)]" />
          <div>
            <div class="text-[13px] text-[var(--color-txt-strong)]">{{ t("settings.models.addCustomModel") }}</div>
            <p class="m-0 mt-0.5 text-[12px] text-[var(--color-mut)]">
              {{ t("settings.models.addCustomModelDesc") }}
            </p>
          </div>
        </Button>
        <div class="flex items-center justify-between px-2 pb-1 pt-2">
          <div>
            <div class="text-[12px] text-[var(--color-txt-strong)]">{{ t("settings.models.createFromTemplate") }}</div>
            <p class="m-0 mt-0.5 text-[11px] text-[var(--color-mut)]">
              {{
                t("settings.models.templateSource", {
                  updated: updatedAtLabel
                    ? t("settings.models.catalogUpdated", { label: updatedAtLabel })
                    : "",
                })
              }}
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            class="h-7 shrink-0 gap-1.5 rounded-lg px-2 text-[12px] font-normal"
            :disabled="modelsStore.refreshingCatalog"
            :title="modelsStore.refreshingCatalog ? t('settings.models.updatingTitle') : t('settings.models.refreshCatalogTitle')"
            @click="onRefresh"
          >
            <Loader2 v-if="modelsStore.refreshingCatalog" class="size-3.5 animate-spin" aria-hidden="true" />
            <RefreshCw v-else class="size-3.5" aria-hidden="true" />
            {{ modelsStore.refreshingCatalog ? t("settings.models.updating") : t("settings.models.updateAction") }}
          </Button>
        </div>
        <p
          v-if="refreshMessage"
          class="m-0 px-2 pb-1 text-[11px]"
          :class="refreshFailed ? 'text-[var(--color-danger-fg)]' : 'text-[var(--color-mut)]'"
        >
          {{ refreshMessage }}
        </p>
      </div>

      <div class="max-h-[min(420px,55vh)] overflow-auto px-2 pb-2.5 pt-1">
        <div v-for="group in groups" :key="group.vendor">
          <Button
            variant="ghost"
            class="h-auto flex min-h-9 w-full items-center justify-start gap-2 rounded-lg px-2 text-left font-normal hover:bg-[var(--color-menu-hover)] dark:hover:bg-[var(--color-menu-hover)]"
            @click="toggleGroup(group.vendor)"
          >
            <ChevronDown
              v-if="expanded.has(group.vendor)"
              class="size-3.5 shrink-0 text-[var(--color-mut)]"
            />
            <ChevronRight v-else class="size-3.5 shrink-0 text-[var(--color-mut)]" />
            <VendorLogo :vendor="group.vendor" :size="18" />
            <span class="min-w-0 flex-1 truncate text-[13px] text-[var(--color-txt-strong)]">
              {{ group.label }}
            </span>
            <span class="font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-dim)]">
              {{ group.models.length }}
            </span>
          </Button>
          <div
            v-if="expanded.has(group.vendor)"
            class="ml-[26px] flex flex-col gap-0.5 border-l border-[var(--color-line-soft)] pb-1.5 pl-1.5 pt-0.5"
          >
            <Button
              v-for="model in group.models"
              :key="model.modelKey"
              variant="ghost"
              class="h-auto flex w-full flex-col items-start gap-[3px] whitespace-normal rounded-lg px-2 py-2 text-left font-normal hover:bg-[var(--color-menu-hover)] dark:hover:bg-[var(--color-menu-hover)] disabled:hover:bg-transparent disabled:opacity-100"
              :class="isKnown(model) ? 'opacity-50' : ''"
              :disabled="isKnown(model)"
              @click="emit('pickTemplate', model)"
            >
              <div class="flex items-center gap-1.5 text-[13px] text-[var(--color-txt-strong)]">
                {{ model.name }}
                <span v-if="isKnown(model)" class="text-[11px] text-[var(--color-mut)]">{{ t("settings.models.addedTag") }}</span>
                <span
                  v-if="model.releaseDate"
                  class="shrink-0 font-[family-name:var(--font-mono)] text-[10px] text-[var(--color-dim)]"
                >
                  {{ model.releaseDate }}
                </span>
              </div>
              <div class="font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-mut)]">
                {{ model.id }}
              </div>
              <CapabilityLine :capabilities="model.capabilities" />
            </Button>
          </div>
        </div>
        <p v-if="!groups.length" class="m-0 px-2 py-3 text-[12px] text-[var(--color-mut)]">
          {{ t("settings.models.noMatchCustom") }}
        </p>
      </div>
    </DialogContent>
  </Dialog>
</template>
