<script setup lang="ts">
import { IconRobot as Bot, IconBoxMultiple as Boxes, IconCat as Cat, IconChartBar as ChartColumnIncreasing, IconKeyboard as Keyboard, IconMessage as MessageSquare, IconDevices as MonitorSmartphone, IconPalette as Palette, IconSearch as Search, IconAdjustments as Settings2, IconShieldCheck as ShieldCheck, IconSparkles as Sparkles, IconUserCircle as UserRound, IconUserCog as UserCog, IconX as X } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, nextTick, onUnmounted, ref } from "vue";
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
import { Separator } from "@/components/ui/separator";
import { useSettingsStore } from "@/stores/settings";

import type { SettingsTab } from "@/stores/settings";

const { t } = useI18n();
const settingsStore = useSettingsStore();
const { activeTab } = storeToRefs(settingsStore);

const search = ref("");
/** 面板滚动容器：搜索命中后把小节滚进可视区 */
const paneScroll = ref<HTMLElement | null>(null);

const navGroups = computed(() => [
  {
    title: t("settings.nav.groupPrefs"),
    items: [
      { id: "general" as const, label: t("settings.nav.general"), icon: Settings2 },
      { id: "appearance" as const, label: t("settings.nav.appearance"), icon: Palette },
      { id: "shortcuts" as const, label: t("settings.nav.shortcuts"), icon: Keyboard },
    ],
  },
  {
    title: t("settings.nav.groupAgent"),
    items: [
      { id: "agent" as const, label: t("settings.nav.agent"), icon: Bot },
      { id: "experts" as const, label: t("settings.nav.experts"), icon: UserCog },
      { id: "permissions" as const, label: t("settings.nav.permissions"), icon: ShieldCheck },
      { id: "lark" as const, label: t("settings.nav.lark"), icon: MessageSquare },
      { id: "remote" as const, label: t("settings.nav.remote"), icon: MonitorSmartphone },
      { id: "prompts" as const, label: t("settings.nav.prompts"), icon: Sparkles },
      { id: "pet" as const, label: t("settings.nav.pet"), icon: Cat },
    ],
  },
  {
    title: t("settings.nav.groupAccount"),
    items: [
      { id: "profile" as const, label: t("settings.nav.profile"), icon: UserRound },
      { id: "models" as const, label: t("settings.nav.models"), icon: Boxes },
      { id: "usage" as const, label: t("settings.nav.usage"), icon: ChartColumnIncreasing },
    ],
  },
]);

/** 命中的设置项列表（tab 名 + 小节名 + 关键词匹配） */
const searchResults = computed(() =>
  searchSettings(search.value, (key) => t(key)),
);

const searching = computed(() => search.value.trim().length > 0);

function tabLabel(tab: SettingsTab): string {
  const map: Record<SettingsTab, string> = {
    general: t("settings.nav.general"),
    appearance: t("settings.nav.appearance"),
    shortcuts: t("settings.nav.shortcuts"),
    agent: t("settings.nav.agent"),
    experts: t("settings.nav.experts"),
    permissions: t("settings.nav.permissions"),
    lark: t("settings.nav.lark"),
    remote: t("settings.nav.remote"),
    prompts: t("settings.nav.prompts"),
    profile: t("settings.nav.profile"),
    models: t("settings.nav.models"),
    usage: t("settings.nav.usage"),
    pet: t("settings.nav.pet"),
    skills: t("settings.nav.general"),
    mcp: t("settings.nav.general"),
  };
  return map[tab];
}

const paneTitle = computed(() => tabLabel(activeTab.value));

/** 每个面板的说明只在这里写一次，子面板不再重复标题与描述 */
const paneDesc = computed(() => {
  switch (activeTab.value) {
    case "models":
      return t("settings.nav.descModels");
    case "pet":
      return t("settings.nav.descPet");
    case "profile":
      return t("settings.nav.descProfile");
    case "shortcuts":
      return t("settings.nav.descShortcuts");
    case "appearance":
      return t("settings.nav.descAppearance");
    case "agent":
      return t("settings.nav.descAgent");
    case "experts":
      return t("settings.nav.descExperts");
    case "permissions":
      return t("settings.nav.descPermissions");
    case "lark":
      return t("settings.nav.descLark");
    case "remote":
      return t("settings.nav.descRemote");
    case "prompts":
      return t("settings.nav.descPrompts");
    default:
      return t("settings.nav.descGeneral");
  }
});

function selectTab(next: SettingsTab) {
  settingsStore.openSettings(next);
  const hash = `#settings/${next}`;
  if (window.location.hash !== hash) {
    window.location.hash = hash;
  }
}

/** 搜索命中跳转：切 tab → 滚到小节锚点 → 底色短暂高亮（只做颜色反馈） */
async function jumpToResult(entry: { tab: SettingsTab; sectionId?: string }) {
  selectTab(entry.tab);
  search.value = "";
  if (!entry.sectionId) {
    return;
  }
  await nextTick();
  // 等面板内容挂载完成再定位；找不到锚点静默降级为只切 tab
  requestAnimationFrame(() => {
    const el = document.getElementById(entry.sectionId!);
    if (!el) {
      return;
    }
    el.scrollIntoView({ behavior: "smooth", block: "start" });
    el.classList.add("settings-hit");
    window.setTimeout(() => el.classList.remove("settings-hit"), 1600);
  });
}

/** 离开设置页：清搜索词与 #settings 深链接，下次进入是干净状态 */
onUnmounted(() => {
  search.value = "";
  if (window.location.hash.startsWith("#settings")) {
    history.replaceState(null, "", window.location.pathname + window.location.search);
  }
});
</script>

<template>
  <!-- 超宽屏限制整体阅读宽度；窄窗口随内容区收缩，内部面板独立滚动。 -->
  <section
    data-large-panel="true"
    data-select-text
    class="mx-auto grid h-full min-h-0 w-full max-w-[1200px] grid-cols-[208px_minmax(0,1fr)] overflow-hidden bg-[var(--color-settings-content)] text-[var(--color-txt)]"
    :aria-label="t('settings.nav.title')"
  >
      <aside
        class="flex min-h-0 flex-col gap-2.5 overflow-hidden border-r border-[var(--color-line)] bg-[var(--color-settings-nav)] p-3.5"
      >
        <h2 class="m-0 px-2.5 pb-0.5 text-[var(--font-size-md)] font-semibold text-[var(--color-txt-strong)]">{{ t("settings.nav.title") }}</h2>
        <Input
          v-model="search"
          class="h-[30px] w-full flex-none bg-[var(--color-np-btn-bg)] text-[13px]"
          :aria-label="t('settings.nav.searchPlaceholder')"
          :placeholder="t('settings.nav.searchPlaceholder')"
        />

        <div class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
          <!-- 搜索中：设置项命中列表（点击直达对应小节） -->
          <div v-if="searching" class="flex flex-col gap-0.5 py-0.5 pb-3">
            <div class="flex items-center gap-1.5 px-2.5 pb-1.5 text-[11px] text-[var(--color-dim)]">
              <Search class="size-3" aria-hidden="true" />
              {{ t("settings.nav.searchResults", { count: searchResults.length }) }}
            </div>
            <Button
              v-for="entry in searchResults"
              :key="`${entry.tab}-${entry.sectionId ?? 'page'}`"
              variant="ghost"
              class="flex min-h-9 w-full flex-row items-start justify-start gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left font-normal hover:bg-[var(--color-menu-hover)]"
              @click="jumpToResult(entry)"
            >
              <span class="flex min-w-0 flex-1 flex-col items-start">
                <span class="w-full truncate text-[12px] text-[var(--color-txt-strong)]">{{ entry.title }}</span>
                <span class="w-full truncate text-[11px] text-[var(--color-mut)]">
                  {{ tabLabel(entry.tab) }}
                </span>
              </span>
            </Button>
            <p
              v-if="!searchResults.length"
              class="m-0 px-2.5 py-2 text-[12px] text-[var(--color-dim)]"
            >
              {{ t("settings.nav.searchEmpty") }}
            </p>
          </div>

          <!-- 平时：分组导航 -->
          <div v-else class="flex flex-col gap-3.5 py-0.5 pb-3">
            <div v-for="group in navGroups" :key="group.title">
              <div class="px-2.5 pb-1.5 text-[11px] text-[var(--color-dim)]">
                {{ group.title }}
              </div>
              <Button
                v-for="item in group.items"
                :key="item.id"
                variant="ghost"
                class="flex min-h-8 w-full flex-row items-center justify-start gap-2 rounded-[var(--radius-sm)] px-2.5 text-left text-[13px] font-normal text-[var(--color-mut)] hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt)]"
                :class="
                  activeTab === item.id
                    ? 'bg-[var(--color-side-active)] font-medium text-[var(--color-txt-strong)]'
                    : ''
                "
                @click="selectTab(item.id)"
              >
                <component :is="item.icon" class="size-[15px] flex-none" />
                <span>{{ item.label }}</span>
              </Button>
            </div>
          </div>
        </div>
      </aside>

      <main
        ref="paneScroll"
        class="flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--color-settings-content)]"
      >
        <header class="flex flex-none items-start justify-between gap-3 px-[18px] pb-2.5 pt-3">
          <div class="min-w-0">
            <h2 class="m-0 text-[15px] font-semibold text-[var(--color-txt-strong)]">
              {{ paneTitle }}
            </h2>
            <p class="mt-0.5 mb-0 truncate text-[12px] text-[var(--color-mut)]">{{ paneDesc }}</p>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            class="flex-none text-[var(--color-mut)]"
            :aria-label="t('common.close')"
            @click="settingsStore.closeSettings()"
          >
            <X />
          </Button>
        </header>

        <Separator />

        <div class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
          <div class="flex flex-col gap-3.5 px-[18px] pb-5 pt-3.5">
            <SettingsGeneral v-if="activeTab === 'general'" />
            <SettingsAppearance v-else-if="activeTab === 'appearance'" />
            <SettingsShortcuts v-else-if="activeTab === 'shortcuts'" />
            <SettingsProfile v-else-if="activeTab === 'profile'" />
            <SettingsModels v-else-if="activeTab === 'models'" />
            <SettingsUsage v-else-if="activeTab === 'usage'" />
            <SettingsPet v-else-if="activeTab === 'pet'" />
            <SettingsAgent v-else-if="activeTab === 'agent'" />
            <SettingsExperts v-else-if="activeTab === 'experts'" />
            <SettingsPermissions v-else-if="activeTab === 'permissions'" />
            <SettingsLark v-else-if="activeTab === 'lark'" />
            <SettingsRemote v-else-if="activeTab === 'remote'" />
            <SettingsPrompts v-else-if="activeTab === 'prompts'" />
            <div
              v-else-if="activeTab === 'skills' || activeTab === 'mcp'"
              class="text-[12px] text-[var(--color-mut)]"
            >
              {{ t("settings.nav.skillsMcpMoved") }}
            </div>
          </div>
        </div>
      </main>
  </section>
</template>
