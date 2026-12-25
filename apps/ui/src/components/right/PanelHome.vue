<script setup lang="ts">
import { IconArrowRight, IconCheck, IconWorld } from "@tabler/icons-vue";
import { computed, nextTick, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import BrowserSuggestions from "@/components/right/BrowserSuggestions.vue";
import PanelToolIcon from "@/components/right/PanelToolIcon.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useBrowserStore } from "@/stores/browser";
import { matchBrowserHistory } from "@/stores/browser-history";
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
const launchArea = ref<HTMLElement | null>(null);
const pending = ref(false);
const failure = ref("");

/** 与浏览器地址栏同一口径的历史联想 */
const suggestions = computed(() => matchBrowserHistory(browser.history, address.value));
const suggestOpen = ref(false);
const suggestIndex = ref(-1);
/** 输入时是否已自动高亮首条匹配 */
const suggestSelected = ref(false);
const hasSuggest = computed(() => suggestOpen.value && suggestions.value.length > 0);

function closeSuggestions() {
  suggestOpen.value = false;
  suggestIndex.value = -1;
  suggestSelected.value = false;
}

function openSuggestions() {
  suggestOpen.value = true;
  suggestIndex.value = -1;
  suggestSelected.value = false;
}

function onFocusAddress() {
  openSuggestions();
  input.value?.select();
}

function onInputAddress() {
  failure.value = "";
  suggestOpen.value = true;
  suggestSelected.value = false;
  suggestIndex.value = -1;
  void nextTick(() => {
    if (suggestOpen.value && address.value.trim() && suggestions.value.length) {
      suggestSelected.value = true;
      suggestIndex.value = 0;
    }
  });
}

function onBlurAddress(event: FocusEvent) {
  if (event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-browser-suggestions]")) {
    return;
  }
  setTimeout(() => {
    if (launchArea.value?.contains(document.activeElement)) {
      return;
    }
    closeSuggestions();
  }, 150);
}

function onKeydownAddress(event: KeyboardEvent) {
  const has = hasSuggest.value;
  if (event.key === "Enter") {
    event.preventDefault();
    const hit = has && suggestSelected.value
      ? suggestions.value[suggestIndex.value] ?? suggestions.value[0]
      : undefined;
    if (hit) address.value = hit.url;
    submit(hit?.url ?? address.value);
    return;
  }
  if (event.key === "Tab" && has) {
    const hit = suggestions.value[suggestIndex.value >= 0 ? suggestIndex.value : 0];
    if (hit) {
      event.preventDefault();
      address.value = hit.url;
      suggestSelected.value = false;
      suggestIndex.value = -1;
    }
    return;
  }
  if (!has) {
    return;
  }
  if (event.key === "ArrowDown") {
    event.preventDefault();
    suggestSelected.value = true;
    suggestIndex.value = (suggestIndex.value + 1) % suggestions.value.length;
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    suggestSelected.value = true;
    suggestIndex.value = suggestIndex.value < 0
      ? suggestions.value.length - 1
      : (suggestIndex.value - 1 + suggestions.value.length) % suggestions.value.length;
    return;
  }
  if (event.key === "Escape") {
    // 先关联想，避免同一次 Esc 把起始页也关掉
    event.stopPropagation();
    closeSuggestions();
  }
}

function submit(raw = address.value) {
  const value = raw.trim();
  if (!value) return;
  closeSuggestions();
  void launch("browser", value);
}

function pickSuggestion(url: string) {
  address.value = url;
  submit(url);
}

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
    <div ref="launchArea" class="launch-area">
      <form class="launch-bar" @submit.prevent="submit()">
        <IconWorld class="size-5 shrink-0 text-[var(--color-mut)]" aria-hidden="true" />
        <Input ref="input" v-model="address" type="text" variant="ghost" autocomplete="off"
          :spellcheck="false" autocapitalize="none" :aria-label="t('panels.launchAddress')"
          :placeholder="t('panels.launchAddress')"
          @pointerdown="openSuggestions"
          @focus="onFocusAddress"
          @blur="onBlurAddress"
          @input="onInputAddress"
          @keydown="onKeydownAddress" />
        <Button type="submit" size="icon-sm" :disabled="!address.trim() || pending"
          :aria-label="t('panels.launchGo')" :title="t('panels.launchGo')">
          <IconArrowRight />
        </Button>
      </form>
      <BrowserSuggestions
        v-if="hasSuggest"
        :suggestions="suggestions"
        :active-index="suggestIndex"
        :attached="false"
        @pick="pickSuggestion"
      />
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
  position: relative;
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
