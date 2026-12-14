<script setup lang="ts">
import { IconSearch } from "@tabler/icons-vue";
import { computed, ref } from "vue";
import { Input } from "@/components/ui/input";
import { storeToRefs } from "pinia";
import { useI18n } from "vue-i18n";

import { GLOBAL_SHORTCUT_COMMANDS, shortcutKeyFromEvent } from "@vela/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Kbd } from "@/components/ui/kbd";
import { Switch } from "@/components/ui/switch";
import { shortcutDisplayParts } from "@/lib/shortcut-display";
import { useSettingsStore } from "@/stores/settings";

const { t } = useI18n();
const settingsStore = useSettingsStore();
const { settings } = storeToRefs(settingsStore);

const query = ref("");
const shortcuts = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return settings.value.shortcuts;
  return settings.value.shortcuts.filter((item) => [
    t(`settings.shortcut.${item.id}`), item.command, item.key, shortcutDisplayParts(item.key).join(""),
  ].some((label) => label.toLowerCase().includes(q)));
});

function onCaptureKey(event: KeyboardEvent, id: string) {
  // Tab 保留焦点导航，退出键和输入法事件不应改写已保存的绑定。
  if (event.key === "Tab" || event.key === "Escape" || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.repeat) return;
  const key = shortcutKeyFromEvent(event);
  if (key) void settingsStore.updateShortcut(id, key);
}

function canGlobalize(command: string): boolean {
  return GLOBAL_SHORTCUT_COMMANDS.has(command);
}
</script>

<template>
  <section id="set-shortcuts" class="flex flex-col gap-3 scroll-mt-2">
    <div class="relative">
      <IconSearch class="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--color-mut)]" aria-hidden="true" />
      <Input v-model="query" type="search" class="h-9 w-full pl-9 text-[13px]" :placeholder="t('settings.shortcut.search')" :aria-label="t('settings.shortcut.search')" />
    </div>
    <Card size="sm" class="settings-card">
      <CardContent class="p-0">
        <div class="flex flex-col text-[12px]">
          <div
            class="shortcut-grid bg-[var(--color-sunken)] border-b border-[var(--color-line)] px-3 py-2 text-[12px] text-[var(--color-dim)]"
          >
            <span>{{ t("settings.shortcut.action") }}</span>
            <span class="shortcut-command">{{ t("settings.shortcut.command") }}</span>
            <span>{{ t("settings.shortcut.key") }}</span>
            <span
              class="text-right"
              :title="t('settings.shortcut.globalHint')"
            >{{ t("settings.shortcut.global") }}</span>
          </div>
          <div
            v-for="item in shortcuts"
            :key="item.id"
            class="shortcut-grid items-center border-b border-[var(--color-line-soft)] px-3 py-2.5 last:border-b-0 hover:bg-[var(--color-menu-hover)]"
          >
            <span :title="item.command" class="text-[13px] text-[var(--color-txt-strong)]">{{ t(`settings.shortcut.${item.id}`) }}</span>
            <span
              :title="item.command"
              class="shortcut-command truncate font-[family-name:var(--font-mono)] text-[12px] text-[var(--color-mut)]"
            >
              {{ item.command }}
            </span>
            <Button
              variant="outline"
              class="h-auto min-h-7 w-full flex-wrap justify-start gap-1 py-1 bg-[var(--color-np-btn-bg)] px-2"
              :aria-label="[t(`settings.shortcut.${item.id}`), t('settings.shortcut.key'), shortcutDisplayParts(item.key).join(' + ')].join(' ')"
              @keydown="onCaptureKey($event, item.id)"
            >
              <Kbd v-for="(part, index) in shortcutDisplayParts(item.key)" :key="index">
                {{ part }}
              </Kbd>
            </Button>
            <!-- 系统全局注册：仅白名单命令显示开关，其余显示占位符保持对齐 -->
            <div v-if="canGlobalize(item.command)" class="flex justify-end">
              <Switch
                :model-value="item.global === true"
                :aria-label="[t(`settings.shortcut.${item.id}`), t('settings.shortcut.global')].join(' ')"
                @update:model-value="(on: boolean) => void settingsStore.setShortcutGlobal(item.id, on)"
              />
            </div>
            <span v-else class="text-right text-[12px] text-[var(--color-dim)]">—</span>
          </div>
          <p v-if="!shortcuts.length" role="status" class="m-0 p-4 text-[13px] text-[var(--color-mut)]">{{ t("settings.shortcut.empty") }}</p>
        </div>
      </CardContent>
    </Card>
    <p class="m-0 px-1 text-[12px] text-[var(--color-dim)]">
      {{ t("settings.shortcut.globalHint") }}
    </p>
  </section>
</template>

<style scoped>
.shortcut-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1.4fr) 140px 72px;
  gap: 12px;
  overflow-wrap: anywhere;
}
@container settings (width < 570px) {
  .shortcut-grid {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr) 42px;
    gap: 8px;
  }
  .shortcut-command { display: none; }
}
</style>
