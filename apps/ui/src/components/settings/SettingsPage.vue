<script setup lang="ts">
import {
  IconAdjustments, IconArrowLeft, IconBoxMultiple, IconCat, IconChartBar, IconChevronRight,
  IconDevices, IconKeyboard, IconMenu2, IconMessage, IconPalette, IconRobot, IconSearch,
  IconShieldCheck, IconSparkles, IconUserCircle, IconUserCog, IconX,
} from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import SettingsAgent from "@/components/settings/SettingsAgent.vue";
import SettingsAppearance from "@/components/settings/SettingsAppearance.vue";
import SettingsExperts from "@/components/settings/SettingsExperts.vue";
import SettingsGeneral from "@/components/settings/SettingsGeneral.vue";
import SettingsLark from "@/components/settings/SettingsLark.vue";
import SettingsModels from "@/components/settings/SettingsModels.vue";
import SettingsPet from "@/components/settings/SettingsPet.vue";
import SettingsPermissions from "@/components/settings/SettingsPermissions.vue";
import SettingsProfile from "@/components/settings/SettingsProfile.vue";
import SettingsPrompts from "@/components/settings/SettingsPrompts.vue";
import SettingsRemote from "@/components/settings/SettingsRemote.vue";
import SettingsShortcuts from "@/components/settings/SettingsShortcuts.vue";
import SettingsUsage from "@/components/settings/SettingsUsage.vue";
import { searchSettings } from "@/components/settings/settings-search";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { userScrollBehavior } from "@/lib/motion";
import { useSettingsStore } from "@/stores/settings";

import type { SettingsTab } from "@/stores/settings";

const { t } = useI18n();
const settingsStore = useSettingsStore();
const { activeTab } = storeToRefs(settingsStore);

const groups = [
  { key: "groupPrefs", tabs: ["general", "appearance", "shortcuts", "pet"] },
  { key: "groupAgent", tabs: ["models", "agent", "experts", "prompts", "permissions"] },
  { key: "groupAccount", tabs: ["profile", "usage", "lark", "remote"] },
] as const;

const pages = {
  general: { icon: IconAdjustments, view: SettingsGeneral, desc: "settings.nav.descGeneral" },
  appearance: { icon: IconPalette, view: SettingsAppearance, desc: "settings.nav.descAppearance" },
  shortcuts: { icon: IconKeyboard, view: SettingsShortcuts, desc: "settings.nav.descShortcuts" },
  pet: { icon: IconCat, view: SettingsPet, desc: "settings.nav.descPet" },
  models: { icon: IconBoxMultiple, view: SettingsModels, desc: "settings.nav.descModels" },
  agent: { icon: IconRobot, view: SettingsAgent, desc: "settings.nav.descAgent" },
  experts: { icon: IconUserCog, view: SettingsExperts, desc: "settings.agent.expertsDesc" },
  prompts: { icon: IconSparkles, view: SettingsPrompts, desc: "settings.nav.descPrompts" },
  permissions: { icon: IconShieldCheck, view: SettingsPermissions, desc: "settings.nav.descPermissions" },
  profile: { icon: IconUserCircle, view: SettingsProfile, desc: "settings.nav.descProfile" },
  usage: { icon: IconChartBar, view: SettingsUsage, desc: "settings.nav.descUsage" },
  lark: { icon: IconMessage, view: SettingsLark, desc: "settings.nav.descLark" },
  remote: { icon: IconDevices, view: SettingsRemote, desc: "settings.nav.descRemote" },
};

const page = computed(() => {
  const tab = activeTab.value;
  return tab === "skills" || tab === "mcp" ? null : pages[tab];
});

const search = ref("");
const input = ref<InstanceType<typeof Input>>();
const menuOpen = ref(false);
const pane = ref<HTMLElement>();
const heading = ref<HTMLElement>();
const searching = computed(() => Boolean(search.value.trim()));
const results = computed(() => searchSettings(search.value, (key) => t(key)));
const current = ref(0);
watch(search, () => { current.value = 0; });

function label(tab: SettingsTab) {
  return t(`settings.nav.${tab === "skills" || tab === "mcp" ? "title" : tab}`);
}

function clearSearch() {
  search.value = "";
  input.value?.focus();
}

async function toggleNavigation() {
  menuOpen.value = !menuOpen.value;
  await nextTick();
  if (menuOpen.value) input.value?.focus();
  else heading.value?.focus({ preventScroll: true });
}

function navigateSearch(event: KeyboardEvent) {
  if (event.isComposing) return;
  if (event.key === "Escape" && (search.value || menuOpen.value)) {
    event.stopPropagation();
    event.preventDefault();
    if (search.value) clearSearch();
    else void toggleNavigation();
    return;
  }
  const count = results.value.length;
  if (!count) return;
  if (event.key === "Enter") {
    event.preventDefault();
    const result = results.value[current.value];
    if (result) void selectTab(result.tab, result.sectionId);
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    current.value = (current.value + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
    document.getElementById(`setting-match-${current.value}`)?.scrollIntoView({ block: "nearest" });
  }
}

let flashTimeout: number | undefined;
let highlighted: HTMLElement | null = null;
function clearHighlight() {
  window.clearTimeout(flashTimeout);
  highlighted?.classList.remove("settings-hit");
  highlighted = null;
}

async function selectTab(next: SettingsTab, sectionId?: string) {
  clearHighlight();
  settingsStore.openSettings(next);
  const hash = `#settings/${next}`;
  if (window.location.hash !== hash) window.location.hash = hash;
  search.value = "";
  menuOpen.value = false;
  await nextTick();
  if (next !== activeTab.value || !pane.value) return;
  const section = sectionId && pane.value.querySelector<HTMLElement>(`#${sectionId}`);
  if (!section) {
    pane.value.scrollTop = 0;
    heading.value?.focus({ preventScroll: true });
    return;
  }
  section.tabIndex = -1;
  section.focus({ preventScroll: true });
  section.scrollIntoView({ behavior: userScrollBehavior(), block: "start" });
  highlighted = section;
  highlighted.classList.add("settings-hit");
  flashTimeout = window.setTimeout(clearHighlight, 1600);
}

onUnmounted(() => {
  clearHighlight();
  if (window.location.hash.startsWith("#settings")) {
    history.replaceState(null, "", window.location.pathname + window.location.search);
  }
});
</script>

<template>
  <section
    data-large-panel="true"
    data-select-text
    class="@container/preferences h-full min-h-0 w-full bg-[var(--color-settings-content)] text-[var(--color-txt)]"
    :aria-label="t('settings.nav.title')"
  >
    <div class="preferences-shell" :data-menu-open="menuOpen">
      <aside class="preferences-nav">
        <div class="flex items-center justify-between px-2">
          <h2 class="m-0 text-[20px] leading-[1.4] font-semibold text-[var(--color-txt-strong)]">
            {{ t("settings.nav.title") }}
          </h2>
          <Button class="compact-action" variant="ghost" size="icon" :aria-label="label(activeTab)" @click="toggleNavigation">
            <IconArrowLeft />
          </Button>
        </div>
        <div class="relative">
          <IconSearch class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-[var(--color-mut)]" aria-hidden="true" />
          <Input
            ref="input"
            v-model="search"
            class="h-9 w-full bg-[var(--color-settings-content)] pr-8 pl-8 text-[13px]"
            role="combobox"
            aria-autocomplete="list"
            :aria-expanded="searching"
            :aria-controls="searching ? 'setting-matches' : undefined"
            :aria-activedescendant="results.length ? `setting-match-${current}` : undefined"
            :aria-label="t('settings.nav.searchPlaceholder')"
            :placeholder="t('settings.nav.searchPlaceholder')"
            @keydown="navigateSearch"
          />
          <Button
            v-if="search" variant="ghost" size="icon-sm"
            class="absolute top-1/2 right-1 -translate-y-1/2 text-[var(--color-mut)]"
            :aria-label="t('settings.nav.clearSearch')" @click="clearSearch"
          ><IconX /></Button>
        </div>

        <div v-if="searching" class="min-h-0 overflow-y-auto">
          <div role="status" class="nav-group-heading">
            {{ results.length ? t("settings.nav.searchResults", { count: results.length }) : t("settings.nav.searchEmpty") }}
          </div>
          <div id="setting-matches" role="listbox" :aria-label="t('settings.nav.searchPlaceholder')">
            <Button
              v-for="(entry, index) in results"
              :id="`setting-match-${index}`" :key="`${entry.tab}-${entry.sectionId ?? 'page'}`"
              variant="ghost" role="option" :aria-selected="current === index" tabindex="-1"
              class="nav-link h-auto min-h-9 py-2"
              @pointermove="current = index"
              @click="selectTab(entry.tab, entry.sectionId)"
            >
              <component :is="pages[entry.tab].icon" class="size-4" aria-hidden="true" />
              <span class="min-w-0 flex-1">
                <span class="block truncate" :title="entry.title">{{ entry.title }}</span>
                <span v-if="entry.title !== label(entry.tab)" class="block truncate text-[12px] text-[var(--color-mut)]">
                  {{ label(entry.tab) }}
                </span>
              </span>
            </Button>
          </div>
        </div>

        <nav v-else class="flex min-h-0 flex-col gap-5 overflow-y-auto pb-4" :aria-label="t('settings.nav.title')">
          <div v-for="group in groups" :key="group.key">
            <div class="nav-group-heading">{{ t(`settings.nav.${group.key}`) }}</div>
            <Button
              v-for="tab in group.tabs"
              :key="tab" variant="ghost" class="nav-link h-9"
              :aria-current="activeTab === tab ? 'page' : undefined"
              @click="selectTab(tab)"
            >
              <component :is="pages[tab].icon" class="size-[17px]" aria-hidden="true" />
              <span class="min-w-0 flex-1 truncate" :title="label(tab)">{{ label(tab) }}</span>
              <IconChevronRight v-if="activeTab === tab" class="size-3.5" aria-hidden="true" />
            </Button>
          </div>
        </nav>
      </aside>

      <div class="preferences-details" :class="{ 'wide-details': activeTab === 'models' }">
        <header class="flex items-start gap-3 border-b border-[var(--color-line)]">
          <div class="details-width flex items-start gap-3 py-5">
            <Button variant="outline" size="icon" class="compact-action" :aria-label="t('settings.nav.title')" @click="toggleNavigation">
              <IconMenu2 />
            </Button>
            <div class="min-w-0 flex-1">
              <h2 ref="heading" tabindex="-1" class="m-0 text-[22px] leading-[1.4] font-semibold text-[var(--color-txt-strong)] outline-none">
                {{ label(activeTab) }}
              </h2>
              <p v-if="page" class="mt-1 mb-0 text-[13px] leading-relaxed text-[var(--color-mut)]">{{ t(page.desc) }}</p>
            </div>
            <Button variant="ghost" size="icon" class="text-[var(--color-mut)]" :aria-label="t('common.close')" @click="settingsStore.closeSettings()">
              <IconX />
            </Button>
          </div>
        </header>
        <div ref="pane" :key="activeTab" class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
          <div class="details-width @container/settings flex flex-col gap-6 pt-6 pb-12">
            <component :is="page.view" v-if="page" />
            <p v-else class="text-[13px] text-[var(--color-mut)]">{{ t("settings.nav.skillsMcpMoved") }}</p>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.preferences-shell {
  display: grid;
  grid-template-columns: clamp(202px, 21%, 248px) minmax(0, 1fr);
  height: 100%;
  overflow: hidden;
}
.preferences-nav, .preferences-details {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.preferences-nav {
  background: var(--color-settings-nav);
  border-right: 1px solid var(--color-line);
  padding: 22px 14px 8px;
  gap: 18px;
}
.nav-group-heading {
  font-size: 12px;
  line-height: 1.6;
  color: var(--color-mut);
  padding: 0 10px 6px;
}
.nav-link {
  width: 100%;
  justify-content: flex-start;
  gap: 10px;
  padding-inline: 10px;
  text-align: left;
  font-weight: 400;
  font-size: 14px;
}
.nav-link:hover { background: var(--color-menu-hover); }
.nav-link[aria-current], .nav-link[aria-selected="true"] {
  font-weight: 600;
  color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 10%, var(--color-settings-nav));
}
.details-width {
  width: min(100%, 892px);
  margin-inline: auto;
  padding-inline: clamp(20px, 4cqi, 44px);
  overflow-wrap: anywhere;
}
.wide-details .details-width { width: min(100%, 1112px); }
.details-width :deep(.settings-card) {
  border: 1px solid var(--color-line);
  padding-block: 0;
  box-shadow: none;
}
.details-width :deep(.settings-section-title) {
  margin-bottom: 12px;
  font-size: 15px;
  line-height: 1.5;
}
.details-width :deep([id^="set-"]) {
  min-width: 0;
  scroll-margin-top: 24px;
}
.details-width :deep(.settings-hit:focus-visible) { outline: 1px solid var(--color-accent); }
.compact-action { display: none; }
@container preferences (width < 670px) {
  .preferences-shell { grid-template-columns: minmax(0, 1fr); }
  .preferences-shell[data-menu-open="false"] .preferences-nav,
  .preferences-shell[data-menu-open="true"] .preferences-details { display: none; }
  .compact-action { display: inline-flex; }
  .details-width { padding-inline: 16px; }
  .preferences-nav { padding-top: 16px; }
  .preferences-details header .details-width { padding-block: 12px; }
}
</style>
