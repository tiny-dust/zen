<script setup lang="ts">
import ResourceNotice from "@/components/base/ResourceNotice.vue";
import { IconPackageImport, IconPuzzle, IconRefresh, IconTrash } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import type { LocalPlugin } from "@vela/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Tag } from "@/components/ui/tag";
import { useAgentStore } from "@/stores/agent";
import { usePluginsStore } from "@/stores/plugins";

const { t } = useI18n();
const agent = useAgentStore();
const pluginsStore = usePluginsStore();
const { plugins, busy, error: storeError } = storeToRefs(pluginsStore);
const query = ref("");
const review = ref<LocalPlugin>();
const uninstallTarget = ref<LocalPlugin>();
const failed = ref("");

const filtered = computed(() => {
  const search = query.value.trim().toLowerCase();
  return plugins.value.filter(p => [p.name, p.id, p.marketplace ?? "", p.description, ...p.skills, ...p.servers, ...p.hostOnly]
    .some(value => value.toLowerCase().includes(search)));
});

function extensionsOf(item: LocalPlugin): string[] {
  const ext = item.extensions;
  if (!ext) return [];
  const labels: string[] = [];
  if (ext.panels?.length) labels.push(t("plugins.ext.panels", { n: ext.panels.length }));
  if (ext.theme) labels.push(t("plugins.ext.theme"));
  if (ext.icons && Object.keys(ext.icons).length) labels.push(t("plugins.ext.icons"));
  if (ext.codeThemes?.length) labels.push(t("plugins.ext.codeThemes", { n: ext.codeThemes.length }));
  return labels;
}

function hasCapabilities(item: LocalPlugin): boolean {
  return item.skills.length > 0 || item.servers.length > 0 || extensionsOf(item).length > 0;
}

async function update(item?: LocalPlugin) {
  if (busy.value) return;
  failed.value = "";
  try {
    if (item) {
      const ok = await pluginsStore.setEnabled(item, !item.enabled);
      if (!ok) {
        failed.value = storeError.value || t("plugins.error");
        return;
      }
      if (agent.skills.length || item.skills.length || item.servers.length || plugins.value.some(p => p.enabled)) {
        await agent.refreshSkills();
      }
    } else if (!await pluginsStore.refresh()) {
      failed.value = storeError.value || t("plugins.error");
    } else if (agent.skills.length || plugins.value.some(p => p.enabled)) {
      await agent.refreshSkills();
    }
  } finally {
    review.value = undefined;
  }
}

function toggle(item: LocalPlugin) {
  if (item.enabled) void update(item);
  else review.value = item;
}

async function installPlugin() {
  if (busy.value) return;
  failed.value = "";
  const dir = await agent.pickDirectory();
  if (!dir) return;
  if (!await pluginsStore.install(dir)) {
    failed.value = storeError.value || t("plugins.installFailed");
  }
}

async function confirmUninstall() {
  const target = uninstallTarget.value;
  if (!target || busy.value) return;
  failed.value = "";
  const ok = await pluginsStore.uninstall(target);
  uninstallTarget.value = undefined;
  if (!ok) {
    failed.value = storeError.value || t("plugins.uninstallFailed");
    return;
  }
  if (agent.skills.length || plugins.value.some(p => p.enabled)) {
    await agent.refreshSkills();
  }
}

onMounted(() => void update());
</script>

<template>
  <section class="resource-page">
    <header class="resource-heading">
      <div class="min-w-0 flex-1">
        <h2 class="font-semibold text-[var(--color-txt-strong)]">{{ t("plugins.title") }}</h2>
        <p class="resource-subtitle">{{ t("plugins.intro") }}</p>
      </div>
      <Button variant="toolbar" size="sm" :disabled="busy" @click="installPlugin">
        <IconPackageImport :size="14" />
        {{ t("plugins.install") }}
      </Button>
      <Button variant="toolbar" size="sm" :disabled="busy" :aria-busy="busy" @click="update()">
        <IconRefresh :size="14" :class="{ 'motion-safe:animate-spin': busy }" />
        {{ t("plugins.refresh") }}
      </Button>
      <Input v-model="query" @keydown.esc.stop="query = ''" type="search" class="resource-search" :placeholder="t('plugins.search')" :aria-label="t('plugins.search')" />
    </header>

    <div class="min-h-0 flex-1 resource-scroll overflow-y-auto text-[13px] text-[var(--color-mut)]" :aria-busy="busy">
      <p v-if="failed" role="alert" class="py-2 text-[var(--color-danger-fg)]">{{ failed }}</p>
      <ResourceNotice v-else-if="!filtered.length" :icon="IconPuzzle"
        :title="t(busy ? 'plugins.loading' : plugins.length ? 'plugins.noMatch' : 'plugins.empty')">
        <Button v-if="!busy && plugins.length" variant="ghost" size="sm" @click="query = ''">{{ t("plugins.clear") }}</Button>
      </ResourceNotice>
      <div v-if="filtered.length" class="resource-list">
        <article v-for="item in filtered" :key="item.id" class="resource-row">
          <IconPuzzle :size="18" class="resource-icon" :class="{ 'opacity-60': !item.enabled }" aria-hidden="true" />
          <div class="min-w-0 flex-1 space-y-1 wrap-anywhere">
            <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h3 class="text-[14px] font-semibold text-[var(--color-txt-strong)]">{{ item.name }}</h3>
              <span class="text-[12px]">{{ item.marketplace }} · {{ item.version }}</span>
              <Tag v-if="item.source === 'vela'" size="compact" variant="outline">{{ t("plugins.sourceVela") }}</Tag>
              <Tag v-if="item.codexEnabled !== undefined" size="compact" variant="outline">{{ t(item.codexEnabled ? "plugins.on" : "plugins.off") }}</Tag>
              <Tag v-for="label in extensionsOf(item)" :key="label" size="compact" variant="secondary">{{ label }}</Tag>
            </div>
            <p v-if="item.description" class="leading-normal">{{ item.description }}</p>
            <p v-if="item.skills.length" class="text-[12px]">{{ t("plugins.skills") }} · {{ item.skills.join(", ") }}</p>
            <p v-if="item.servers.length" class="text-[12px]">MCP · {{ item.servers.join(", ") }}</p>
            <p v-if="item.hostOnly.length" class="text-[12px]">{{ t("plugins.host") }} · {{ item.hostOnly.join(", ") }}</p>
            <p v-else-if="!item.skills.length && !item.servers.length && !extensionsOf(item).length" class="text-[12px]">{{ t("plugins.unavailable") }}</p>
          </div>
          <div class="flex flex-none items-center gap-1 pt-0.5">
            <Button
              v-if="item.source === 'vela'"
              variant="ghost"
              size="icon-sm"
              class="text-[var(--color-mut)] hover:text-[var(--color-danger-fg)]"
              :disabled="busy"
              :aria-label="t('plugins.uninstallAria', { name: item.name })"
              :title="t('plugins.uninstall')"
              @click="uninstallTarget = item"
            >
              <IconTrash :size="15" />
            </Button>
            <Switch
              v-if="hasCapabilities(item)"
              :aria-label="t('plugins.toggle', { name: item.name })" :model-value="item.enabled"
              :disabled="busy" @update:model-value="toggle(item)"
            />
          </div>
        </article>
      </div>
    </div>

    <Dialog :open="!!review" @update:open="open => { if (!open) review = undefined; }">
      <DialogContent v-if="review" class="max-w-md">
        <DialogHeader>
          <DialogTitle>{{ t("plugins.review", { name: review.name }) }}</DialogTitle>
          <DialogDescription>{{ t("plugins.trust") }}</DialogDescription>
        </DialogHeader>
        <div class="space-y-1 wrap-anywhere text-[13px]">
          <p>{{ review.id }} · {{ review.version }}</p>
          <p class="text-[var(--color-mut)]">{{ t("plugins.available") }} · {{ [...review.skills, ...review.servers, ...extensionsOf(review)].join(", ") }}</p>
        </div>
        <DialogFooter>
          <Button variant="ghost" size="sm" :disabled="busy" @click="review = undefined">{{ t("common.cancel") }}</Button>
          <Button size="sm" :disabled="busy" @click="update(review)">{{ t("plugins.enable") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog :open="!!uninstallTarget" @update:open="open => { if (!open) uninstallTarget = undefined; }">
      <DialogContent v-if="uninstallTarget" class="max-w-md">
        <DialogHeader>
          <DialogTitle>{{ t("plugins.uninstallTitle", { name: uninstallTarget.name }) }}</DialogTitle>
          <DialogDescription>{{ t("plugins.uninstallHint") }}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" size="sm" :disabled="busy" @click="uninstallTarget = undefined">{{ t("common.cancel") }}</Button>
          <Button variant="destructive" size="sm" :disabled="busy" @click="confirmUninstall">{{ t("plugins.uninstallConfirm") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>
</template>
