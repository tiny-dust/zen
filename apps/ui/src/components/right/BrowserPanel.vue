<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
import { IconBookmark as Bookmark, IconCamera as Camera, IconChevronLeft as ChevronLeft, IconChevronRight as ChevronRight, IconFocusCentered as Crosshair, IconExternalLink as ExternalLink, IconWorld as Globe, IconPlus as Plus, IconPictureInPictureOn as PictureInPicture2, IconRotateClockwise as RotateCw, IconSearch as Search, IconAdjustments as Settings2, IconX as X } from "@tabler/icons-vue";
import { storeToRefs } from "pinia";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import SiteFavicon from "@/components/brand/SiteFavicon.vue";
import BrowserAnnotations from "@/components/right/BrowserAnnotations.vue";
import BrowserImportDialog from "@/components/right/BrowserImportDialog.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { siteHost, siteInitial } from "@/lib/site-url";
import { useOverlayGeometry } from "@/composables/useOverlayGeometry";
import { useBrowserOverlayGuard } from "@/composables/useBrowserOverlayGuard";
import { useBrowserStore } from "@/stores/browser";
import { useLayoutStore } from "@/stores/layout";
import { useRightPanelStore } from "@/stores/right-panel";
import { useSettingsStore } from "@/stores/settings";

const browserStore = useBrowserStore();
const bridgeHasFrames = !!window.vela?.browser?.annotationFrame;
const layoutStore = useLayoutStore();
const rightPanel = useRightPanelStore();
const settingsStore = useSettingsStore();
const { t } = useI18n();
const {
  status,
  tabs,
  activeTabId,
  urlInput,
  history,
  bookmarks,
  suggestions,
  showHome,
  annotating,
  panelNote,
  opening,
  navigationFailure,
  busy,
  isRunning,
  kernelLabel,
  consoleEntries,
  isPip,
  isPipHidden,
  visibility,
  browserSettings,
} = storeToRefs(browserStore);

const tabList = ref<HTMLElement | null>(null);
let disposed = false;
const viewHost = ref<HTMLElement | null>(null);
const urlInputEl = ref<InstanceType<typeof Input> | null>(null);
const urlBarContainer = ref<HTMLElement | null>(null);
const suggestOpen = ref(false);
const suggestIndex = ref(-1);
/** 用户是否用方向键明确选择过联想项 */
const suggestSelected = ref(false);
let unbind: (() => void) | null = null;
let ro: ResizeObserver | null = null;

/** 系统浏览器数据导入弹层（书签/历史/密码 CSV） */
const importOpen = ref(false);

/** 设置弹层（UA / 视口缩放） */
const settingsOpen = ref(false);
const uaDraft = ref("");
const zoomDraft = ref(100);
const browserSettingsLayer = ref<HTMLElement | null>(null);
const suggestionLayer = ref<HTMLElement | null>(null);
useOverlayGeometry(browserSettingsLayer);
useOverlayGeometry(suggestionLayer);

const settingsPending = ref(false);
const settingsError = ref("");
const settingsReady = ref(false);
const settingsTrigger = ref<InstanceType<typeof Button>>();

function closeSettings() {
  if (settingsPending.value) return;
  settingsOpen.value = false;
  settingsTrigger.value?.$el?.focus();
}

async function openSettings() {
  if (settingsOpen.value && settingsReady.value) return closeSettings();
  if (settingsPending.value) return;
  settingsOpen.value = true;
  settingsReady.value = false;
  settingsPending.value = true;
  settingsError.value = "";
  try {
    if (!window.vela?.browser?.getSettings) throw new Error(t("app.browser.ipcNotReadyFull"));
    await browserStore.loadBrowserSettingsState();
    uaDraft.value = browserSettings.value.userAgent;
    zoomDraft.value = browserSettings.value.zoomPercent;
    settingsReady.value = true;
    await nextTick();
    browserSettingsLayer.value?.querySelector<HTMLInputElement>("input")?.focus();
  } catch (cause) {
    settingsError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    settingsPending.value = false;
  }
}

async function saveSettings() {
  if (settingsPending.value || !settingsReady.value) return;
  settingsPending.value = true;
  settingsError.value = "";
  try {
    if (!window.vela?.browser?.setSettings) throw new Error(t("app.browser.ipcNotReadyFull"));
    await browserStore.updateBrowserSettings({
      userAgent: uaDraft.value.trim(),
      zoomPercent: zoomDraft.value,
    });
  } catch (cause) {
    settingsError.value = cause instanceof Error ? cause.message : String(cause);
    return;
  } finally {
    settingsPending.value = false;
  }
  closeSettings();
  browserStore.panelNote = uaDraft.value.trim()
    ? t("panels.settingsSaved")
    : t("panels.settingsSavedDefault");
}

/** 画中画切换：悬浮中 → 返回面板；后台运行 → 重新悬浮；否则进入悬浮 */
function togglePip() {
  if (isPip.value) {
    void browserStore.exitPip();
  } else if (isPipHidden.value) {
    void browserStore.enterPip();
  } else {
    void browserStore.enterPip();
  }
}

const formattedBookmarks = computed(() =>
  bookmarks.value.map((item) => ({
    ...item,
    host: siteHost(item.url),
    initial: siteInitial(item.url),
  })),
);

const formattedHistory = computed(() =>
  history.value.map((item) => ({
    ...item,
    host: siteHost(item.url),
    initial: siteInitial(item.url),
    timeLabel: formatTime(item.visitedAt),
  })),
);

/**
 * 页面存在但面板里看不到时的提示条：state=running 只代表导航可用，
 * 这里按主进程诊断（attached / hiddenReason / activeScope）给出真实原因。
 * 空面板不允许"看起来已打开"——没有证据就说明无法确认。
 */
const VISIBILITY_HINT_KEYS = {
  "other-workspace": "panels.browserHiddenOtherWorkspace",
  detached: "panels.browserHiddenViewHidden",
  hidden: "panels.browserHiddenViewHidden",
  "no-window": "panels.browserHiddenNoWindow",
  crashed: "panels.browserHiddenCrashed",
  "pip-moved": "panels.browserHiddenPipMoved",
  unknown: "panels.browserHiddenUnknown",
} as const;

const visibilityBanner = computed(() => {
  // 新标签页没有页面；画中画后台态有自己的提示条与动作
  if (browserStore.annotationFrame || showHome.value || isPipHidden.value || !status.value.url) {
    return null;
  }
  const current = visibility.value;
  if (current.state === "visible") {
    return null;
  }
  const reason = current.state === "hidden" && current.reason ? current.reason : "unknown";
  const action = reason === "crashed" ? "reopen" : reason === "detached" || reason === "hidden" ? "show" : null;
  return { reason, message: t(VISIBILITY_HINT_KEYS[reason]), action };
});

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function hostVisible(): boolean {
  return (
    !layoutStore.rightCollapsed &&
    !settingsStore.settingsOpen &&
    !showHome.value &&
    rightPanel.activeTab?.kind === "browser" &&
    Boolean(viewHost.value)
  );
}

async function pushBounds() {
  await nextTick();
  if (disposed) return;
  const el = viewHost.value;
  if (!el || showHome.value) {
    await browserStore.syncBounds(null, false);
    return;
  }
  const rect = el.getBoundingClientRect();
  await browserStore.syncBounds(rect, hostVisible());
}

function onBoundsEvent() {
  void pushBounds();
}

function onSubmitUrl() {
  suggestOpen.value = false;
  suggestSelected.value = false;
  void browserStore.openUrl();
}

/**
 * 打开联想列表。地址栏一旦拿过 DOM 焦点就不会再触发 focus：
 * 之后键盘焦点被原生 WebContentsView 抢走时，点击输入框既不会重开列表、
 * 也无法输入。所以 pointerdown（每次点击都会来）也要重新唤起。
 */
function openSuggestions() {
  suggestOpen.value = true;
  suggestIndex.value = -1;
  suggestSelected.value = false;
}

let focusTask: Promise<void> | null = null;

/** 把键盘焦点从原生视图抢回渲染层；IPC 回程可能把 DOM 焦点丢给 body，丢了自己再落回输入框 */
function reclaimKeyboardFocus() {
  focusTask ??= browserStore.focusHostInput().finally(() => {
    focusTask = null;
  });
  void focusTask.then(() => {
    if (document.activeElement === document.body) {
      urlInputEl.value?.focus();
    }
  });
}

function onFocusUrl() {
  openSuggestions();
  reclaimKeyboardFocus();
  // 与浏览器一致：聚焦即全选，直接输入就是替换旧地址
  urlInputEl.value?.select();
}

/** 点击地址栏：先补开联想并抢焦点（DOM 焦点未变时不会有 focus 事件） */
function onPointerDownUrl() {
  openSuggestions();
  reclaimKeyboardFocus();
}

function onBlurUrl(event: FocusEvent) {
  if (event.relatedTarget instanceof Element && event.relatedTarget.closest('[data-browser-suggestions]')) {
    return;
  }
  setTimeout(() => {
    // 抢焦点回程（以及原生视图让出焦点）也会触发 blur：焦点还在地址栏就当我没离开
    if (urlBarContainer.value?.contains(document.activeElement)) {
      return;
    }
    suggestOpen.value = false;
    suggestSelected.value = false;
  }, 150);
}

function onBlurSuggestions(event: FocusEvent) {
  if (!(event.relatedTarget instanceof Node) || !(event.currentTarget as HTMLElement).contains(event.relatedTarget)) {
    suggestOpen.value = false;
    suggestSelected.value = false;
  }
}

function onUrlKeydown(event: KeyboardEvent) {
  const hasSuggest = suggestOpen.value && suggestions.value.length > 0;

  if (event.key === "Enter") {
    event.preventDefault();
    // 仅在用户用 ↑↓ 明确选过联想项时才采用联想 URL；否则始终用输入框内容
    if (hasSuggest && suggestSelected.value) {
      const hit = suggestions.value[suggestIndex.value];
      if (hit) {
        urlInput.value = hit.url;
      }
    }
    void onSubmitUrl();
    return;
  }
  if (!hasSuggest) {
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
    suggestOpen.value = false;
    suggestSelected.value = false;
  }
}

function pickSuggestion(url: string) {
  urlInput.value = url;
  void onSubmitUrl();
}

const suggestLayerOpen = computed(() => suggestOpen.value && suggestions.value.length > 0);
// 地址建议是 HTML 弹层，而原生 WebContentsView 层级更高，必须临时隐藏视图。
useBrowserOverlayGuard(suggestLayerOpen);

function tabLabel(tab: { title: string; url: string }) {
  return tab.title || (tab.url !== "about:blank" && siteHost(tab.url)) || t("panels.newTab");
}

function activeTabButton() {
  return tabList.value?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
}

watch(activeTabId, () => {
  suggestOpen.value = false;
  activeTabButton()?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}, { flush: "post" });

async function newTab() {
  if (await browserStore.openNewTab()) {
    await nextTick();
    urlInputEl.value?.focus();
  }
}

async function onTabKey(event: KeyboardEvent, index: number) {
  if (event.altKey || event.metaKey || event.ctrlKey) return;
  const count = tabs.value.length;
  const next = {
    ArrowLeft: (index + count - 1) % count,
    ArrowRight: (index + 1) % count,
    Home: 0,
    End: count - 1,
    Delete: index,
  }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  const tab = tabs.value[next];
  if (!tab) return;
  if (event.key === "Delete") await browserStore.closeTab(tab.id);
  else await browserStore.selectTab(tab.id);
  await nextTick();
  activeTabButton()?.focus();
}

onMounted(() => {
  unbind = browserStore.bindEvents();
  browserStore.setBoundsPusher(pushBounds);
  window.addEventListener("resize", pushBounds);
  window.addEventListener("zen:browser-bounds-sync", onBoundsEvent);
  void browserStore.reconcileView();
});

watch(viewHost, (host) => {
  ro?.disconnect();
  if (host) {
    ro ??= new ResizeObserver(onBoundsEvent);
    ro.observe(host);
  }
}, { flush: "post" });

onBeforeUnmount(() => {
  disposed = true;
  window.removeEventListener("resize", pushBounds);
  window.removeEventListener("zen:browser-bounds-sync", onBoundsEvent);
  ro?.disconnect();
  unbind?.();
  // 切换工作区时旧面板会被卸载。主进程已隐藏旧视图，避免再对新工作区发送隐藏请求。
  browserStore.releaseBoundsPusher(pushBounds);
});

watch(
  () => [
    rightPanel.activeId,
    layoutStore.rightCollapsed,
    layoutStore.rightWidth,
    settingsStore.settingsOpen,
    showHome.value,
  ],
  () => {
    void pushBounds();
  },
);

// 状态驱动：可见性由主进程状态机裁决，这里只在面板确实能显示时按最新诊断补一次
// setVisible(true)（store 内按原因判断、只补一次），不再定时重推 bounds——
// 重推会和切工作区/画中画抢同一个视图。
watch(
  () => `${browserStore.visibility.state}|${browserStore.visibility.reason ?? ""}|${browserStore.status.url}`,
  () => {
    if (!hostVisible() || browserStore.overlayDepth > 0) {
      return;
    }
    void browserStore.rescueVisibility();
  },
);
</script>

<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
    <div class="flex min-w-0 shrink-0 items-center gap-1">
      <div
        ref="tabList"
        role="tablist"
        :aria-label="t('panels.browserTabs')"
        class="flex min-w-0 flex-1 gap-1 overflow-x-auto [scrollbar-width:thin]"
      >
        <div
          v-for="(tab, index) in tabs"
          :key="tab.id"
          role="presentation"
          class="group flex h-8 min-w-28 max-w-48 flex-1 items-center gap-0.5 rounded-[var(--radius-sm)] border pr-0.5"
          :class="tab.id === activeTabId
            ? 'border-[var(--color-line)] bg-[var(--color-menu-active)] font-medium text-[var(--color-txt-strong)]'
            : 'border-transparent text-[var(--color-dim)] hover:bg-[var(--color-menu-hover)] hover:text-[var(--color-txt)]'"
          @auxclick.middle.prevent="browserStore.closeTab(tab.id)"
        >
          <button
            type="button"
            role="tab"
            class="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-[var(--radius-sm)] pl-2 text-[length:var(--font-size-sm)]"
            :tabindex="tab.id === activeTabId ? 0 : -1"
            :aria-selected="tab.id === activeTabId"
            :title="tab.url && tab.url !== 'about:blank' ? [tabLabel(tab), tab.url].join('\n') : tabLabel(tab)"
            @click="browserStore.selectTab(tab.id)"
            @keydown="onTabKey($event, index)"
          >
            <SiteFavicon :url="tab.url" :size="14"><Globe class="size-3.5 shrink-0" aria-hidden="true" /></SiteFavicon>
            <span class="truncate">{{ tabLabel(tab) }}</span>
          </button>
          <Button
            variant="ghost"
            size="icon-xs"
            class="shrink-0"
            :aria-label="t('panels.closeBrowserTab', { title: tabLabel(tab) })"
            :title="t('panels.closeTab')"
            @click="browserStore.closeTab(tab.id)"
          >
            <X />
          </Button>
        </div>
      </div>
      <Button
        variant="ghost"
        size="icon-sm"
        class="shrink-0"
        :title="t('panels.newTabTitle')"
        :aria-label="t('panels.newTab')"
        @click="newTab"
      >
        <Plus />
      </Button>
    </div>
    <!-- 浏览器地址栏壳：左 导航 · 中 地址 · 右 操作（relative 承载设置弹层） -->
    <div class="inspector-toolbar browser-controls relative">
      <div class="flex flex-none items-center gap-0.5">
        <Button
          variant="ghost"
          size="icon-xs"
          :disabled="!isRunning || !status.canGoBack"
          :title="t('panels.back')"
          :aria-label="t('panels.back')"
          @click="browserStore.goBack()"
        >
          <ChevronLeft />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          :disabled="!isRunning || !status.canGoForward"
          :title="t('panels.forward')"
          :aria-label="t('panels.forward')"
          @click="browserStore.goForward()"
        >
          <ChevronRight />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          :disabled="busy || showHome"
          :title="t('panels.refresh')"
          :aria-label="t('panels.refresh')"
          @click="browserStore.reloadPage()"
        >
          <RotateCw :class="busy ? 'animate-spin' : ''" />
        </Button>
      </div>

      <div class="address-field relative min-w-0 flex-1">
        <form class="contents" @submit.prevent="onSubmitUrl">
          <div
            ref="urlBarContainer"
            class="flex h-7 items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--color-line)] bg-[var(--color-composer-surface)] px-2 [-webkit-app-region:no-drag]"
            :class="suggestOpen && suggestions.length ? 'rounded-b-none border-b-0' : ''"
          >
            <Globe class="size-3.5 flex-none text-[var(--color-dim)]" aria-hidden="true" />
            <Input
              ref="urlInputEl"
              v-model="urlInput"
              variant="ghost"
              class="h-7 min-w-0 flex-1 border-0 bg-transparent px-0 font-[family-name:var(--font-mono)] text-[12px] md:text-[12px] text-[var(--color-txt)] outline-none placeholder:text-[var(--color-dim)] focus-visible:border-[var(--ring)] [-webkit-app-region:no-drag]"
              :placeholder="t('panels.urlPlaceholder')"
              spellcheck="false"
              autocomplete="off"
              :aria-label="t('panels.urlBar')"
              @pointerdown="onPointerDownUrl"
              @focus="onFocusUrl"
              @blur="onBlurUrl"
              @keydown="onUrlKeydown"
            />
            <Button
              type="submit"
              variant="ghost"
              size="icon-sm"
              class="flex-none text-[var(--color-dim)] hover:text-[var(--color-txt-strong)]"
              :aria-label="t('panels.openAddress')"
              :title="t('panels.open')"
              :disabled="busy && !opening"
              @mousedown.prevent
            >
              <Search class="size-3.5" />
            </Button>
          </div>
        </form>
        <div
          v-if="suggestOpen && suggestions.length"
          ref="suggestionLayer"
          data-browser-suggestions
          class="absolute top-full right-0 left-0 z-[var(--z-popup)] max-h-48 overflow-auto rounded-b-[var(--radius-sm)] border border-[var(--color-line)] bg-[var(--color-raise)] py-1 shadow-[var(--shadow-menu)]"
          @focusout="onBlurSuggestions"
        >
          <Button
            v-for="(item, index) in suggestions"
            :key="item.url"
            variant="ghost"
            class="flex h-auto w-full flex-col items-start justify-start gap-0.5 rounded-none px-2.5 py-1.5 text-left font-normal"
            :class="
              index === suggestIndex
                ? 'bg-[var(--color-menu-active)] hover:bg-[var(--color-menu-active)] dark:hover:bg-[var(--color-menu-active)]'
                : 'hover:bg-[var(--color-menu-hover)] dark:hover:bg-[var(--color-menu-hover)]'
            "
            @mousedown.prevent
            @click="pickSuggestion(item.url)"
          >
            <span class="max-w-full truncate text-[12px] text-[var(--color-txt-strong)]">{{
              item.title || item.url
            }}</span>
            <span
              class="max-w-full truncate font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-dim)]"
              >{{ item.url }}</span
            >
          </Button>
        </div>
      </div>

      <div class="flex flex-none items-center gap-0.5">
        <Button
          variant="ghost"
          size="icon-xs"
          :class="isPip ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]' : ''"
          :title="t('panels.pipTitle')"
          :aria-label="t('panels.pip')"
          @click="togglePip()"
        >
          <PictureInPicture2 />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          ref="settingsTrigger"
          :aria-expanded="settingsOpen"
          :class="settingsOpen ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]' : ''"
          :title="t('panels.browserSettingsTitle')"
          :aria-label="t('panels.browserSettings')"
          @click="openSettings()"
        >
          <Settings2 />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          :title="t('panels.openInSystemBrowser')"
          :aria-label="t('panels.openInSystemBrowser')"
          :disabled="showHome && !urlInput && !navigationFailure"
          @click="browserStore.openInSystemBrowser()"
        >
          <ExternalLink />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          :class="
            annotating
              ? 'bg-[var(--color-menu-active)] text-[var(--color-txt-strong)]'
              : ''
          "
          :disabled="busy || showHome || status.pip || status.pipHidden"
          :aria-pressed="annotating"
          :title="t('panels.annotateTitle')"
          :aria-label="t('panels.annotate')"
          @click="annotating ? browserStore.stopAnnotate() : browserStore.startAnnotate()"
        >
          <Crosshair />
          <span v-if="!annotating && browserStore.annotations.length" class="text-[10px]">{{ browserStore.annotations.length }}</span>
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          :disabled="busy || showHome"
          :title="t('panels.screenshotTitle')"
          :aria-label="t('panels.screenshot')"
          @click="browserStore.takeScreenshot()"
        >
          <Camera />
        </Button>
      </div>

      <!-- 浏览器设置弹层：UA + 视口缩放，保存后主进程持久化（~/.zen/config.json）。
           必须在地址栏壳（relative）内部：原先放在壳外，absolute 会锚到更外层容器（top-full = 整个面板高度），
           弹层落到面板底部之外且被 overflow-hidden 裁剪，表现为「点击设置没反应」 -->
      <div
        v-if="settingsOpen"
        ref="browserSettingsLayer"
        :aria-busy="settingsPending"
        @keydown.esc.stop="closeSettings"
        class="absolute top-full right-0 z-[var(--z-popup)] mt-1 max-h-[55vh] w-72 max-w-full overflow-auto rounded-[var(--radius-sm)] border border-[var(--color-line)] bg-[var(--color-raise)] p-2.5 shadow-[var(--shadow-menu)]"
      >
        <div class="mb-1 text-[12px] font-medium text-[var(--color-txt-strong)]">
          {{ t("panels.browserSettings") }}
        </div>
        <p v-if="settingsError" role="alert" class="mb-2 text-xs text-[var(--color-err)] [overflow-wrap:anywhere]">{{ settingsError }}</p>
        <p v-if="settingsPending" role="status" class="mb-2 text-xs">{{ t('panels.loading') }}</p>
        <fieldset v-if="settingsReady" class="min-w-0" :disabled="settingsPending">
        <label class="mb-2 block">
          <span class="mb-0.5 block text-[11px] text-[var(--color-dim)]">
            {{ t("panels.uaLabel") }}
          </span>
          <Input
            v-model="uaDraft"
            variant="ghost"
            class="h-7 w-full border border-[var(--color-line)] bg-[var(--color-composer-surface)] px-2 font-[family-name:var(--font-mono)] text-[11px] md:text-[11px] text-[var(--color-txt)]"
            placeholder="Mozilla/5.0 …"
            spellcheck="false"
            autocomplete="off"
            @keydown.enter.prevent="!$event.isComposing && saveSettings()"
          />
        </label>
        <label class="mb-2 block">
          <span class="mb-0.5 block text-[11px] text-[var(--color-dim)]">
            {{ t("panels.zoomLabel") }}
          </span>
          <Select
            :model-value="String(zoomDraft)"
            @update:model-value="zoomDraft = Number($event)"
          >
            <SelectTrigger
              size="sm"
              class="w-full rounded-[var(--radius-sm)] border-[var(--color-line)] bg-[var(--color-composer-surface)] px-1.5 text-[12px] text-[var(--color-txt)]"
              :aria-label="t('panels.zoomLabel')"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="50">50%</SelectItem>
                <SelectItem value="67">67%</SelectItem>
                <SelectItem value="80">80%</SelectItem>
                <SelectItem value="90">90%</SelectItem>
                <SelectItem value="100">{{ t("panels.zoomDefault") }}</SelectItem>
                <SelectItem value="110">110%</SelectItem>
                <SelectItem value="125">125%</SelectItem>
                <SelectItem value="150">150%</SelectItem>
                <SelectItem value="200">200%</SelectItem>
                <SelectItem value="300">300%</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
        </label>
        </fieldset>
        <div class="flex flex-wrap items-center justify-end gap-1">
          <Button variant="ghost" size="xs" class="font-normal text-[11px] md:text-[11px] text-[var(--color-dim)]" :disabled="settingsPending" @click="closeSettings">
            {{ t("panels.cancel") }}
          </Button>
          <Button v-if="!settingsReady" size="xs" :disabled="settingsPending" @click="openSettings">{{ t('common.retry') }}</Button>
          <Button v-else size="xs" :disabled="settingsPending" class="font-normal text-[11px] md:text-[11px]" @click="saveSettings()">
            {{ t("panels.save") }}
          </Button>
        </div>
      </div>
    </div>

    <div class="flex flex-none items-center gap-2 text-[11px] text-[var(--color-dim)]">
      <span class="truncate font-[family-name:var(--font-mono)]">{{ kernelLabel }}</span>
      <span v-if="annotating && !browserStore.annotationFrame" class="flex-none text-[var(--color-accent)]">
        {{ t("panels.annotating") }}
      </span>
      <span class="min-w-0 flex-1 truncate" role="status">
        <template v-if="opening">{{ t('app.browser.openingUrl', { url: opening }) }}</template>
        <template v-else-if="panelNote !== navigationFailure?.message">{{ panelNote }}</template>
      </span>
    </div>


    <div v-if="navigationFailure" class="flex flex-none items-start gap-2 text-[11px] text-[var(--color-err)]">
      <div class="min-w-0 flex-1 break-all" role="alert">
        <div>{{ t('app.browser.failedAddress', { url: navigationFailure.url }) }}</div>
        <div>{{ navigationFailure.message }}</div>
      </div>
      <Button
        variant="outline"
        size="xs"
        class="flex-none"
        :aria-label="t('app.browser.retryAddress')"
        @click="browserStore.retryNavigation()"
      >
        {{ t('app.browser.retryAddress') }}
      </Button>
    </div>
    <div v-else-if="status.error && !opening" class="flex-none text-[11px] text-[var(--color-err)]">
      {{ status.error }}
    </div>

    <!-- 页面存在但面板里看不到：条形提示说明原因，需要时给一键修复（不遮挡内容区） -->
    <div
      v-if="visibilityBanner"
      data-browser-visibility-banner
      :data-reason="visibilityBanner.reason"
      :data-action="visibilityBanner.action ?? 'none'"
      class="flex flex-none items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-[var(--color-sunken)] px-2 py-1 text-[11px] text-[var(--color-dim)]"
    >
      <Globe class="size-3.5 flex-none" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate" role="status">{{ visibilityBanner.message }}</span>
      <Button
        v-if="visibilityBanner.action === 'show'"
        variant="ghost"
        size="xs"
        data-browser-visibility-action="show"
        class="h-auto flex-none px-1 font-normal text-[11px] md:text-[11px] text-[var(--color-accent)]"
        @click="browserStore.showView()"
      >
        {{ t("panels.browserHiddenShow") }}
      </Button>
      <Button
        v-else-if="visibilityBanner.action === 'reopen'"
        variant="ghost"
        size="xs"
        data-browser-visibility-action="reopen"
        class="h-auto flex-none px-1 font-normal text-[11px] md:text-[11px] text-[var(--color-accent)]"
        @click="browserStore.reloadPage()"
      >
        {{ t("panels.browserHiddenReopen") }}
      </Button>
    </div>

    <!-- 画中画已关闭、页面后台运行：提示并允许拉回面板/恢复悬浮 -->
    <div
      v-if="isPipHidden"
      class="flex flex-none items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-[var(--color-sunken)] px-2 py-1 text-[11px] text-[var(--color-dim)]"
    >
      <PictureInPicture2 class="size-3.5 flex-none" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate">{{ t("panels.pipHiddenNote") }}</span>
      <Button
        variant="ghost"
        size="xs"
        class="h-auto flex-none px-1 font-normal text-[11px] md:text-[11px] text-[var(--color-accent)]"
        @click="browserStore.enterPip()"
      >
        {{ t("panels.restorePip") }}
      </Button>
      <Button
        variant="ghost"
        size="xs"
        class="h-auto flex-none px-1 font-normal text-[11px] md:text-[11px] text-[var(--color-dim)]"
        @click="browserStore.exitPip()"
      >
        {{ t("panels.backToPanel") }}
      </Button>
    </div>

    <!-- 新标签 / 历史页 -->
    <div
      v-if="showHome"
      class="min-h-0 flex-1 overflow-auto rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-[var(--color-sunken)] p-2"
    >
      <div class="mb-2 flex items-center gap-1.5 text-[12px] text-[var(--color-mut)]">
        <Search class="size-3.5" aria-hidden="true" />
        <span class="flex-none">{{ t("panels.historyLinks") }}</span>
        <Tag
            size="compact"
            variant="secondary"
          v-if="formattedHistory.length"
          class="bg-[var(--color-chip-bg)] tabular-nums text-[var(--color-dim)]"
        >
          {{ formattedHistory.length }}
        </Tag>
        <Button
          variant="ghost"
          size="xs"
          class="ml-auto h-auto flex-none px-1 font-normal text-[11px] md:text-[11px] text-[var(--color-dim)] hover:bg-transparent! hover:text-[var(--color-txt)]"
          :title="t('panels.importTitle')"
          @click="importOpen = true"
        >
          {{ t("panels.importEntry") }}
        </Button>
        <Button
          v-if="history.length"
          variant="ghost"
          size="xs"
          class="h-auto flex-none px-1 font-normal text-[11px] md:text-[11px] text-[var(--color-dim)] hover:bg-transparent! hover:text-[var(--color-txt)]"
          @click="browserStore.clearHistory()"
        >
          {{ t("panels.clearHistory") }}
        </Button>
      </div>
      <!-- 书签卡片：导入/收藏的站点，点击直接打开 -->
      <div v-if="formattedBookmarks.length" class="mb-2 flex items-center gap-1.5 text-[12px] text-[var(--color-mut)]">
        <Bookmark class="size-3.5" aria-hidden="true" />
        <span class="flex-none">{{ t("panels.bookmarks") }}</span>
        <Tag
            size="compact"
            variant="secondary"
          class="bg-[var(--color-chip-bg)] tabular-nums text-[var(--color-dim)]"
        >
          {{ formattedBookmarks.length }}
        </Tag>
      </div>
      <ul v-if="formattedBookmarks.length" class="m-0 mb-3 grid list-none grid-cols-1 gap-1.5 p-0">
        <li v-for="item in formattedBookmarks" :key="item.url">
          <div
            class="group flex items-stretch rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-[var(--color-set-card)] transition-colors hover:border-[var(--color-line)] hover:bg-[var(--color-menu-hover)]"
          >
            <Button
              variant="ghost"
              class="h-auto min-w-0 flex-1 items-start justify-start gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left font-normal hover:bg-transparent! dark:hover:bg-transparent!"
              :title="item.url"
              @click="browserStore.openUrl(item.url)"
            >
              <span
                class="mt-0.5 inline-flex size-6 flex-none items-center justify-center rounded-[6px] bg-[var(--color-chip-bg)] text-[11px] font-semibold text-[var(--color-mut)]"
                aria-hidden="true"
              >
                <SiteFavicon :url="item.url" :size="16">{{ item.initial }}</SiteFavicon>
              </span>
              <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                <span class="truncate text-[12px] text-[var(--color-txt)]">
                  {{ item.title || item.host }}
                </span>
                <span
                  class="truncate font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-dim)]"
                >
                  {{ item.host }}
                </span>
              </span>
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              class="hidden flex-none self-start text-[var(--color-dim)] hover:text-[var(--color-del)] group-hover:inline-flex focus-visible:inline-flex"
              :aria-label="t('panels.deleteBookmark')"
              :title="t('panels.deleteBookmark')"
              @click="browserStore.removeBookmark(item.url)"
            >
              <X class="size-3.5" />
            </Button>
          </div>
        </li>
      </ul>

      <div v-if="!formattedHistory.length" class="px-1 py-6 text-center text-[12px] text-[var(--color-dim)]">
        {{ t("panels.noHistory") }}
      </div>
      <!-- 历史卡片：每条一个独立卡片（站点徽标 + 标题 + 域名 + 时间），悬停时右上角时间让位给删除 -->
      <ul v-else class="m-0 grid list-none grid-cols-1 gap-1.5 p-0">
        <li v-for="item in formattedHistory" :key="item.url">
          <div
            class="group flex items-stretch rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-[var(--color-set-card)] transition-colors hover:border-[var(--color-line)] hover:bg-[var(--color-menu-hover)]"
          >
            <Button
              variant="ghost"
              class="h-auto min-w-0 flex-1 items-start justify-start gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left font-normal hover:bg-transparent! dark:hover:bg-transparent!"
              :title="item.url"
              @click="browserStore.openUrl(item.url)"
            >
              <span
                class="mt-0.5 inline-flex size-6 flex-none items-center justify-center rounded-[6px] bg-[var(--color-chip-bg)] text-[11px] font-semibold text-[var(--color-mut)]"
                aria-hidden="true"
              >
                <SiteFavicon :url="item.url" :size="16">{{ item.initial }}</SiteFavicon>
              </span>
              <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                <span class="flex min-w-0 items-baseline gap-2">
                  <span class="min-w-0 flex-1 truncate text-[12px] text-[var(--color-txt)]">
                    {{ item.title || item.host }}
                  </span>
                  <span
                    class="flex-none text-[10px] tabular-nums text-[var(--color-dim)] group-hover:hidden"
                  >
                    {{ item.timeLabel }}
                  </span>
                </span>
                <span
                  class="truncate font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-dim)]"
                >
                  {{ item.host }}
                </span>
              </span>
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              class="hidden flex-none self-start text-[var(--color-dim)] hover:text-[var(--color-del)] group-hover:inline-flex focus-visible:inline-flex"
              :aria-label="t('panels.deleteHistoryItem')"
              :title="t('panels.deleteHistoryItem')"
              @click="browserStore.removeHistory(item.url)"
            >
              <X class="size-3.5" />
            </Button>
          </div>
        </li>
      </ul>
    </div>

    <!-- WebContentsView 宿主：主进程视图叠在该矩形上（必须 relative，避免 absolute 逃逸到窗口左上角） -->
    <div
      v-else
      ref="viewHost"
      class="relative min-h-[160px] flex-1 overflow-hidden rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-[var(--color-sunken)]"
      data-browser-view-host
    >
      <BrowserAnnotations v-if="browserStore.annotationFrame || (browserStore.annotations.length && !bridgeHasFrames)" />
    </div>

    <BrowserImportDialog v-model:open="importOpen" />

    <div
      v-if="consoleEntries.length"
      class="max-h-24 flex-none overflow-auto rounded-[var(--radius-sm)] border border-[var(--color-line-soft)] bg-[var(--color-sunken)] p-2 font-[family-name:var(--font-mono)] text-[11px] text-[var(--color-txt)]"
    >
      <div v-for="(entry, index) in consoleEntries.slice(-8)" :key="index" class="truncate">
        [{{ entry.level }}] {{ entry.text }}
      </div>
    </div>
  </div>
</template>
