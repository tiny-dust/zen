import { defineStore } from "pinia";
import { computed, ref, watch } from "vue";

import type {
  BrowserActionResult,
  BrowserConsoleEntry,
  BrowserElementRef,
  BrowserAnnotationFrame,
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
import type { BrowserAnnotation } from "@/lib/browser-element";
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

interface BrowserPageState {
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
}

interface BrowserBucketState {
  annotations: BrowserAnnotation[];
  page: BrowserPageState;
  tabPages: Record<string, BrowserPageState>;
  tabStatus: Pick<BrowserStatus, "tabs" | "activeTabId">;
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
  const tabs = computed(() => status.value.tabs ?? []);
  const activeTabId = computed(() => status.value.activeTabId ?? "");
  let tabPages: Record<string, BrowserPageState> = {};
  let tabRequest = 0;
  let pageGeneration = 0;
  const urlInput = ref("");
  const consoleEntries = ref<BrowserConsoleEntry[]>([]);
  const lastSnapshot = ref<BrowserSnapshot | null>(null);
  const lastExtract = ref<BrowserExtractResult | null>(null);
  let annotationId = 0;
  const annotations = ref<BrowserAnnotation[]>([]);
  const lastPicked = ref<BrowserElementRef | null>(null);
  const panelNote = ref("");
  const busy = ref(false);
  const opening = ref("");
  const navigationFailure = ref<NavigationFailure | null>(null);
  // null: 尚未恢复原生页面；空串: 当前工作区没有已提交的页面。
  const pageUrl = ref<string | null>(null);
  let navigationSequence = 0;
  const pendingOpens = new Map<string, number>();
  /** 浏览历史按工作区存储，未绑定时不读取其他工作区的数据。 */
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
  /** 压制期间垫在弹窗下方的页面冻结帧，避免面板出现空洞/黑屏 */
  const frozenFrame = ref<string | null>(null);
  /** 工作区切换同步中：暂停推 bounds，避免旧快照把视图隐藏再显示造成黑屏卡顿 */
  const scopeSwitching = ref(false);
  let overlaySeq = 0;
  let lastFrame: { at: number; data: string } | null = null;
  /**
   * 原生视图最近一次推送的窗口内矩形（CSS px，与 Electron DIP 一致，无需 DPR 换算），
   * 供弹层几何判定（useOverlayGeometry）：面板收起/历史页/画中画时为 null。
   * 弹层压制（overlayDepth>0）期间保留——视图只是暂时隐藏，几何未变。
   */
  const viewRect = ref<BrowserViewBounds | null>(null);
  const annotationFrame = ref<BrowserAnnotationFrame | null>(null);
  const annotating = computed(() => Boolean(annotationFrame.value) || status.value.picking);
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

  function blankPage(): BrowserPageState {
    return {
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
    };
  }

  function capturePage(): BrowserPageState {
    return {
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
    };
  }

  function restorePage(state: BrowserPageState) {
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
  }

  // 工作区共享访问历史、书签，每个原生标签独立保留地址草稿、页面诊断与截图。
  const buckets = createSessionBuckets<BrowserBucketState>({
    initial: (key) => ({
      annotations: [],
      page: blankPage(),
      tabPages: {},
      tabStatus: {},
      history: loadSessionHistory(key),
      bookmarks: loadBookmarks(key),
    }),
    capture: () => ({
      annotations: annotations.value,
      page: capturePage(),
      tabPages,
      tabStatus: { activeTabId: activeTabId.value, tabs: tabs.value },
      history: history.value,
      bookmarks: bookmarks.value,
    }),
    restore: (state) => {
      annotations.value = state.annotations;
      restorePage(state.page);
      tabPages = state.tabPages;
      status.value = { ...emptyStatus(), ...state.tabStatus };
      history.value = state.history;
      bookmarks.value = state.bookmarks;
    },
  });

  function invalidatePage() {
    pageGeneration++;
    navigationSequence++;
    pendingOpens.clear();
    opening.value = "";
    annotationFrame.value = null;
    busy.value = false;
    viewRect.value = null;
  }

  /** 主进程决定活动标签。只还原 UI，不重复导航或丢掉网页内表单、滚动位置。 */
  function acceptStatus(next: BrowserStatus, restoring = false) {
    const id = next.activeTabId;
    const previous = activeTabId.value;
    const changed = Boolean(previous && id && previous !== id);
    if (id && changed) {
      tabPages[previous] = capturePage();
      invalidatePage();
      restorePage(tabPages[id] ?? blankPage());
      delete tabPages[id];
    }
    if (next.tabs) {
      for (const key of Object.keys(tabPages)) {
        if (!next.tabs.some((tab) => tab.id === key)) delete tabPages[key];
      }
    }
    status.value = next;
    useRightPanelStore().syncBrowserTabs(next);
    if (annotating.value && !next.picking && panelNote.value === i18n.global.t("app.browser.annotatingHint")) {
      panelNote.value = "";
    }
    const frame = annotationFrame.value;
    if (frame && (next.url !== frame.url || next.pip || next.pipHidden || next.error)) annotationFrame.value = null;
    if (id && (changed || restoring) && !opening.value) {
      if (next.url && next.url !== "about:blank" && !next.error) {
        if (!urlInput.value || urlInput.value === pageUrl.value) urlInput.value = next.url;
        if (pageUrl.value !== next.url) navigationFailure.value = null;
        pageUrl.value = next.url;
        showHome.value = false;
      }
      if (changed) void syncBoundsHost();
    }
    return changed;
  }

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
    } else if (!current.activeTabId && !showHome.value && pageUrl.value && current.url !== pageUrl.value && !navigationFailure.value) {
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
    invalidatePage();
    tabRequest++;
    passwordRequest++;
    settingsRequest++;
    passwords.value = [];
    browserSettings.value = { ...browserSettings.value, autoFillPasswords: false };
    scopeStatus = undefined;
    scopeSwitching.value = true;
    window.vela?.browser?.setScope?.(workspaceId);
    const visible = useRightPanelStore().hasKind("browser");
    if (visible || window.vela?.browser?.newTab) {
      // 切换 IPC 生效前，队列里还可能有旧工作区广播。
      const snapshot = syncStatus();
      scopeStatus = snapshot;
      void snapshot.then(() => {
        if (scopeStatus === snapshot) {
          scopeStatus = undefined;
        }
        scopeSwitching.value = false;
      });
      if (visible) void reconcileView();
    } else {
      scopeSwitching.value = false;
    }
  }

  function bindEvents() {
    const zen = window.vela;
    if (!zen?.browser) {
      panelNote.value = i18n.global.t("app.browser.ipcNotReadyFull");
      return () => undefined;
    }
    const offStatus = zen.browser.onStatus((next) => {
      if (scopeStatus || (next.activeScope && buckets.activeKey && next.activeScope !== buckets.activeKey)) return;
      const prevUrl = status.value.url;
      if (acceptStatus(next)) return;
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
      if (scopeStatus) return;
      if (ref.pickId && ref.sourceFiles?.length) {
        // 用户可能已删除或发送，迟到的源码只补充仍在编辑中的同一条标注。
        const item = annotations.value.find(entry => entry.ref.pickId === ref.pickId);
        if (item) item.ref.sourceFiles = ref.sourceFiles;
        return;
      }
      lastPicked.value = ref;
      annotationFrame.value = null;
      status.value = { ...status.value, picking: false };
      panelNote.value = "";
      addAnnotation(ref);
    });
    return () => {
      offStatus();
      offPick();
    };
  }

  function addAnnotation(ref: BrowserElementRef, anchor?: BrowserAnnotation["anchor"]) {
    const id = ++annotationId;
    annotations.value.push({ id, ref, note: "", anchor });
    return id;
  }

  function submitAnnotations() {
    if (!annotations.value.length || annotations.value.some(item => !item.note.trim())) return;
    const chat = useChatStore();
    // 锚点持有仅用于原页匹配的完整 URL，发送边界只传脱敏后的元素与备注。
    const batch = annotations.value.map(({ id, ref, note }) => ({ id, ref, note }));
    if (!chat.sendBrowserAnnotations(batch, buckets.activeKey || "common")) {
      panelNote.value = i18n.global.t("app.browser.notesUnavailable");
      return;
    }
    annotations.value = [];
    annotationFrame.value = null;
    panelNote.value = i18n.global.t("app.browser.notesSubmitted");
  }

  /** Agent 使用 browser* 工具时：自动展示右栏浏览器并同步导航 */
  function ensurePanelVisible() {
    const layout = useLayoutStore();
    const right = useRightPanelStore();
    layout.ensureRightOpen();
    right.ensureTab("browser");
    right.syncBrowserTabs(status.value);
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
      acceptStatus(next, true);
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
          acceptStatus(next);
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
    // 弹窗压制由 setOverlaySuppressed 接管，期间不改主进程几何
    if (overlayDepth.value > 0) {
      return;
    }
    // 工作区切换同步中：等主进程确认新 scope 状态后再推，避免旧快照闪隐
    if (scopeSwitching.value) {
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

  /** 起始页只在用户选择网页时才分配原生标签。即使网址相同，也不覆盖已有页面。 */
  async function openFromHome(url = "") {
    const right = useRightPanelStore();
    const scope = buckets.activeKey;
    const request = tabRequest;
    const current = () => scope === buckets.activeKey && right.activeTab?.kind === "home";
    if (!current()) return false;
    if (window.vela?.browser?.newTab) {
      if (!await (scopeStatus ?? syncStatus()) || !current() || request !== tabRequest) return false;
      if (right.hasKind("browser") || opening.value || urlInput.value || !showHome.value) {
        if (!await openNewTab() || !current()) return false;
      }
    }
    ensurePanelVisible();
    right.closeTab("home");
    if (url) void openUrl(url);
    return true;
  }

  /** 产品内的链接优先定位原标签。只有当前页确实空白时，才直接复用它。 */
  async function openLink(url: string) {
    if (!window.vela?.browser?.newTab) return openUrl(url);
    const scope = buckets.activeKey;
    const request = tabRequest;
    await (scopeStatus ?? syncStatus());
    if (scope !== buckets.activeKey || request !== tabRequest) return;
    ensurePanelVisible();
    const target = URL.canParse(url) ? new URL(url).href : url;
    const existing = tabs.value.find((tab) => tab.url === target);
    if (existing) {
      await selectTab(existing.id);
      return;
    }
    if (opening.value || urlInput.value || !showHome.value) {
      if (!(await openNewTab()) || buckets.activeKey !== scope) return;
    }
    await openUrl(url);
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
      panelNote.value = i18n.global.t("app.browser.enterAddress");
      return;
    }
    const sequence = ++navigationSequence;
    const scope = buckets.activeKey;
    const wasHome = showHome.value;
    pendingOpens.set(scope, sequence);
    pageUrl.value ??= "";
    opening.value = url;
    navigationFailure.value = null;
    panelNote.value = "";
    if (updateAddress) {
      urlInput.value = url;
    }
    ensurePanelVisible();
    // 用户提交地址后立即进入页面视图，让原生视图随主进程加载直接出画面；
    // 不能再停留在新标签页/历史列表等待 open() 完成。取消/下载/失败时再退回。
    if (wasHome) {
      showHome.value = false;
    }
    const revertHome = () => {
      if (wasHome || !pageUrl.value) showHome.value = true;
    };
    try {
      const result = await zen.open(url);
      if (sequence !== navigationSequence) {
        return;
      }
      if (result.cancelled) {
        revertHome();
        return;
      }
      if (result.download) {
        revertHome();
        panelNote.value = i18n.global.t("app.browser.downloadRequested");
        return;
      }
      if (!result.ok) {
        revertHome();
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
        revertHome();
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
  let pusherScope = "";
  function setBoundsPusher(fn: (() => Promise<void>) | null) {
    pusherScope = buckets.activeKey;
    boundsPusher = fn;
  }

  function releaseBoundsPusher(fn: () => Promise<void>) {
    if (boundsPusher !== fn) return;
    boundsPusher = null;
    if (pusherScope === buckets.activeKey) void syncBounds(null, false);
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
    const page = pageGeneration;
    await zen.setVisible(false);
    return async () => {
      if (page !== pageGeneration) return;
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
  function suppressForOverlay(): void {
    const zen = window.vela?.browser;
    if (!zen) return;
    const run = zen.setOverlaySuppressed
      ? () => zen.setOverlaySuppressed!(true)
      : () => zen.setBounds(null, false);
    void Promise.resolve(run()).catch(() => undefined);
  }

  function beginOverlay(): void {
    overlayDepth.value += 1;
    if (overlayDepth.value !== 1) return;
    const seq = ++overlaySeq;
    const zen = window.vela?.browser;
    const canFreeze =
      Boolean(zen?.captureFrame) && isRunning.value && !showHome.value && !isPip.value && !isPipHidden.value;
    // 极短间隔连续弹层（tooltip/hover）复用上一帧，避免每次 hover 都抓图卡顿
    if (canFreeze && lastFrame && Date.now() - lastFrame.at < 1000) {
      frozenFrame.value = lastFrame.data;
    }
    // 先抓帧再压制：视图隐藏后 Chromium 不再出帧。抓图失败/超时也要压制，绝不能让原生视图盖住弹窗
    let settled = false;
    const settle = (frame: string | null) => {
      if (settled || seq !== overlaySeq || overlayDepth.value === 0) return;
      settled = true;
      if (frame) {
        frozenFrame.value = frame;
        lastFrame = { at: Date.now(), data: frame };
      }
      suppressForOverlay();
    };
    if (canFreeze && frozenFrame.value === null) {
      void zen!.captureFrame!().catch(() => null).then((frame) => settle(frame));
      setTimeout(() => settle(null), 220);
    } else {
      settle(null);
    }
  }

  function endOverlay(): void {
    overlayDepth.value = Math.max(0, overlayDepth.value - 1);
    if (overlayDepth.value === 0) {
      overlaySeq += 1;
      frozenFrame.value = null;
      const zen = window.vela?.browser;
      if (zen?.setOverlaySuppressed) {
        void Promise.resolve(zen.setOverlaySuppressed(false)).catch(() => undefined);
      }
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
    const page = pageGeneration;
    await ensureRunning();
    if (page !== pageGeneration) return;
    if (showHome.value) {
      panelNote.value = i18n.global.t("app.browser.openPageBeforeAnnotate");
      return;
    }
    busy.value = true;
    try {
      if (zen.annotationFrame) {
        const frame = await zen.annotationFrame();
        if (page !== pageGeneration || frame.url !== status.value.url) return;
        annotationFrame.value = frame;
        panelNote.value = "";
        return;
      }
      // 旧桌面桥继续使用原生单次拾取。
      const result = await zen.pickStart();
      if (page !== pageGeneration) return;
      if (!result.ok) throw new Error(result.error);
      status.value = { ...status.value, picking: true };
      panelNote.value = i18n.global.t("app.browser.annotatingHint");
    } catch {
      if (page === pageGeneration) panelNote.value = i18n.global.t("app.browser.cannotStartAnnotate");
    } finally {
      if (page === pageGeneration) busy.value = false;
    }
  }

  async function stopAnnotate() {
    annotationFrame.value = null;
    const page = pageGeneration;
    if (status.value.picking) await window.vela?.browser?.pickStop();
    if (page !== pageGeneration) return;
    status.value = { ...status.value, picking: false };
    panelNote.value = "";
  }

  async function takeScreenshot() {
    const zen = window.vela?.browser;
    if (!zen || showHome.value) {
      panelNote.value = i18n.global.t("app.browser.openPageBeforeScreenshot");
      return;
    }
    const page = pageGeneration;
    busy.value = true;
    try {
      const result = await zen.screenshot();
      if (page !== pageGeneration) return;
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
      if (page === pageGeneration) busy.value = false;
    }
  }

  async function captureConsole() {
    const zen = window.vela?.browser;
    if (!zen) {
      return;
    }
    const page = pageGeneration;
    const result = await zen.console(80);
    if (page !== pageGeneration) return;
    consoleEntries.value = result.entries;
  }

  async function captureSnapshot() {
    const zen = window.vela?.browser;
    if (!zen) {
      return;
    }
    const page = pageGeneration;
    busy.value = true;
    try {
      const result = await zen.snapshot();
      if (page === pageGeneration) lastSnapshot.value = result;
    } finally {
      if (page === pageGeneration) busy.value = false;
    }
  }

  async function captureExtract() {
    const zen = window.vela?.browser;
    if (!zen) {
      return;
    }
    const page = pageGeneration;
    busy.value = true;
    try {
      const result = await zen.extract();
      if (page === pageGeneration) lastExtract.value = result;
    } finally {
      if (page === pageGeneration) busy.value = false;
    }
  }

  async function pushPageContextToComposer() {
    const page = pageGeneration;
    await captureExtract();
    if (page !== pageGeneration) return;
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
    const scope = buckets.activeKey;
    let bookmarkCount: number | undefined;
    let historyCount: number | undefined;
    if (kinds.bookmarks) {
      const result = await zen.importBookmarks(sourceId);
      if (scope !== buckets.activeKey) return { ok: false };
      if (!result.ok) {
        return { ok: false, error: result.error };
      }
      bookmarkCount = addBookmarks(result.bookmarks);
    }
    if (kinds.history) {
      const result = await zen.importHistory(sourceId);
      if (scope !== buckets.activeKey) return { ok: false };
      if (!result.ok) {
        return { ok: false, error: result.error };
      }
      historyCount = mergeImportedHistory(result.entries);
    }
    return { ok: true, bookmarks: bookmarkCount, history: historyCount };
  }

  /** 密码面板按工作区重读，独立于页面快照，列表与明文都不进入持久化桶。 */
  let passwordRequest = 0;
  let settingsRequest = 0;
  const passwords = ref<StoredPasswordEntry[]>([]);

  async function loadPasswords() {
    const zen = window.vela?.browser;
    if (!zen?.listPasswords) {
      return;
    }
    const request = ++passwordRequest;
    const entries = await zen.listPasswords();
    if (request === passwordRequest) passwords.value = entries;
  }

  /** 导入密码 CSV（主进程弹文件框）；成功后刷新列表 */
  async function importPasswordsCsv(): Promise<{ ok: boolean; imported?: number; skipped?: number; canceled?: boolean; error?: string }> {
    const zen = window.vela?.browser;
    if (!zen?.importPasswordsCsv) {
      return { ok: false, error: i18n.global.t("app.browser.ipcNotReady") };
    }
    const page = pageGeneration;
    const result = await zen.importPasswordsCsv();
    if (page !== pageGeneration) return { ok: true, canceled: true };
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
    const page = pageGeneration;
    const result = await zen.importPasswordsFromSource(sourceId);
    if (page !== pageGeneration) return { ok: true, canceled: true };
    if (result.ok) await loadPasswords();
    return result;
  }

  async function fillPassword(id: string): Promise<BrowserActionResult & { filled?: boolean }> {
    const zen = window.vela?.browser;
    if (!zen?.fillPassword) {
      return { ok: false, error: i18n.global.t("app.browser.ipcNotReady") };
    }
    const page = pageGeneration;
    const result = await zen.fillPassword(id);
    return page === pageGeneration ? result : { ok: false };
  }

  /** 取单条明文密码（复制到剪贴板用） */
  async function revealPassword(id: string): Promise<string | null> {
    const zen = window.vela?.browser;
    if (!zen?.revealPassword) {
      return null;
    }
    const page = pageGeneration;
    const result = await zen.revealPassword(id);
    return page === pageGeneration ? result : null;
  }

  async function removePassword(id: string) {
    const zen = window.vela?.browser;
    if (!zen?.removePassword) {
      return;
    }
    const scope = buckets.activeKey;
    await zen.removePassword(id);
    if (scope === buckets.activeKey) await loadPasswords();
  }

  async function clearPasswords() {
    const zen = window.vela?.browser;
    if (!zen?.clearPasswords) {
      return;
    }
    const scope = buckets.activeKey;
    await zen.clearPasswords();
    if (scope === buckets.activeKey) await loadPasswords();
  }

  async function changeTab(action: () => Promise<BrowserStatus>) {
    const request = ++tabRequest;
    try {
      const next = await action();
      if (request !== tabRequest || (buckets.activeKey && next.activeScope && buckets.activeKey !== next.activeScope)) {
        return false;
      }
      acceptStatus(next, true);
      return true;
    } catch (error) {
      if (request === tabRequest) panelNote.value = error instanceof Error ? error.message : i18n.global.t("app.browser.openFailed");
      return false;
    }
  }

  async function openNewTab() {
    const create = window.vela?.browser?.newTab;
    if (create) return changeTab(create);
    // 旧 preload 仍可打开历史页。
    invalidatePage();
    restorePage(blankPage());
    pageUrl.value = "";
    status.value = { ...status.value, error: undefined };
    void syncBoundsHost();
    return true;
  }

  async function selectTab(id: string) {
    const select = window.vela?.browser?.selectTab;
    if (!select || !id) return false;
    return (await changeTab(() => select(id))) && activeTabId.value === id;
  }

  async function closeTab(id: string) {
    const close = window.vela?.browser?.closeTab;
    if (!close || !id) return false;
    return changeTab(() => close(id));
  }

  function openPanel() {
    ensurePanelVisible();
  }

  /** 读取浏览器设置（面板设置弹层打开时调用） */
  async function loadBrowserSettingsState() {
    const zen = window.vela?.browser;
    if (!zen?.getSettings) {
      return;
    }
    const request = ++settingsRequest;
    const next = await zen.getSettings();
    if (request === settingsRequest) browserSettings.value = next;
  }

  /** 保存浏览器设置（UA / 缩放），主进程落盘并即时生效 */
  async function updateBrowserSettings(partial: Partial<BrowserSettings>) {
    const zen = window.vela?.browser;
    if (!zen?.setSettings) {
      return;
    }
    const request = ++settingsRequest;
    const next = await zen.setSettings(partial);
    if (request === settingsRequest) browserSettings.value = next;
  }

  /** 进入画中画悬浮窗（off/hidden → floating） */
  async function enterPip() {
    const zen = window.vela?.browser;
    if (!zen?.pipEnter) {
      return;
    }
    const page = pageGeneration;
    const next = await zen.pipEnter();
    if (page !== pageGeneration) return;
    acceptStatus(next);
    panelNote.value = status.value.pip ? i18n.global.t("app.browser.pipEntered") : panelNote.value;
  }

  /** 退出画中画：视图放回浏览器面板（floating/hidden → off，随后面板 bounds 推送接管） */
  async function exitPip() {
    const zen = window.vela?.browser;
    if (!zen?.pipExit) {
      return;
    }
    const page = pageGeneration;
    const next = await zen.pipExit();
    if (page !== pageGeneration) return;
    acceptStatus(next);
    // 面板重新接管视图
    await pushBoundsNow();
    if (page !== pageGeneration) return;
    panelNote.value = status.value.pipHidden ? i18n.global.t("app.browser.pipRunningInBackground") : "";
  }

  /** 关闭画中画悬浮窗（页面转入后台运行，面板暂不接管） */
  async function hidePip() {
    const zen = window.vela?.browser;
    if (!zen?.pipHide) {
      return;
    }
    const page = pageGeneration;
    const next = await zen.pipHide();
    if (page !== pageGeneration) return;
    acceptStatus(next);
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
    annotations,
    submitAnnotations,
    annotationFrame,
    addAnnotation,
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
    frozenFrame,
    scopeSwitching,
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
    openLink,
    loadBrowserSettingsState,
    updateBrowserSettings,
    enterPip,
    exitPip,
    hidePip,
    tabs,
    activeTabId,
    openNewTab,
    openFromHome,
    selectTab,
    closeTab,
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
    releaseBoundsPusher,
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
