<script setup lang="ts">
import { computed, ref } from "vue";
import { IconPlus as Plus, IconSearch as Search } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { useI18n } from "vue-i18n";
import { classes } from "rattail";

import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import VendorLogo from "@/components/brand/VendorLogo.vue";
import PhaseModelSection from "@/components/settings/PhaseModelSection.vue";
import ProviderDetail from "@/components/settings/ProviderDetail.vue";
import ProviderEditor from "@/components/settings/ProviderEditor.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toPlain } from "@/lib/utils";
import { useModelsStore } from "@/stores/models";

import type {
  ModelCapabilities,
  ProviderModel,
  ProviderProtocol,
  ProviderSummary,
} from "@vela/shared";

type Mode = "view" | "add" | "add-codex";

const { t } = useI18n();
const modelsStore = useModelsStore();
const { providers, activeProvider, activeProviderId, selection, error, fetching } =
  storeToRefs(modelsStore);

const mode = ref<Mode>("view");
/** 左栏搜索：按名称/协议过滤，命中后仍按启用状态分组 */
const providerQuery = ref("");
const visibleProviders = computed(() => {
  const q = providerQuery.value.trim().toLowerCase();
  if (!q) return providers.value;
  return providers.value.filter(
    (provider) =>
      provider.name.toLowerCase().includes(q) || provider.protocol.toLowerCase().includes(q),
  );
});
const providerGroups = computed(() => [
  {
    key: "enabled",
    label: t("settings.models.groupEnabled"),
    items: visibleProviders.value.filter((provider) => provider.enabled),
  },
  {
    key: "disabled",
    label: t("settings.models.groupDisabled"),
    items: visibleProviders.value.filter((provider) => !provider.enabled),
  },
]);
const codexLoginPending = ref(false);
const codexError = ref<string | null>(null);
const codexAccountProvider = computed(() => providers.value.find((provider) =>
  provider.authMode === "chatgpt-oauth",
));
const codexApiProvider = computed(() => providers.value.find((provider) =>
  provider.authMode !== "chatgpt-oauth" &&
  provider.protocol === "openai-responses" &&
  /^https:\/\/api\.openai\.com\/v1\/?$/i.test(provider.baseUrl),
));
const providerToRemove = ref(false);
const removing = ref(false);
const modelToRemove = ref<ProviderModel | null>(null);
const removingModel = ref(false);

const providerRemoveDesc = computed(() => {
  const provider = activeProvider.value;
  if (!provider) {
    return "";
  }
  const tail = provider.models.length
    ? t("settings.models.removeProviderTail", { n: provider.models.length })
    : "";
  return t("settings.models.removeProviderDesc", { name: provider.name, tail });
});

function startAdd() {
  codexError.value = null;
  mode.value = "add";
}

function onCodexConnect() {
  codexError.value = null;
  if (codexApiProvider.value) {
    selectProvider(codexApiProvider.value);
    return;
  }
  mode.value = "add-codex";
}

async function onCodexAccount() {
  if (codexAccountProvider.value) {
    selectProvider(codexAccountProvider.value);
    return;
  }
  const zen = window.vela;
  if (!zen?.models || codexLoginPending.value) return;
  codexError.value = null;
  codexLoginPending.value = true;
  try {
    const provider = await modelsStore.addProvider({
      name: "Codex",
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      authMode: "chatgpt-oauth",
    });
    if (provider) {
      selectProvider(provider);
    } else {
      codexError.value = modelsStore.error ?? t("settings.models.codexLoginFailed");
    }
  } finally {
    codexLoginPending.value = false;
  }
}

async function onCodexAuthorized(providerId: string) {
  codexError.value = null;
  const result = await modelsStore.refreshFromProvider(providerId);
  if (!result) {
    codexError.value = modelsStore.error ?? t("settings.models.codexModelRefreshFailed");
  }
  await modelsStore.refresh();
  modelsStore.setActiveProvider(providerId);
  mode.value = "view";
}

function selectProvider(provider: ProviderSummary) {
  codexError.value = null;
  modelsStore.setActiveProvider(provider.id);
  mode.value = "view";
}

function railClass(id: string) {
  return classes(
    "flex min-h-[var(--control-h)] items-center gap-2 rounded-[var(--radius-sm)] px-2 text-[var(--color-txt)] transition-colors hover:bg-[var(--color-menu-hover)]",
    [id === activeProviderId.value && mode.value === "view", "bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]"],
    [!providers.value.find((p) => p.id === id)?.enabled, "text-[var(--color-mut)]"],
  );
}

async function onSaveProvider(patch: {
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey?: string;
  userAgent?: string;
  enabled: boolean;
}) {
  const providerId = activeProviderId.value;
  if (!providerId) {
    return;
  }
  await modelsStore.updateProvider(providerId, patch);
}

async function onRefreshModels() {
  const provider = activeProvider.value;
  if (!provider) {
    return;
  }
  const { id: providerId, authMode } = provider;
  const result = await modelsStore.refreshFromProvider(providerId);
  const currentProvider = providers.value.find((item) => item.id === providerId);
  if (!result || !currentProvider) {
    return;
  }
  if (authMode === "chatgpt-oauth") {
    await modelsStore.refresh();
    return;
  }
  const known = new Set(currentProvider.models.map((item) => item.id));
  const pending = result.models
    .filter((item) => !known.has(item.id))
    .map((item) => ({
      id: item.id,
      name: item.name || undefined,
      enabled: true,
      custom: false,
      capabilities: item.capabilities,
    }));
  // 中转网关一次拉回上百个模型：批量导入一次 IPC，逐条加会 O(n²) 重载
  if (pending.length) {
    await modelsStore.addModels({ providerId, models: pending });
  }
  await modelsStore.refresh();
}

async function onSelectModel(modelId: string) {
  const providerId = activeProviderId.value;
  if (!providerId) {
    return;
  }
  await modelsStore.select(providerId, modelId);
}

async function onToggleModelEnabled(model: ProviderModel, next: boolean) {
  const providerId = activeProviderId.value;
  if (!providerId) {
    return;
  }
  await modelsStore.updateModel({
    providerId,
    id: model.id,
    enabled: next,
    name: model.name,
    capabilities: model.capabilities ? toPlain(model.capabilities) : undefined,
  });
}

async function onAddModel(payload: {
  id: string;
  name: string;
  custom: boolean;
  capabilities: ModelCapabilities;
}) {
  const providerId = activeProviderId.value;
  if (!providerId) {
    return;
  }
  await modelsStore.addModel({
    providerId,
    id: payload.id,
    name: payload.name,
    enabled: true,
    custom: payload.custom,
    capabilities: payload.capabilities,
  });
}

async function onUpdateModel(payload: {
  id: string;
  name: string;
  capabilities: ModelCapabilities;
}) {
  const providerId = activeProviderId.value;
  if (!providerId) {
    return;
  }
  await modelsStore.updateModel({
    providerId,
    id: payload.id,
    name: payload.name,
    capabilities: payload.capabilities,
  });
}

async function confirmRemoveProvider() {
  const providerId = activeProviderId.value;
  if (!providerId) {
    return;
  }
  removing.value = true;
  await modelsStore.removeProvider(providerId);
  removing.value = false;
  providerToRemove.value = false;
  mode.value = "view";
}

/** 删除模型（仅手动添加的自定义模型入口可触达），落库不可撤销，需二次确认 */
async function confirmRemoveModel() {
  const providerId = activeProviderId.value;
  const model = modelToRemove.value;
  if (!providerId || !model) {
    return;
  }
  removingModel.value = true;
  await modelsStore.removeModel(providerId, model.id);
  removingModel.value = false;
  modelToRemove.value = null;
}
</script>

<template>
  <!-- 阶段模型（Plan / Act）全局默认：置于供应商主从网格之上 -->
  <PhaseModelSection />

  <section class="grid items-start gap-3.5 grid-cols-[minmax(0,1fr)] @[610px]/settings:grid-cols-[208px_minmax(0,1fr)]">
    <aside class="flex min-w-0 flex-col overflow-hidden rounded-[10px] border border-[var(--color-line)] bg-[var(--color-settings-card)]" :aria-label="t('settings.models.providerListAria')">
      <div class="flex items-center gap-1 border-b border-[var(--color-line)] px-2 py-1.5">
        <div class="relative min-w-0 flex-1">
          <Search
            class="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-[var(--color-mut)]"
            aria-hidden="true"
          />
          <Input
            v-model="providerQuery"
            class="h-7 pl-6 text-[12px]"
            :aria-label="t('settings.models.searchProviderPlaceholder')"
            :placeholder="t('settings.models.searchProviderPlaceholder')"
          />
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          class="flex-none"
          :aria-label="t('settings.models.addProvider')"
          :title="t('settings.models.addProvider')"
          @click="startAdd"
        >
          <Plus />
        </Button>
      </div>
      <div class="flex max-h-[min(38vh,280px)] min-h-0 flex-auto flex-col gap-0.5 overflow-auto p-[5px] @[610px]/settings:max-h-[60vh]">
        <template v-for="group in providerGroups" :key="group.key">
          <div v-if="group.items.length" class="flex items-center gap-1 px-1 pt-1 pb-0.5">
            <span class="text-[11px] text-[var(--color-mut)]">{{ group.label }}</span>
            <span class="font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-dim)]">
              {{ group.items.length }}
            </span>
          </div>
          <Button
            v-for="provider in group.items"
            :key="provider.id"
            variant="ghost"
            :class="[railClass(provider.id), 'h-auto font-normal dark:hover:bg-[var(--color-menu-hover)]']"
            :aria-current="provider.id === activeProviderId && mode === 'view' ? 'true' : undefined"
            :title="provider.name"
            @click="selectProvider(provider)"
          >
            <VendorLogo :vendor="provider.name" :size="16" />
            <span class="min-w-0 flex-1 truncate text-[12px]">{{ provider.name }}</span>
            <span
              class="size-1.5 flex-none rounded-full"
              :class="provider.enabled ? 'bg-[var(--color-add)]' : 'border border-[var(--color-line-strong)]'"
              :title="provider.enabled ? t('settings.models.enabled') : t('settings.models.disabled')"
            />
          </Button>
        </template>
        <p v-if="!providers.length" class="m-0 px-2 py-1.5 text-[12px] text-[var(--color-dim)]">{{ t("settings.models.noProviders") }}</p>
        <p v-else-if="!visibleProviders.length" role="status" class="m-0 px-2 py-1.5 text-[12px] text-[var(--color-dim)]">{{ t("settings.models.noMatchProviders") }}</p>
      </div>
      <div class="border-t border-[var(--color-line)] p-[5px]">
        <DropdownMenu>
          <DropdownMenuTrigger as-child>
            <Button
              variant="ghost"
              class="h-7 w-full justify-start gap-1.5 px-2 text-[12px] font-normal text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)]"
            >
              <Plus class="size-3.5" aria-hidden="true" />
              {{ t("settings.models.addProvider") }}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" class="w-[240px]">
            <DropdownMenuItem @select="startAdd">
              {{ t("settings.models.newProvider") }}
            </DropdownMenuItem>
            <DropdownMenuItem :disabled="codexLoginPending" @select="onCodexConnect">
              {{ t("settings.models.codexApiKeyChoice") }}
            </DropdownMenuItem>
            <DropdownMenuItem :disabled="codexLoginPending" @select="onCodexAccount">
              {{ t(codexAccountProvider ? "settings.models.codexAccountExisting" : "settings.models.codexAccountChoice") }}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </aside>

    <div class="flex min-w-0 flex-col gap-2.5">
      <p v-if="codexError || error" class="m-0 text-[12px] text-[var(--color-err)]" role="alert">{{ codexError ?? error }}</p>

      <ProviderEditor
        v-if="mode === 'add' || mode === 'add-codex'"
        :key="mode"
        :provider="null"
        :codex-preset="mode === 'add-codex'"
        @saved="mode = 'view'"
        @cancel="mode = 'view'"
      />

      <div v-else-if="activeProvider" class="min-w-0 rounded-[10px] border border-[var(--color-line)] bg-[var(--color-settings-card)] p-3.5">
        <ProviderDetail
          :provider="activeProvider"
          :fetching="fetching"
          :selection-provider-id="selection.providerId"
          :selection-model-id="selection.modelId"
          @save="onSaveProvider"
          @refresh-models="onRefreshModels"
          @authorized="onCodexAuthorized"
          @remove-provider="providerToRemove = true"
          @select-model="onSelectModel"
          @toggle-model-enabled="onToggleModelEnabled"
          @add-model="onAddModel"
          @update-model="onUpdateModel"
          @remove-model="modelToRemove = $event"
        />
      </div>

      <div v-else class="min-w-0 rounded-[10px] border border-[var(--color-line)] bg-[var(--color-settings-card)] p-3.5">
        <p class="m-0 px-2 py-2.5 text-[12px] text-[var(--color-mut)]">
          {{ t("settings.models.emptyHint") }}
        </p>
      </div>
    </div>

    <ConfirmDialog
      :open="providerToRemove"
      :title="t('settings.models.removeProviderTitle')"
      :description="providerRemoveDesc"
      :confirm-label="t('settings.models.removeProviderConfirm')"
      :pending="removing"
      @update:open="providerToRemove = $event"
      @confirm="confirmRemoveProvider"
    />

    <ConfirmDialog
      :open="!!modelToRemove"
      :title="t('settings.models.removeModelTitle', { name: modelToRemove?.name ?? '' })"
      :description="t('settings.models.removeModelDesc')"
      :confirm-label="t('settings.models.removeModelConfirm')"
      :pending="removingModel"
      @update:open="(value) => { if (!value) modelToRemove = null; }"
      @confirm="confirmRemoveModel"
    />
  </section>
</template>
