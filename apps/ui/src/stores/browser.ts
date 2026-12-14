import { defineStore } from "pinia";
import { computed, ref, watch } from "vue";

import type {
  BrowserActionResult,
  BrowserConsoleEntry,
  BrowserElementRef,
  BrowserExtractResult,
  BrowserBookmarkItem,
  BrowserHiddenReason,
  BrowserHistoryItem,
  BrowserImportSourceId,
  BrowserSettings,
  BrowserSnapshot,
  BrowserStatus,
  BrowserViewBounds,
  StoredPasswordEntry,
} from "@vela/shared";
import { DEFAULT_BROWSER_SETTINGS } from "@vela/shared";
import { useChatStore } from "@/stores/chat";
import { createBrowserHistory, loadSessionHistory, saveHistory } from "@/stores/browser-history";
import { buildPageContextText, emptyStatus, normalizeBrowserUrl } from "@/stores/browser-utils";
import { createSessionBuckets } from "@/stores/session-buckets";
import { useLayoutStore } from "@/stores/layout";
import { useRightPanelStore } from "@/stores/right-panel";
import { i18n } from "@/locales";

export { normalizeBrowserUrl };

/** 单个工作区的浏览器面板状态（分桶快照）；共享原生视图与运行态不随切换销毁 */
interface NavigationFailure {
  url: string;
  message: string;
}

/** 面板里页面到底看不看得见：主进程诊断字段的三态结论（unknown = 没有证据，不谎报可见） */
export interface BrowserVisibility {
  state: "visible" | "hidden" | "unknown";
  /** 仅 state === "hidden" 时有值 */
  reason: BrowserHiddenReason | null;
}

interface BrowserBucketState {
  urlInput: string;
  pageUrl: string | null;
  navigationFailure: NavigationFailure | null;
  showHome: boolean;
  panelNote: string;
  lastSnapshot: BrowserSnapshot | null;
  lastExtract: BrowserExtractResult | null;
  lastPicked: BrowserElementRef | null;
  lastScreenshotPath: string;
  consoleEntries: BrowserConsoleEntry[];
  history: BrowserHistoryItem[];
  bookmarks: BrowserBookmarkItem[];
}

function historyStorageKey(scopeId: string): string {
  return `zen.browser.history:${scopeId}`;
}

/** 书签按工作区分桶持久化（与历史同构，纯本地；导入或手动收藏写入） */
function bookmarksStorageKey(scopeId: string): string {
  return `zen.browser.bookmarks:${scopeId}`;
}

const BOOKMARKS_LIMIT = 200;

function loadBookmarks(scopeId: string): BrowserBookmarkItem[] {
  try {
    const raw = localStorage.getItem(bookmarksStorageKey(scopeId));
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(list)) {
      return [];
    }
    return list
      .filter(
        (item): item is BrowserBookmarkItem =>
          Boolean(item) &&
          typeof (item as BrowserBookmarkItem).url === "string" &&
          Boolean((item as BrowserBookmarkItem).url),
      )
      .slice(0, BOOKMARKS_LIMIT);
  } catch {
    return [];
  }
}

function saveBookmarks(scopeId: string, items: BrowserBookmarkItem[]): void {
  try {
    localStorage.setItem(bookmarksStorageKey(scopeId), JSON.stringify(items.slice(0, BOOKMARKS_LIMIT)));
  } catch {
    // quota / private mode
  }
}

export const useBrowserStore = defineStore("browser", () => {
  const status = ref<BrowserStatus>(emptyStatus());
  const urlInput = ref("");
  const consoleEntries = ref<BrowserConsoleEntry[]>([]);
  const lastSnapshot = ref<BrowserSnapshot | null>(null);
  const lastExtract = ref<BrowserExtractResult | null>(null);
  const lastPicked = ref<BrowserElementRef | null>(null);
  const panelNote = ref("");
  const busy = ref(false);
  const opening = ref("");
  const navigationFailure = ref<NavigationFailure | null>(null);
  // null: 尚未恢复原生页面；空串: 当前工作区没有已提交的页面。
  const pageUrl = ref<string | null>(null);
  let navigationSequence = 0;
  const pendingOpens = new Map<string, number>();
  /** 浏览历史本体（按工作区分桶）；初始用旧版全局历史兜底，bindWorkspaceScope 后按工作区恢复 */
  const history = ref<BrowserHistoryItem[]>(loadSessionHistory(""));
  /** 书签本体（按工作区分桶）：系统浏览器导入 + 当前页收藏 */
  const bookmarks = ref<BrowserBookmarkItem[]>(loadBookmarks(""));
  const { suggestions, pushHistory, removeHistory, clearHistory } = createBrowserHistory({
    urlInput,
    panelNote,
    history,
    persist: (items) => {
      const key = buckets.activeKey;
      if (key) {
        saveHistory(historyStorageKey(key), items);
      }
    },
  });
  /** 新标签/历史页：原生视图隐藏，展示历史列表 */
  const showHome = ref(true);
  /** 渲染层弹窗（技能/MCP 等 HTML 覆盖层）打开期间压制原生视图：WebContentsView 层级高于一切 HTML */
  const overlayDepth = ref(0);
  /**
   * 原生视图最近一次推送的窗口内矩形（CSS px，与 Electron DIP 一致，无需 DPR 换算），
   * 供弹层几何判定（useOverlayGeometry）：面板收起/历史页/画中画时为 null。
   * 弹层压制（overlayDepth>0）期间保留——视图只是暂时隐藏，几何未变。
   */
  const viewRect = ref<BrowserViewBounds | null>(null);
  const annotating = ref(false);
  const lastScreenshotPath = ref("");
  /** 浏览器设置（UA / 缩放），持久化在 ~/.zen/config.json */
  const browserSettings = ref<BrowserSettings>({ ...DEFAULT_BROWSER_SETTINGS });

  const isRunning = computed(() => status.value.state === "running");
  const isPip = computed(() => status.value.pip);
  const isPipHidden = computed(() => status.value.pipHidden);
  /** 诊断字段透传：旧主进程没给时保持 undefined（下游一律按 unknown 处理，不谎报可见） */
  const pageAlive = computed(() => status.value.pageAlive);
  const attached = computed(() => status.value.attached);
  const hiddenReason = computed(() => status.value.hiddenReason ?? null);
  const activeScope = computed(() => status.value.activeScope ?? null);
  /**
   * 可见性三态：state=running 只代表导航可用，不能当「已打开且可见」。
   * - hidden(reason)：主进程给出明确原因，或渲染层工作区与主进程活动工作区不一致
   * - visible：主进程确认已挂到当前窗口且自身可见
   * - unknown：诊断字段缺失（旧主进程）或主进程自己判断不了 —— 不谎报可见
   */
  const visibility = computed<BrowserVisibility>(() => {
    const current = status.value;
    const reason = current.hiddenReason ?? null;
    if (reason) {
      return { state: "hidden", reason };
    }
    // 页面开在别的工作区：即使 attached 为 true 也在当前面板之外
    const scope = buckets.activeKey;
    if (scope && current.activeScope && scope !== current.activeScope) {
      return { state: "hidden", reason: "other-workspace" };
    }
    if (current.attached === true) {
      return { state: "visible", reason: null };
    }
    return { state: "unknown", reason: null };
  });

  /** 面板里重新显示被隐藏的视图（复用现有 setVisible 通道），随后按当前布局重推几何 */
  async function showView(): Promise<void> {
    const zen = window.vela?.browser;
    if (!zen?.setVisible) {
      return;
    }
    await zen.setVisible(true);
    await pushBoundsNow();
  }
  const kernelLabel = computed(() => {
    if (status.value.electronVersion || status.value.chromeVersion) {
      return `Electron ${status.value.electronVersion} · Chromium ${status.value.chromeVersion}`;
    }
    return i18n.global.t("app.browser.embeddedChromium");
  });

  /**
   * 浏览器面板状态按工作区分桶：地址栏 / 新标签页 / 提示 / 快照 / 历史 等
   * 同一工作目录的会话共享浏览现场；切换工作区时快照入桶、切回恢复。
   * 共享原生视图（单实例）不销毁；切换后若浏览器面板已打开，
   * 把视图导航对齐到恢复工作区的页面。
   */
  const buckets = createSessionBuckets<BrowserBucketState>({
    initial: (key) => ({
      urlInput: "",
      pageUrl: null,
      navigationFailure: null,
      showHome: true,
      panelNote: "",
      lastSnapshot: null,
      lastExtract: null,
      lastPicked: null,
      lastScreenshotPath: "",
      consoleEntries: [],
      history: loadSessionHistory(key),
      bookmarks: loadBookmarks(key),
    }),
    capture: () => ({
      urlInput: urlInput.value,
      pageUrl: pageUrl.value,
      navigationFailure: navigationFailure.value,
      showHome: showHome.value,
      panelNote: panelNote.value,
      lastSnapshot: lastSnapshot.value,
      lastExtract: lastExtract.value,
      lastPicked: lastPicked.value,
      lastScreenshotPath: lastScreenshotPath.value,
      consoleEntries: consoleEntries.value,
      history: history.value,
      bookmarks: bookmarks.value,
    }),
    restore: (state) => {
      urlInput.value = state.urlInput;
      pageUrl.value = state.pageUrl;
      navigationFailure.value = state.navigationFailure;
      showHome.value = state.showHome;
      panelNote.value = state.panelNote;
      lastSnapshot.value = state.lastSnapshot;
      lastExtract.value = state.lastExtract;
      lastPicked.value = state.lastPicked;
      lastScreenshotPath.value = state.lastScreenshotPath;
      consoleEntries.value = state.consoleEntries;
      history.value = state.history;
      bookmarks.value = state.bookmarks ?? [];
    },
  });

  let scopeStatus: Promise<boolean> | undefined;

  /** 恢复已提交页面；不把编辑中的文字或失败地址当成恢复目标。 */
  async function reconcileView() {
    const sequence = navigationSequence;
    const synced = await (scopeStatus ?? syncStatus());
    if (!synced || sequence !== navigationSequence || pendingOpens.has(buckets.activeKey) || isPip.value || isPipHidden.value) {
      return;
    }
    const current = status.value;
    if (pageUrl.value === null && current.state === "running" && current.url && current.url !== "about:blank" && !current.error) {
      pageUrl.value = current.url;
      urlInput.value ||= current.url;
      showHome.value = false;
    } else if (!showHome.value && pageUrl.value && current.url !== pageUrl.value && !navigationFailure.value) {
      await navigateTo(pageUrl.value, urlInput.value === pageUrl.value);
      return;
    }
    void syncBoundsHost();
  }

  /** 工作区切换入口（chat store 调用）：面板状态入桶/恢复，视图按需对齐 */
  function bindWorkspaceScope(workspaceId: string) {
    if (!buckets.switchTo(workspaceId)) {
      return;
    }
    navigationSequence += 1;
    opening.value = "";
    scopeStatus = undefined;
    status.value = emptyStatus();
    annotating.value = false;
    window.vela?.browser?.setScope?.(workspaceId);
    if (useRightPanelStore().hasKind("browser")) {
      // 切换 IPC 生效前，队列里还可能有旧工作区广播。
      const snapshot = syncStatus();
      scopeStatus = snapshot;
      void snapshot.then(() => {
        if (scopeStatus === snapshot) {
          scopeStatus = undefined;
        }
      });
      void reconcileView();
    }
  }

  function bindEvents() {
    const zen = window.vela;
    if (!zen?.browser) {
      panelNote.value = i18n.global.t("app.browser.ipcNotReadyFull");
      return () => undefined;
    }
    const offStatus = zen.browser.onStatus((next) => {
      if (scopeStatus) {
        return;
      }
      const prevUrl = status.value.url;
      status.value = next;
      if (!next.picking) {
        annotating.value = false;
      }
      // open() 的结果才决定是否提交地址和历史；中间状态仅更新原生视图元数据。
      if (pendingOpens.has(buckets.activeKey)) {
        return;
      }
      if (next.error) {
        if (!navigationFailure.value && next.url === pageUrl.value) {
          panelNote.value = next.error;
        }
        return;
      }
      if (next.url && next.url !== "about:blank" && next.url !== prevUrl) {
        if (urlInput.value === (pageUrl.value ?? "")) {
          urlInput.value = next.url;
        }
        pageUrl.value = next.url;
        navigationFailure.value = null;
        showHome.value = false;
        pushHistory(next.url, next.title);
        ensurePanelVisible();
      }
    });
    const offPick = zen.browser.onElementPicked((ref) => {
      lastPicked.value = ref;
      annotating.value = false;
      status.value = { ...status.value, picking: false };
      insertElementAtCaret(ref);
    });
    return () => {
      offStatus();
      offPick();
    };
  }

  function insertElementAtCaret(ref: BrowserElementRef) {
    const chat = useChatStore();
    const mark = chat.insertBrowserElement(ref);
    panelNote.value = i18n.global.t("app.browser.elementTagInserted", { label: mark.label });
    lastPicked.value = ref;
  }

  /** Agent 使用 browser* 工具时：自动展示右栏浏览器并同步导航 */
  function ensurePanelVisible() {
    const layout = useLayoutStore();
    const right = useRightPanelStore();
    layout.ensureRightOpen();
    right.ensureTab("browser");
  }

  async function onAgentBrowserTool(toolName: string, args: unknown) {
    ensurePanelVisible();
    const record = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    if (toolName === "browserOpen" && typeof record.url === "string" && record.url.trim()) {
      await navigateTo(record.url, urlInput.value === (pageUrl.value ?? ""));
      return;
    }
    if (opening.value) {
      return;
    }
    panelNote.value = i18n.global.t("app.browser.agentUsingTool", { name: toolName });
    const sequence = navigationSequence;
    await ensureRunning();
    if (sequence === navigationSequence && isRunning.value && pageUrl.value === status.value.url) {
      showHome.value = false;
      void syncBoundsHost();
    }
  }

  async function syncStatus() {
    const zen = window.vela?.browser;
    if (!zen?.status) {
      return false;
    }
    const sequence = navigationSequence;
    const before = status.value;
    const next = await zen.status().catch(() => null);
    if (!next || sequence !== navigationSequence) {
      return false;
    }
    if (status.value === before) {
      status.value = next;
    }
    return true;
  }

  async function ensureRunning() {
    const zen = window.vela?.browser;
    if (!zen) {
      panelNote.value = i18n.global.t("app.browser.ipcNotReady");
      return status.value;
    }
    const sequence = navigationSequence;
    const before = status.value;
    panelNote.value = i18n.global.t("app.browser.starting");
    try {
      const next = await zen.ensureRunning();
      if (sequence === navigationSequence) {
        if (status.value === before) {
          status.value = next;
        }
        panelNote.value = next.error || i18n.global.t("app.browser.ready");
      }
    } catch (error) {
      if (sequence === navigationSequence) {
        panelNote.value = error instanceof Error ? error.message : i18n.global.t("app.browser.startFailed");
      }
    }
    return status.value;
  }

  async function syncBounds(rect: DOMRect | null, visible: boolean) {
    const zen = window.vela?.browser;
    if (!zen) {
      viewRect.value = null;
      return;
    }
    // 画中画悬浮/后台运行时不推送面板 bounds：视图由主进程 PiP 逻辑接管，面板推送会把它拽回主窗口
    if (status.value.pip || status.value.pipHidden) {
      viewRect.value = null;
      return;
    }
    // 同步几何记录（不含 overlayDepth：压制期间视图只是隐藏，矩形不变）
    viewRect.value =
      visible && !showHome.value && rect && rect.width >= 2 && rect.height >= 2
        ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
        : null;
    // 历史页/弹窗压制/隐藏时不对齐原生视图
    const effective = visible && !showHome.value && overlayDepth.value === 0;
    if (!effective || !rect || rect.width < 2 || rect.height < 2) {
      await zen.setBounds(null, false);
      return;
    }
    await zen.setBounds(
      { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      true,
    );
  }

  function failOpen(url: string, message: string) {
    navigationFailure.value = { url, message };
    panelNote.value = message;
    if (!pageUrl.value || status.value.url !== pageUrl.value) {
      showHome.value = true;
    }
  }

  function openUrl(url = urlInput.value) {
    return navigateTo(url, true);
  }

  function retryNavigation() {
    const failure = navigationFailure.value;
    if (failure) {
      return navigateTo(failure.url, urlInput.value === failure.url);
    }
  }

  async function navigateTo(raw: string, updateAddress: boolean) {
    const zen = window.vela?.browser;
    if (!zen) {
      panelNote.value = i18n.global.t("app.browser.ipcNotReady");
      return;
    }
    const url = normalizeBrowserUrl(raw);
    if (!url) {
      openNewTab();
      panelNote.value = i18n.global.t("app.browser.enterAddress");
      return;
    }
    const sequence = ++navigationSequence;
    const scope = buckets.activeKey;
    pendingOpens.set(scope, sequence);
    pageUrl.value ??= "";
    opening.value = url;
    navigationFailure.value = null;
    panelNote.value = "";
    if (updateAddress) {
      urlInput.value = url;
    }
    ensurePanelVisible();
    try {
      const result = await zen.open(url);
      if (sequence !== navigationSequence || result.cancelled) {
        return;
      }
      if (result.download) {
        panelNote.value = i18n.global.t("app.browser.downloadRequested");
        return;
      }
      if (!result.ok) {
        failOpen(url, result.error || i18n.global.t("app.browser.openFailed"));
        return;
      }
      status.value = { ...status.value, state: "running", url: result.url, title: result.title, error: undefined };
      if (updateAddress && urlInput.value === url) {
        urlInput.value = result.url;
      }
      pageUrl.value = result.url;
      showHome.value = false;
      pushHistory(result.url, result.title);
      panelNote.value = i18n.global.t("app.browser.opened", { title: result.title || result.url });
      void syncBoundsHost();
    } catch (error) {
      if (sequence === navigationSequence) {
        failOpen(url, error instanceof Error ? error.message : i18n.global.t("app.browser.openAddressFailed"));
      }
    } finally {
      if (pendingOpens.get(scope) === sequence) {
        pendingOpens.delete(scope);
      }
      if (sequence === navigationSequence) {
        opening.value = "";
      }
    }
  }

  /** 由面板注入的 bounds 推送器（避免 store 无法直接读 DOM） */
  let boundsPusher: (() => Promise<void>) | null = null;
  function setBoundsPusher(fn: (() => Promise<void>) | null) {
    boundsPusher = fn;
  }
  async function pushBoundsNow() {
    if (boundsPusher) {
      await boundsPusher();
      return;
    }
    window.dispatchEvent(new CustomEvent("zen:browser-bounds-sync"));
  }

  let boundsTimer: ReturnType<typeof setTimeout> | null = null;
  async function syncBoundsHost() {
    if (boundsTimer) {
      clearTimeout(boundsTimer);
    }
    boundsTimer = setTimeout(() => {
      void pushBoundsNow();
    }, 0);
  }

  /** 地址栏聚焦时把焦点从 WebContentsView 抢回渲染进程，保证能输入 */
  async function focusHostInput() {
    const zen = window.vela?.browser;
    if (zen?.focusHost) {
      await zen.focusHost();
    }
  }

  /**
   * 系统文件弹窗会被内嵌浏览器视图盖住：弹窗打开前隐藏原生视图，
   * 返回恢复函数（弹窗关闭后调用，按当前布局重新显示并对齐 bounds）。
   */
  async function beginFileDialog(): Promise<() => Promise<void>> {
    const zen = window.vela?.browser;
    if (!zen || !isRunning.value || showHome.value) {
      return async () => undefined;
    }
    await zen.setVisible(false);
    return async () => {
      await zen.setVisible(true);
      await pushBoundsNow();
    };
  }

  /**
   * 一次性补救（状态驱动，不再定时重推）：主进程诊断出「页面在、视图却没显示」，
   * 且原因属于可自愈的 detached / hidden 时，补一次 setVisible(true)。
   * 可见性由主进程状态机统一裁决，渲染层不重推几何、不循环——切工作区
   * （other-workspace）与画中画后台态都不该被这里拉回前台。
   */
  let rescuing = false;
  let rescuedKey = "";
  async function rescueVisibility(): Promise<void> {
    const current = visibility.value;
    if (current.state === "visible") {
      // 已确认可见：清掉一次性标记，下一次真隐藏还能再补一次
      rescuedKey = "";
      return;
    }
    const zen = window.vela?.browser;
    if (!zen?.setVisible || showHome.value || !status.value.url) {
      return;
    }
    // 悬浮/后台态由主进程 PiP 逻辑接管：setVisible(true) 会把页面抢回主窗口
    if (isPip.value || isPipHidden.value) {
      return;
    }
    if (current.state !== "hidden" || (current.reason !== "detached" && current.reason !== "hidden")) {
      return;
    }
    const key = `${status.value.url}|${current.reason}`;
    if (rescuing || rescuedKey === key) {
      return;
    }
    rescuing = true;
    rescuedKey = key;
    try {
      await zen.setVisible(true);
    } catch {
      // IPC 失败保留提示条，让用户看到真实原因
    } finally {
      rescuing = false;
    }
  }

  /**
   * HTML 弹窗打开期间压制原生浏览器视图（计数制，支持弹窗叠弹窗）。
   * 计数增减同步执行避免竞态；关闭时按当前布局重新评估可见性。
   */
  function beginOverlay(): void {
    overlayDepth.value += 1;
    if (overlayDepth.value === 1) {
      void window.vela?.browser?.setBounds(null, false);
    }
  }

  function endOverlay(): void {
    overlayDepth.value = Math.max(0, overlayDepth.value - 1);
    if (overlayDepth.value === 0) {
      void pushBoundsNow();
    }
  }

  function goBack() {
    return navigateHistory("goBack");
  }

  function goForward() {
    return navigateHistory("goForward");
  }

  function reloadPage(ignoreCache = false) {
    return navigateHistory("reload", ignoreCache);
  }

  async function navigateHistory(action: "goBack" | "goForward" | "reload", ignoreCache = false) {
    const zen = window.vela?.browser;
    const canRecover = action === "reload" && Boolean(status.value.url) && !showHome.value;
    if (!zen || (!isRunning.value && !canRecover) || opening.value) {
      return;
    }
    const sequence = ++navigationSequence;
    const errorKey = {
      goBack: "app.browser.cannotGoBack",
      goForward: "app.browser.cannotGoForward",
      reload: "app.browser.reloadFailed",
    } as const;
    try {
      const result = await zen[action](ignoreCache);
      if (sequence === navigationSequence) {
        panelNote.value = result.ok ? "" : result.error || i18n.global.t(errorKey[action]);
      }
    } catch (error) {
      if (sequence === navigationSequence) {
        panelNote.value = error instanceof Error ? error.message : i18n.global.t(errorKey[action]);
      }
    }
  }

  async function openInSystemBrowser() {
    const zen = window.vela?.browser;
    const target = navigationFailure.value?.url || pageUrl.value || urlInput.value;
    if (!zen || !target) {
      return;
    }
    const sequence = navigationSequence;
    const result = await zen.openExternal(target);
    if (sequence !== navigationSequence) {
      return;
    }
    panelNote.value = result.ok
      ? i18n.global.t("app.browser.openedInSystemBrowser")
      : result.error || i18n.global.t("app.browser.cannotOpenExternal");
  }

  async function startAnnotate() {
    const zen = window.vela?.browser;
    if (!zen) {
      return;
    }
    await ensureRunning();
    if (showHome.value) {
      panelNote.value = i18n.global.t("app.browser.openPageBeforeAnnotate");
      return;
    }
    const result = await zen.pickStart();
    if (!result.ok) {
      panelNote.value = result.error || i18n.global.t("app.browser.cannotStartAnnotate");
      return;
    }
    annotating.value = true;
    status.value = { ...status.value, picking: true };
    panelNote.value = i18n.global.t("app.browser.annotatingHint");
  }

  async function stopAnnotate() {
    const zen = window.vela?.browser;
    if (!zen) {
      return;
    }
    await zen.pickStop();
    annotating.value = false;
    status.value = { ...status.value, picking: false };
    panelNote.value = "";
  }

  async function takeScreenshot() {
    const zen = window.vela?.browser;
    if (!zen || showHome.value) {
      panelNote.value = i18n.global.t("app.browser.openPageBeforeScreenshot");
      return;
    }
    busy.value = true;
    try {
      const result = await zen.screenshot();
      if (!result.ok || !result.path) {
        panelNote.value = result.error || i18n.global.t("app.browser.screenshotFailed");
        return;
      }
      lastScreenshotPath.value = result.path;
      const chat = useChatStore();
      chat.registerAttachmentRef({
        name: result.path.split(/[\\/]/).pop() || "screenshot.png",
        path: result.path,
        isImage: true,
      });
      panelNote.value = i18n.global.t("app.browser.screenshotSaved", { path: result.path });
    } finally {
      busy.value = false;
    }
  }

  async function captureConsole() {
    const zen = window.vela?.browser;
    if (!zen) {
      return;
    }
    const result = await zen.console(80);
    consoleEntries.value = result.entries;
  }

  async function captureSnapshot() {
    const zen = window.vela?.browser;
    if (!zen) {
      return;
    }
    busy.value = true;
    try {
      lastSnapshot.value = await zen.snapshot();
    } finally {
      busy.value = false;
    }
  }

  async function captureExtract() {
    const zen = window.vela?.browser;
    if (!zen) {
      return;
    }
    busy.value = true;
    try {
      lastExtract.value = await zen.extract();
    } finally {
      busy.value = false;
    }
  }

  async function pushPageContextToComposer() {
    await captureExtract();
    const extract = lastExtract.value;
    if (!extract) {
      return;
    }
    const chat = useChatStore();
    chat.insertAtComposerCaret(buildPageContextText(extract));
    panelNote.value = i18n.global.t("app.browser.structureInserted");
  }

  function openHistoryItem(item: BrowserHistoryItem) {
    urlInput.value = item.url;
    void openUrl(item.url);
  }

  // ---------- 书签 / 系统浏览器导入 / 密码库 ----------

  /** 书签落盘到当前工作区 key（buckets.activeKey 为空时不写） */
  function persistBookmarks() {
    const key = buckets.activeKey;
    if (key) {
      saveBookmarks(key, bookmarks.value);
    }
  }

  /** 导入书签：同 URL 去重（已有条目保持原位），返回新增条数 */
  function addBookmarks(items: Array<{ title: string; url: string }>): number {
    const seen = new Set(bookmarks.value.map((item) => item.url));
    const createdAt = Date.now();
    const added: BrowserBookmarkItem[] = [];
    for (const item of items) {
      if (!item.url || seen.has(item.url)) {
        continue;
      }
      seen.add(item.url);
      added.push({ title: item.title || item.url, url: item.url, createdAt });
    }
    if (added.length) {
      bookmarks.value = [...added, ...bookmarks.value].slice(0, BOOKMARKS_LIMIT);
      persistBookmarks();
    }
    return added.length;
  }

  function removeBookmark(url: string) {
    bookmarks.value = bookmarks.value.filter((item) => item.url !== url);
    persistBookmarks();
  }

  function clearBookmarks() {
    bookmarks.value = [];
    persistBookmarks();
  }

  /** 导入历史：按 URL 去重（已有条目只更新更晚的访问时间），返回新增条数 */
  function mergeImportedHistory(entries: BrowserHistoryItem[]): number {
    const byUrl = new Map(history.value.map((item) => [item.url, { ...item }]));
    let added = 0;
    for (const entry of entries) {
      if (!entry.url) {
        continue;
      }
      const prev = byUrl.get(entry.url);
      if (prev) {
        prev.visitedAt = Math.max(prev.visitedAt, entry.visitedAt);
        continue;
      }
      byUrl.set(entry.url, { ...entry });
      added += 1;
    }
    const next = [...byUrl.values()].sort((a, b) => b.visitedAt - a.visitedAt);
    history.value = next;
    const key = buckets.activeKey;
    if (key) {
      saveHistory(historyStorageKey(key), next);
    }
    return added;
  }

  /** 从系统浏览器导入：按需导入书签 / 历史，返回各项新增条数 */
  async function importFromSource(
    sourceId: BrowserImportSourceId,
    kinds: { bookmarks?: boolean; history?: boolean },
  ): Promise<{ ok: boolean; bookmarks?: number; history?: number; error?: string }> {
    const zen = window.vela?.browser;
    if (!zen) {
      return { ok: false, error: i18n.global.t("app.browser.ipcNotReady") };
    }
    let bookmarkCount: number | undefined;
    let historyCount: number | undefined;
    if (kinds.bookmarks) {
      const result = await zen.importBookmarks(sourceId);
      if (!result.ok) {
        return { ok: false, error: result.error };
      }
      bookmarkCount = addBookmarks(result.bookmarks);
    }
    if (kinds.history) {
      const result = await zen.importHistory(sourceId);
      if (!result.ok) {
        return { ok: false, error: result.error };
      }
      historyCount = mergeImportedHistory(result.entries);
    }
    return { ok: true, bookmarks: bookmarkCount, history: historyCount };
  }

  /** 密码库（全局，不按工作区分桶）：列表不含明文 */
  const passwords = ref<StoredPasswordEntry[]>([]);

  async function loadPasswords() {
    const zen = window.vela?.browser;
    if (!zen?.listPasswords) {
      return;
    }
    passwords.value = await zen.listPasswords();
  }

  /** 导入密码 CSV（主进程弹文件框）；成功后刷新列表 */
  async function importPasswordsCsv(): Promise<{ ok: boolean; imported?: number; skipped?: number; canceled?: boolean; error?: string }> {
    const zen = window.vela?.browser;
    if (!zen?.importPasswordsCsv) {
      return { ok: false, error: i18n.global.t("app.browser.ipcNotReady") };
    }
    const result = await zen.importPasswordsCsv();
    if (result.ok && !result.canceled) {
      await loadPasswords();
    }
    return result;
  }

  /** 从本机浏览器的可读密码库导入，结果仍由 Zen 加密库保存。 */
  async function importPasswordsFromSource(sourceId: BrowserImportSourceId) {
    const zen = window.vela?.browser;
    if (!zen?.importPasswordsFromSource) {
      return { ok: false, error: i18n.global.t("app.browser.ipcNotReady") };
    }
    const result = await zen.importPasswordsFromSource(sourceId);
    if (result.ok) await loadPasswords();
    return result;
  }

  async function fillPassword(id: string): Promise<BrowserActionResult & { filled?: boolean }> {
    const zen = window.vela?.browser;
    if (!zen?.fillPassword) {
      return { ok: false, error: i18n.global.t("app.browser.ipcNotReady") };
    }
    return zen.fillPassword(id);
  }

  /** 取单条明文密码（复制到剪贴板用） */
  async function revealPassword(id: string): Promise<string | null> {
    const zen = window.vela?.browser;
    if (!zen?.revealPassword) {
      return null;
    }
    return zen.revealPassword(id);
  }

  async function removePassword(id: string) {
    const zen = window.vela?.browser;
    if (!zen?.removePassword) {
      return;
    }
    await zen.removePassword(id);
    await loadPasswords();
  }

  async function clearPasswords() {
    const zen = window.vela?.browser;
    if (!zen?.clearPasswords) {
      return;
    }
    await zen.clearPasswords();
    await loadPasswords();
  }

  function openNewTab() {
    navigationSequence += 1;
    opening.value = "";
    navigationFailure.value = null;
    panelNote.value = "";
    pageUrl.value = "";
    showHome.value = true;
    urlInput.value = "";
    status.value = { ...status.value, error: undefined };
    void syncBoundsHost();
  }

  function openPanel() {
    useRightPanelStore().ensureTab("browser");
  }

  /** 读取浏览器设置（面板设置弹层打开时调用） */
  async function loadBrowserSettingsState() {
    const zen = window.vela?.browser;
    if (!zen?.getSettings) {
      return;
    }
    browserSettings.value = await zen.getSettings();
  }

  /** 保存浏览器设置（UA / 缩放），主进程落盘并即时生效 */
  async function updateBrowserSettings(partial: Partial<BrowserSettings>) {
    const zen = window.vela?.browser;
    if (!zen?.setSettings) {
      return;
    }
    browserSettings.value = await zen.setSettings(partial);
  }

  /** 进入画中画悬浮窗（off/hidden → floating） */
  async function enterPip() {
    const zen = window.vela?.browser;
    if (!zen?.pipEnter) {
      return;
    }
    status.value = await zen.pipEnter();
    panelNote.value = status.value.pip ? i18n.global.t("app.browser.pipEntered") : panelNote.value;
  }

  /** 退出画中画：视图放回浏览器面板（floating/hidden → off，随后面板 bounds 推送接管） */
  async function exitPip() {
    const zen = window.vela?.browser;
    if (!zen?.pipExit) {
      return;
    }
    status.value = await zen.pipExit();
    // 面板重新接管视图
    await pushBoundsNow();
    panelNote.value = status.value.pipHidden ? i18n.global.t("app.browser.pipRunningInBackground") : "";
  }

  /** 关闭画中画悬浮窗（页面转入后台运行，面板暂不接管） */
  async function hidePip() {
    const zen = window.vela?.browser;
    if (!zen?.pipHide) {
      return;
    }
    status.value = await zen.pipHide();
    panelNote.value = i18n.global.t("app.browser.pipClosed");
  }

  watch(showHome, () => {
    void syncBoundsHost();
  });

  /**
   * 画中画结束（悬浮窗「返回面板」、或悬浮窗关闭后再回面板）不一定经过本 store 的 action：
   * 主进程只改状态并广播。状态一旦回到「面板内」，就要让面板重新推一次 bounds，
   * 否则 wantVisible 一直是 false，视图停在隐藏态、面板再也拿不回来。
   */
  watch(
    () => [status.value.pip, status.value.pipHidden] as const,
    ([pip, pipHidden], prev) => {
      if (!pip && !pipHidden && (prev?.[0] || prev?.[1])) {
        void syncBoundsHost();
      }
    },
  );

  return {
    status,
    urlInput,
    consoleEntries,
    lastSnapshot,
    lastExtract,
    lastPicked,
    panelNote,
    busy: computed(() => busy.value || Boolean(opening.value)),
    opening,
    navigationFailure,
    retryNavigation,
    history,
    suggestions,
    showHome,
    annotating,
    lastScreenshotPath,
    viewRect,
    /** 弹层压制深度（>0 时原生视图隐藏）：全局自动守卫与组件级守卫共用的计数 */
    overlayDepth,
    isRunning,
    isPip,
    isPipHidden,
    pageAlive,
    attached,
    hiddenReason,
    activeScope,
    visibility,
    showView,
    browserSettings,
    kernelLabel,
    bindEvents,
    bindWorkspaceScope,
    reconcileView,
    syncStatus,
    ensureRunning,
    syncBounds,
    openUrl,
    loadBrowserSettingsState,
    updateBrowserSettings,
    enterPip,
    exitPip,
    hidePip,
    openNewTab,
    openHistoryItem,
    removeHistory,
    clearHistory,
    bookmarks,
    addBookmarks,
    removeBookmark,
    clearBookmarks,
    importFromSource,
    mergeImportedHistory,
    passwords,
    loadPasswords,
    importPasswordsCsv,
    importPasswordsFromSource,
    fillPassword,
    revealPassword,
    removePassword,
    clearPasswords,
    goBack,
    goForward,
    reloadPage,
    openInSystemBrowser,
    startAnnotate,
    stopAnnotate,
    takeScreenshot,
    captureConsole,
    captureSnapshot,
    captureExtract,
    pushPageContextToComposer,
    openPanel,
    setBoundsPusher,
    focusHostInput,
    beginFileDialog,
    rescueVisibility,
    beginOverlay,
    endOverlay,
    onAgentBrowserTool,
    ensurePanelVisible,
    openInPanel: openUrl,
  };
});
