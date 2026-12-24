<script setup lang="ts">
import { IconArrowRight, IconCheck, IconWorld } from "@tabler/icons-vue";
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import PanelToolIcon from "@/components/right/PanelToolIcon.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useBrowserStore } from "@/stores/browser";
import { PANEL_TITLES, useRightPanelStore, type ManagedPanelKind } from "@/stores/right-panel";
import { pluginPanels } from "@/lib/plugin-extensions";

const tools = [
  "files", "git", "terminals", "browser", "services", "workspace",
  "agents", "skill", "workflow", "trace", "errors", "external",
] as const satisfies readonly ManagedPanelKind[];
const { t } = useI18n();
const panel = useRightPanelStore();
const extraPanels = computed(() => pluginPanels.value);
const browser = useBrowserStore();
// 草稿只跟随临时标签，切换工具时保留，关闭后随标签释放。
const home = panel.activeTab!;
const address = computed({
  get: () => home.addressDraft ?? "",
  set: (value: string) => { home.addressDraft = value; },
});
const input = ref<InstanceType<typeof Input>>();
const pending = ref(false);
const failure = ref("");

onMounted(() => {
  input.value?.focus();
  // WebContentsView 可能仍持有原生键盘焦点。
  void browser.focusHostInput().then(() => {
    if (document.activeElement === document.body) input.value?.focus();
  }).catch(() => undefined);
});

function launchPlugin(id: string, title: string) {
  if (pending.value) return;
  panel.ensurePluginTab(id, title);
  panel.closeTab("home");
}

async function launch(kind: typeof tools[number], url = "") {
  if (pending.value) return;
  if (kind !== "browser") {
    panel.ensureTab(kind);
    panel.closeTab("home");
    return;
  }
  pending.value = true;
  failure.value = "";
  try {
    if (!await browser.openFromHome(url)) failure.value = browser.panelNote || t("app.browser.openFailed");
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <div class="panel-home" @keydown.esc.stop="panel.closeTab('home')">
    <div class="panel-home-inner">
    <div class="launch-area">
      <form class="launch-bar" @submit.prevent="address.trim() && launch('browser', address.trim())">
        <IconWorld class="size-5 shrink-0 text-[var(--color-mut)]" aria-hidden="true" />
        <Input ref="input" v-model="address" type="text" variant="ghost" autocomplete="off"
          :spellcheck="false" autocapitalize="none" :aria-label="t('panels.launchAddress')"
          :placeholder="t('panels.launchAddress')" @input="failure = ''" />
        <Button type="submit" size="icon-sm" :disabled="!address.trim() || pending"
          :aria-label="t('panels.launchGo')" :title="t('panels.launchGo')">
          <IconArrowRight />
        </Button>
      </form>
      <p v-if="failure" role="alert" class="mt-2 text-[var(--color-err)]">{{ failure }}</p>
    </div>
    <section class="tool-grid" :aria-label="t('panels.panelAria')">
      <Button v-for="kind in tools" :key="kind" :data-launch="kind" variant="ghost"
        class="tool-card" :disabled="pending" :title="PANEL_TITLES[kind]" @click="launch(kind)">
        <PanelToolIcon :kind="kind" class="size-6" />
        <span>{{ PANEL_TITLES[kind] }}</span>
        <IconCheck v-if="kind !== 'browser' && panel.hasKind(kind)"
          class="absolute right-1.5 top-1.5 size-3.5 text-[var(--color-accent)]" :aria-label="t('panels.alreadyOpen')" />
      </Button>
      <Button v-for="item in extraPanels" :key="item.pluginId + ':' + item.id" :data-launch="`plugin:${item.id}`" variant="ghost"
        class="tool-card" :disabled="pending" :title="item.title" @click="launchPlugin(item.id, item.title)">
        <PanelToolIcon kind="plugin:p" class="size-6" />
        <span>{{ item.title }}</span>
        <IconCheck v-if="panel.hasKind(`plugin:${item.id}`)"
          class="absolute right-1.5 top-1.5 size-3.5 text-[var(--color-accent)]" :aria-label="t('panels.alreadyOpen')" />
      </Button>
    </section>
    </div>
  </div>
</template>

<style scoped>
.panel-home {
  display: flex;
  flex: 1;
  min-height: 0;
  align-items: center;
  justify-content: center;
  overflow: auto;
  padding: 16px clamp(2px, 2cqi, 16px);
}
.panel-home-inner {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: clamp(12px, 2.5vh, 18px);
  width: 100%;
  margin-block: auto;
}
.launch-area {
  width: min(100%, 520px);
  flex: none;
  display: flex;
  flex-direction: column;
  margin-inline: auto;
  padding-block: 0;
}
.launch-bar {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 7px 8px 7px 14px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--color-line);
  background: var(--color-raise);
  box-shadow: var(--shadow-raised);
}
.launch-bar:focus-within { border-color: var(--ring); outline: 1px solid var(--ring); }
.launch-bar :deep(input[data-slot=input]:focus-visible) { outline: none; }
.tool-grid {
  width: min(100%, 520px);
  margin-inline: auto;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: clamp(6px, 2cqi, 12px);
}
.tool-card {
  position: relative;
  height: auto;
  min-height: clamp(68px, 17cqi, 88px);
  flex-direction: column;
  padding: 10px 4px;
  white-space: normal;
  overflow-wrap: anywhere;
  font-size: var(--font-size-sm);
  font-weight: 500;
  border-color: var(--color-line);
  background: var(--color-raise);
  color: var(--color-txt);
}
.tool-card:hover { background: var(--color-menu-hover); color: var(--color-txt-strong); }
@container inspector (min-width: 450px) {
  .tool-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}
</style>
