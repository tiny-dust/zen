<script setup lang="ts">
import ResourceNotice from "@/components/base/ResourceNotice.vue";
import { IconPuzzle, IconRefresh } from "@tabler/icons-vue";
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";

import type { LocalPlugin } from "@vela/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Tag } from "@/components/ui/tag";
import { useAgentStore } from "@/stores/agent";

const { t } = useI18n();
const agent = useAgentStore();
const plugins = ref<LocalPlugin[]>([]);
const query = ref("");
const review = ref<LocalPlugin>();
const busy = ref(false);
const failed = ref(false);
const filtered = computed(() => {
  const search = query.value.trim().toLowerCase();
  return plugins.value.filter(p => [p.name, p.id, p.marketplace ?? "", p.description, ...p.skills, ...p.servers, ...p.hostOnly]
    .some(value => value.toLowerCase().includes(search)));
});

async function update(item?: LocalPlugin) {
  if (busy.value) return;
  busy.value = true;
  failed.value = false;
  try {
    const api = window.vela!.plugins;
    plugins.value = item ? await api.setEnabled(item.id, item.revision, !item.enabled) : await api.list();
    if (item || agent.skills.length || plugins.value.some(p => p.enabled)) await agent.refreshSkills();
  } catch {
    failed.value = true;
  } finally {
    review.value = undefined;
    busy.value = false;
  }
}

function toggle(item: LocalPlugin) {
  if (item.enabled) void update(item);
  else review.value = item;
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
      <Button variant="toolbar" size="sm" :disabled="busy" :aria-busy="busy" @click="update()">
        <IconRefresh :size="14" :class="{ 'motion-safe:animate-spin': busy }" />
        {{ t("plugins.refresh") }}
      </Button>
      <Input v-model="query" @keydown.esc.stop="query = ''" type="search" class="resource-search" :placeholder="t('plugins.search')" :aria-label="t('plugins.search')" />
    </header>

    <div class="min-h-0 flex-1 resource-scroll overflow-y-auto text-[13px] text-[var(--color-mut)]" :aria-busy="busy">
      <p v-if="failed" role="alert" class="py-2 text-[var(--color-danger-fg)]">{{ t("plugins.error") }}</p>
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
              <Tag v-if="item.codexEnabled !== undefined" size="compact" variant="outline">{{ t(item.codexEnabled ? "plugins.on" : "plugins.off") }}</Tag>
            </div>
            <p v-if="item.description" class="leading-normal">{{ item.description }}</p>
            <p v-if="item.skills.length" class="text-[12px]">{{ t("plugins.skills") }} · {{ item.skills.join(", ") }}</p>
            <p v-if="item.servers.length" class="text-[12px]">MCP · {{ item.servers.join(", ") }}</p>
            <p v-if="item.hostOnly.length" class="text-[12px]">{{ t("plugins.host") }} · {{ item.hostOnly.join(", ") }}</p>
            <p v-else-if="!item.skills.length && !item.servers.length" class="text-[12px]">{{ t("plugins.unavailable") }}</p>
          </div>
          <Switch
            v-if="item.skills.length || item.servers.length"
            :aria-label="t('plugins.toggle', { name: item.name })" :model-value="item.enabled"
            :disabled="busy" class="mt-0.5 shrink-0" @update:model-value="toggle(item)"
          />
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
          <p class="text-[var(--color-mut)]">{{ t("plugins.available") }} · {{ [...review.skills, ...review.servers].join(", ") }}</p>
        </div>
        <DialogFooter>
          <Button variant="ghost" size="sm" :disabled="busy" @click="review = undefined">{{ t("common.cancel") }}</Button>
          <Button size="sm" :disabled="busy" @click="update(review)">{{ t("plugins.enable") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>
</template>
