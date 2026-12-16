import { createHash, randomUUID } from "node:crypto";
import { BrowserWindow, shell } from "electron";

import type {
  BrowserActionResult,
  BrowserAgentBridge,
  BrowserElementRef,
  BrowserOpenResult,
  BrowserSettings,
  BrowserStatus,
  BrowserViewBounds,
} from "@vela/shared";

import { BrowserAutofillApi } from "./browser-autofill";
import { kernelLabels, withTimeout } from "./browser-utils";
import { reportBrowserError } from "./error-report";
import { resolveHostWindow } from "./host-window";
import { watchNavigationDownload } from "./navigation-download";
import { httpUrl, isLoopbackConnectionFailure, localhostCandidates, navigationErrorCode } from "./navigation";

const NAVIGATION_BUDGET_MS = 15_000;
const NAVIGATION_CANCELLED = Symbol("navigation cancelled");
const NAVIGATION_TIMEOUT = new Error(`页面加载超时（${NAVIGATION_BUDGET_MS}ms）`);

export interface BrowserDebugInfo {
  hasView: boolean;
  hasWindow: boolean;
  contentView: boolean;
  bounds: BrowserViewBounds | null;
  /** 是否存在生效的可见意图（不含 dialog 压制） */
  wantVisible: boolean;
  /** 当前可见来源集合（排查「谁在要求可见 / 谁在压制」） */
  visibleSources: string[];
  viewBounds: Electron.Rectangle | null;
  viewVisible: boolean | null;
  /**
   * 视图是否真的挂在宿主窗口 contentView 的 children 里。
   * false 且 hasView=true → 「没挂上」；true 但仍看不到 → 「挂了但没显示」；
   * null → 拿不到 children，无法判断（不再默认报「已挂载」）。
   */
  parented: boolean | null;
  state: string;
  url: string;
  pageId: number | null;
  debuggerAttached: boolean;
  electron: string;
  chrome: string;
  /** 本服务归属的工作区（workspaceId；公共区为 "common"） */
  scope: string;
}

/**
 * 产品内浏览器对外门面：页面导航与生命周期编排。
 * 实现按子域分层继承：browser-view（WebContentsView/状态）→ browser-cdp（CDP）→ browser-content（内容与动作）
 * → browser-pip（画中画悬浮窗）→ browser-autofill（密码填充）。
 * 每个标签一个实例，由 BrowserServiceRegistry 多路复用（见文件底部）。
 */
export class BrowserService extends BrowserAutofillApi implements BrowserAgentBridge {
  /** 注册表当前活动工作区（诊断 activeScope 用）；单实例自用时回落自身 scope */
  private activeScopeProvider: (() => string) | null = null;

  readonly tabId = randomUUID();

  constructor(
    scope: string,
    private readonly openInNewTab?: (url: string) => void,
    private readonly isCurrentTab?: () => boolean,
  ) {
    super(scope);
    // 工作区内共享登录态，工作区间隔离站点数据。分区名不包含原始目录或路径分隔符。
    this.sessionPartition = `persist:vela-browser-${createHash("sha256").update(scope).digest("hex")}`;
  }

  protected override canUsePasswords(): boolean {
    return this.isCurrentTab?.() ?? true;
  }

  tabSummary() {
    return { id: this.tabId, title: this.state.title, url: this.state.url };
  }

  /** 由注册表注入：状态里的 activeScope 要报「注册表真正在用的工作区」，不是本服务自己的 */
  setActiveScopeProvider(fn: () => string): void {
    this.activeScopeProvider = fn;
  }

  override getStatus(): BrowserStatus {
    return { ...super.getStatus(), activeScope: this.activeScopeProvider?.() ?? this.scope };
  }

  private activeNavigation: { controller: AbortController; contents: Electron.WebContents | null } | null = null;

  private async runNavigation<T>(
    run: (wc: Electron.WebContents, signal: AbortSignal, checkBudget: () => void, remainingMs: () => number) => T | Promise<T>,
    onFailure: (error: unknown) => T,
  ): Promise<T> {
    const deadline = performance.now() + NAVIGATION_BUDGET_MS;
    this.activeNavigation?.controller.abort(NAVIGATION_CANCELLED);
    const controller = new AbortController();
    const { signal } = controller;
    const navigation: NonNullable<BrowserService["activeNavigation"]> = { controller, contents: null };
    this.activeNavigation = navigation;

    const interrupt = () => controller.abort(NAVIGATION_TIMEOUT);
    const timer = setTimeout(interrupt, NAVIGATION_BUDGET_MS);
    const checkBudget = () => {
      if (performance.now() >= deadline) interrupt();
      signal.throwIfAborted();
    };
    let rejectOnAbort: (reason: unknown) => void = () => {};
    const aborted = new Promise<never>((_resolve, reject) => { rejectOnAbort = reject; });
    const onAbort = () => {
      rejectOnAbort(signal.reason);
      if (navigation.contents) this.stopMainFrameLoad(navigation.contents);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const perform = async () => {
      const status = await this.ensureRunning();
      checkBudget();
      if (status.state !== "running") throw new Error(status.error || "内嵌浏览器未就绪");
      navigation.contents = this.requireWebContents();
      return run(navigation.contents, signal, checkBudget, () => deadline - performance.now());
    };
    try {
      const result = await Promise.race([aborted, perform()]);
      checkBudget();
      return result;
    } catch (error) {
      return onFailure(this.activeNavigation === navigation ? error : NAVIGATION_CANCELLED);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (this.activeNavigation === navigation) this.activeNavigation = null;
    }
  }

  open(url: string): Promise<BrowserOpenResult> {
    const target = url.trim();
    const candidates = localhostCandidates(target);
    const attempted: string[] = [];
    return this.runNavigation<BrowserOpenResult>(async (wc, signal, checkBudget, remainingMs) => {
      if (!target) throw new Error("地址为空");
      for (const candidate of candidates) {
        checkBudget();
        attempted.push(candidate);
        const download = httpUrl(candidate) ? watchNavigationDownload(wc, candidate) : undefined;
        const disposeDownload = () => download?.dispose();
        signal.addEventListener("abort", disposeDownload, { once: true });
        try {
          await this.loadPage(wc, candidate, signal);
          checkBudget();
          return { ok: true, url: this.state.url || candidate, title: this.state.title };
        } catch (error) {
          checkBudget();
          const code = navigationErrorCode(error);
          if (download && (code === "ERR_FAILED" || code === "ERR_ABORTED") &&
            await download.wait(Math.min(500, Math.max(0, remainingMs())))) {
            checkBudget();
            this.failedNavigationUrl = null;
            this.setStatus({ error: undefined });
            return { ok: true, download: true, url: candidate, title: "" };
          }
          checkBudget();
          if (attempted.length === candidates.length || !isLoopbackConnectionFailure(error, candidate)) throw error;
        } finally {
          signal.removeEventListener("abort", disposeDownload);
          disposeDownload();
        }
      }
      throw new Error("打开页面失败");
    }, (error) => {
      if (error === NAVIGATION_CANCELLED || navigationErrorCode(error) === "ERR_ABORTED") {
        return { ok: false, cancelled: true, url, title: "" };
      }
      const message = error instanceof Error ? error.message : "打开页面失败";
      const hint = attempted.length > 1 ? `${message}（已尝试：${attempted.join(" / ")}）` : message;
      if (target) this.failedNavigationUrl = target;
      this.setStatus({ error: hint });
      return { ok: false, url, title: "", error: hint };
    });
  }

  protected override openLinkInView(url: string): void {
    if (this.openInNewTab) this.openInNewTab(url);
    else void this.open(url);
  }

  protected override onViewUnavailable(wc: Electron.WebContents, error: Error): void {
    if (this.activeNavigation?.contents === wc) this.activeNavigation.controller.abort(error);
  }

  private dispatchNavigation(action: (wc: Electron.WebContents) => void): Promise<BrowserActionResult> {
    return this.runNavigation<BrowserActionResult>((wc) => {
      action(wc);
      return { ok: true };
    }, (error) => ({ ok: false, error: error instanceof Error ? error.message : undefined }));
  }

  goBack(): Promise<BrowserActionResult> {
    return this.dispatchNavigation(({ navigationHistory }) => {
      if (!navigationHistory.canGoBack()) throw new Error("没有可后退的历史");
      navigationHistory.goBack();
    });
  }

  goForward(): Promise<BrowserActionResult> {
    return this.dispatchNavigation(({ navigationHistory }) => {
      if (!navigationHistory.canGoForward()) throw new Error("没有可前进的历史");
      navigationHistory.goForward();
    });
  }

  reload(ignoreCache = false): Promise<BrowserActionResult> {
    const failedUrl = this.failedNavigationUrl;
    const wc = this.view?.webContents;
    if (failedUrl && (!wc || wc.isDestroyed() || wc.getURL() !== failedUrl)) {
      return this.open(failedUrl);
    }
    return this.dispatchNavigation((contents) => {
      if (ignoreCache) contents.reloadIgnoringCache();
      else contents.reload();
    });
  }

  async openInSystemBrowser(url?: string): Promise<{ ok: boolean; error?: string }> {
    const target = httpUrl((url || this.state.url).trim());
    if (!target) return { ok: false, error: "仅支持在系统浏览器中打开 HTTP(S) 地址" };
    try {
      await shell.openExternal(target.href);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "无法打开系统浏览器" };
    }
  }

  focusHost(): { ok: boolean } {
    try {
      const viewWc =
        this.view && !this.view.webContents.isDestroyed() ? this.view.webContents : null;
      // 只聚焦解析出的主窗口：没有主窗口就如实返回失败，不再拿 getAllWindows()[0]
      const win = resolveHostWindow(this.viewState.hostWindow);
      if (!win) {
        return { ok: false };
      }
      // 窗口在系统层面没拿到焦点时，webContents.focus() 抢不回来
      if (!win.isFocused()) {
        win.focus();
      }
      win.webContents.focus();
      if (viewWc) {
        void viewWc
          .executeJavaScript("try { window.blur(); } catch (e) {}", true)
          .catch(() => undefined);
      }
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  debugInfo(): BrowserDebugInfo {
    let viewBounds: Electron.Rectangle | null = null;
    let viewVisible: boolean | null = null;
    let parented: boolean | null = false;
    const host = resolveHostWindow(this.viewState.hostWindow);
    try {
      if (this.view) {
        viewBounds = this.view.getBounds();
        viewVisible = this.view.getVisible();
        // 空白排查关键字段：视图有没有真的挂进宿主窗口（不是「挂了但没显示」）。
        // 拿不到 children（API 差异/异常）报 null（判断不了），不再默认「已挂载」误导排查
        if (host) {
          const children = host.contentView.children as unknown[] | undefined;
          parented = Array.isArray(children) ? children.includes(this.view) : null;
        }
      }
    } catch {
      // ignore
    }
    return {
      hasView: Boolean(this.view && !this.view.webContents.isDestroyed()),
      hasWindow: Boolean(host),
      contentView: Boolean(host) && typeof host?.contentView?.addChildView === "function",
      bounds: this.viewState.bounds,
      wantVisible: this.viewState.wantsVisible(),
      visibleSources: [...this.viewState.visibleSources],
      viewBounds,
      viewVisible,
      parented,
      state: this.state.state,
      url: this.state.url,
      pageId: this.state.pageId,
      debuggerAttached: this.debuggerAttached,
      electron: process.versions.electron || "",
      chrome: process.versions.chrome || "",
      scope: this.scope,
    };
  }

  dispose(): void {
    this.activeNavigation?.controller.abort(NAVIGATION_CANCELLED);
    this.teardownView();
    this.destroyPipWindow();
    this.viewState.reset();
    this.failedNavigationUrl = null;
    this.setStatus({
      state: "stopped",
      error: undefined,
      pageId: null,
      url: "",
      title: "",
      picking: false,
      visible: false,
      pip: false,
      pipHidden: false,
      canGoBack: false,
      canGoForward: false,
      ...kernelLabels(),
    });
  }

  kernelLabel(): string {
    const { chromeVersion, electronVersion } = kernelLabels();
    return `Electron ${electronVersion} / Chromium ${chromeVersion}`;
  }
}

/** agent 操作某个 scope 的桥：每次调用解析「当前」注册表里的服务 */
export function createScopeBrowserBridge(scope: string | undefined): BrowserAgentBridge {
  /** 每次调用都取当前注册表：渲染层崩溃恢复会重建注册表，长期持有旧实例会操作已 dispose 的服务 */
  const service = (): BrowserService => getBrowserRegistry().forScope(scope);
  return {
    status: () => service().status(),
    ensureRunning: () => service().ensureRunning(),
    open: (url) => service().open(url),
    snapshot: () => service().snapshot(),
    extract: () => service().extract(),
    click: (selector) => service().click(selector),
    type: (selector, text, options) => service().type(selector, text, options),
    console: (limit) => service().console(limit),
    performance: () => service().performance(),
    screenshot: () => service().screenshot(),
    evaluate: (expression) => service().evaluate(expression),
  } satisfies BrowserAgentBridge;
}

/** 默认 scope：公共区（与渲染层 chat store 的 sessionWorkspaceId 兜底一致） */
const DEFAULT_BROWSER_SCOPE = "common";

function normalizeScope(key: unknown): string {
  return typeof key === "string" && key.trim() ? key.trim() : DEFAULT_BROWSER_SCOPE;
}

/**
 * 浏览器服务按工作区（workspaceId）多路复用，修复多会话串台：
 * - 每个工作区有独立的标签组，每个标签独立持有 WebContentsView 与页面状态；切走的工作区视图隐藏、页面后台保留，
 *   切回由面板 bounds 推送重新点亮，不再互相覆盖；
 * - 仅当前（active）工作区的服务接收渲染层 bounds 推送；IPC 由 preload 附带 scope 路由；
 * - status / element-picked 事件只转发当前工作区的服务——其它工作区（后台 agent 等）
 *   的导航不会写进当前会话的地址栏/历史，也不会强制展开浏览器面板；
 * - UA / 缩放 / 画中画几何是全局设置（~/.zen/config.json），对所有服务统一应用。
 */
export class BrowserServiceRegistry {
  private workspaces = new Map<string, { active: BrowserService; tabs: BrowserService[] }>();

  private *services() {
    for (const workspace of this.workspaces.values()) yield* workspace.tabs;
  }
  private activeKey = DEFAULT_BROWSER_SCOPE;
  private settings: BrowserSettings | null = null;
  private resolveSettings = (_scope: string, settings: BrowserSettings) => settings;
  private statusSink: ((status: BrowserStatus) => void) | null = null;
  private pickSink: ((ref: BrowserElementRef) => void) | null = null;
  /** 元素源码解析器（ipc.ts 注入）：拾取后按 sourceHints 定位工作区源码文件 */
  private elementSourceResolver:
    | ((scope: string, ref: BrowserElementRef) => Promise<BrowserElementRef | null>)
    | null = null;

  /** 渲染层事件出口（ipc.ts 注入 broadcast 门面） */
  setSinks(
    status: (status: BrowserStatus) => void,
    pick: (ref: BrowserElementRef) => void,
  ): void {
    this.statusSink = status;
    this.pickSink = pick;
  }

  /** 注册元素源码解析器：返回 null 表示未命中（按原 ref 广播） */
  setElementSourceResolver(
    fn: (scope: string, ref: BrowserElementRef) => Promise<BrowserElementRef | null>,
  ): void {
    this.elementSourceResolver = fn;
  }

  /**
   * 切换当前工作区：旧工作区视图立即隐藏（画中画悬浮除外），页面后台保留。
   * 返回目标工作区上次使用的标签，未打开过的工作区从空白页开始。
   */
  bindScope(key: string): BrowserService {
    const next = normalizeScope(key);
    if (next !== this.activeKey) {
      const prev = this.workspaces.get(this.activeKey)?.active;
      prev?.cancelPendingPick();
      if (prev && !prev.isPipFloating()) {
        prev.setVisible(false);
      }
      this.activeKey = next;
    }
    return this.forScope(next);
  }

  /** 取指定工作区的活动标签（无则创建；key 缺省回落公共区） */
  forScope(key?: unknown): BrowserService {
    const scope = normalizeScope(key);
    return this.workspaces.get(scope)?.active ?? this.createTab(scope);
  }

  /** 原生拾取先广播，批注浮层走 IPC 返回。耗时的源码定位在两条路径中均异步回填。 */
  resolvePick(scope: string, ref: BrowserElementRef, broadcast = false): BrowserElementRef {
    const pickId = randomUUID();
    const picked = { ...ref, pickId };
    if (broadcast) this.pickSink?.(picked);
    const resolver = this.elementSourceResolver;
    if (resolver && ref.sourceHints?.length) {
      void withTimeout(resolver(scope, ref), 4000, "元素源码解析")
        .catch(() => null)
        .then((resolved) => {
          if (resolved?.sourceFiles?.length && scope === this.activeKey) {
            this.pickSink?.({ ...resolved, pickId });
          }
        });
    }
    return picked;
  }

  private createTab(scope: string): BrowserService {
    const isActive = (): boolean => scope === this.activeKey && this.workspaces.get(scope)?.active === service;
    const service = new BrowserService(scope, (url) => {
      // 仅浏览器视图已验证的前台 HTTP(S) 链接。后台页面不能抢占当前工作区。
      if (isActive()) void this.newTab(scope).open(url);
    }, isActive);
    service.setActiveScopeProvider(() => this.activeKey);
    if (this.settings) service.applyBrowserSettings(this.resolveSettings(service.scope, this.settings));
    service.onStatus(() => {
      if (scope === this.activeKey && this.workspaces.get(scope)?.tabs.includes(service)) {
        // 后台标签的标题也会更新，但地址栏、可见性和导航状态始终来自活动标签。
        this.statusSink?.(this.statusFor(scope));
      }
    });
    service.onElementPicked((ref) => {
      if (!isActive()) return;
      // 先展示标注，避免源码检索耗时数秒，或者在连续选择时打乱顺序。
      this.resolvePick(scope, ref, true);
    });
    const workspace = this.workspaces.get(scope);
    if (workspace) workspace.tabs.push(service);
    else this.workspaces.set(scope, { active: service, tabs: [service] });
    return service;
  }

  newTab(key: string): BrowserService {
    const scope = normalizeScope(key);
    const tab = this.createTab(scope);
    return this.selectTab(scope, tab.tabId);
  }

  selectTab(key: string, id: string): BrowserService {
    const scope = normalizeScope(key);
    const previous = this.forScope(scope);
    const workspace = this.workspaces.get(scope)!;
    const next = workspace.tabs.find((tab) => tab.tabId === id);
    if (!next || next === previous) return previous;
    previous.cancelPendingPick();
    workspace.active = next;
    if (!previous.isPipFloating()) previous.setVisible(false);
    if (scope === this.activeKey) this.statusSink?.(this.statusFor(scope));
    return next;
  }

  closeTab(key: string, id: string): BrowserService {
    const scope = normalizeScope(key);
    const current = this.forScope(scope);
    const workspace = this.workspaces.get(scope)!;
    const index = workspace.tabs.findIndex((tab) => tab.tabId === id);
    if (index < 0) return current;
    const closed = workspace.tabs.splice(index, 1)[0]!;
    if (closed === current) {
      workspace.active = workspace.tabs[index] ?? workspace.tabs[index - 1] ?? this.createTab(scope);
    }
    closed.dispose();
    if (scope === this.activeKey) this.statusSink?.(this.statusFor(scope));
    return workspace.active;
  }

  /** 当前工作区的服务（getBrowserService 的语义：用户正在看的浏览器） */
  active(): BrowserService {
    return this.forScope(this.activeKey);
  }

  /** 当前活动工作区 scope（诊断/状态收口用） */
  currentScope(): string {
    return this.activeKey;
  }

  /**
   * 某工作区的状态（含注册表级诊断）：非活动工作区的页面即便存活，面板里也一定看不到，
   * 如实标注 other-workspace；activeScope 由服务侧注入，供 UI 与渲染层 scope 对比。
   */
  statusFor(key?: unknown): BrowserStatus {
    const scope = normalizeScope(key);
    const active = this.forScope(scope);
    const status = {
      ...active.getStatus(),
      activeTabId: active.tabId,
      tabs: this.workspaces.get(scope)!.tabs.map((tab) => tab.tabSummary()),
    };
    if (scope !== this.activeKey && status.pageAlive) {
      return { ...status, attached: false, hiddenReason: "other-workspace" };
    }
    return status;
  }

  /** 全局浏览器设置应用到全部服务；新建服务时沿用缓存 */
  applySettings(settings: BrowserSettings, resolve = this.resolveSettings): void {
    this.resolveSettings = resolve;
    this.settings = { ...settings };
    for (const service of this.services()) {
      service.applyBrowserSettings(this.resolveSettings(service.scope, this.settings));
    }
  }

  /** 画中画悬浮窗归属的服务（顶栏 IPC 按 sender 窗口路由） */
  serviceOwningPipWindow(win: BrowserWindow | null): BrowserService | null {
    if (!win) {
      return null;
    }
    for (const service of this.services()) {
      if (service.ownsPipWindow(win)) {
        return service;
      }
    }
    return null;
  }

  /** 丢弃并销毁指定工作区全部标签（browser:stop）；key 缺省指公共区 */
  dropScope(key?: unknown): void {
    const scope = normalizeScope(key);
    const workspace = this.workspaces.get(scope);
    this.workspaces.delete(scope);
    for (const tab of workspace?.tabs ?? []) tab.dispose();
  }

  forEach(cb: (service: BrowserService) => void): void {
    for (const service of this.services()) {
      cb(service);
    }
  }

  disposeAll(): void {
    for (const scope of this.workspaces.keys()) this.dropScope(scope);
    this.activeKey = DEFAULT_BROWSER_SCOPE;
  }

  /**
   * 渲染层 reload / 崩溃：只解除界面绑定，页面与几何保留在后台。
   * 与 disposeAll 的区别：这里不销毁 WebContents，新界面 attach 回来后同一页面继续显示。
   */
  releaseUiBindings(): void {
    for (const service of this.services()) {
      if (!service.isPipFloating()) {
        service.releaseUiBinding();
      }
    }
  }
}

let registry: BrowserServiceRegistry | null = null;
let registryFactory: () => BrowserServiceRegistry = () => new BrowserServiceRegistry();
/**
 * 注册表级一次性配置（元素源码解析器 / 事件出口 / 全局设置）。
 * 渲染层崩溃恢复会 dispose 旧注册表并懒建新实例：这些配置必须随新实例重放，
 * 否则新注册表没有 sink（状态/拾取事件不再转发）也没有 UA/缩放设置。
 */
const registrySetups: Array<(target: BrowserServiceRegistry) => void> = [];

/** 测试注入：替换注册表创建工厂（不影响已创建的实例） */
export function setBrowserRegistryFactory(factory: () => BrowserServiceRegistry): void {
  registryFactory = factory;
}

/** 注册注册表级配置：立即应用到当前实例，并在之后每次新建实例时重放 */
export function setupBrowserRegistry(setup: (target: BrowserServiceRegistry) => void): void {
  if (!registrySetups.includes(setup)) {
    registrySetups.push(setup);
  }
  if (registry) {
    setup(registry);
  }
}

/** 仅测试：清空注册表级配置（不影响当前实例） */
export function resetBrowserRegistrySetups(): void {
  registrySetups.length = 0;
}

export function getBrowserRegistry(): BrowserServiceRegistry {
  if (!registry) {
    registry = registryFactory();
    for (const setup of registrySetups) {
      setup(registry);
    }
  }
  return registry;
}

/**
 * 兼容旧调用方（agent 桥 / 系统弹窗保护 / 外链打开）：当前工作区的浏览器服务。
 * 需要「长期跟某个工作区」的调用方（agent run）请用 createScopeBrowserBridge，
 * 每次调用解析当前注册表，崩溃恢复后不会拿着已 dispose 的实例。
 */
export function getBrowserService(): BrowserService {
  return getBrowserRegistry().active();
}

export function shutdownBrowserService(): void {
  registry?.disposeAll();
  registry = null;
}

/** 渲染层 reload / 崩溃：解除界面绑定、保留页面，等新界面重新 attach（不再销毁 WebContents） */
export function releaseBrowserUiBinding(): void {
  registry?.releaseUiBindings();
}

/** 渲染层 reload / 窗口重建：全部服务重新指向主窗口（画中画悬浮的服务不动） */
export function attachBrowserWindow(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) {
    return;
  }
  getBrowserRegistry().forEach((service) => service.attachToWindow(win));
}

/** 渲染层 reload 期间隐藏全部工作区视图（画中画悬浮除外——视图挂在悬浮窗上） */
export function hideAllBrowserViews(): void {
  getBrowserRegistry().forEach((service) => {
    if (!service.isPipFloating()) {
      service.setVisible(false);
    }
  });
}

/** scope 绑定采集：只记工作区 key 与 sender 是否主窗口，不记 token / 会话内容 */
export function reportScopeBinding(previous: string, next: string, fromMainWindow: boolean): void {
  if (previous === next) {
    return;
  }
  reportBrowserError(
    "browser-scope-bind",
    `浏览器工作区绑定 ${previous} → ${next}（sender=${fromMainWindow ? "main" : "other"}）`,
  );
}
