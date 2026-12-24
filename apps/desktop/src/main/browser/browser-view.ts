import { join } from "node:path";

import { WebContentsView } from "electron";

import type {
  BrowserConsoleEntry,
  BrowserElementRef,
  BrowserNetworkEntry,
  BrowserSettings,
  BrowserStatus,
  BrowserViewBounds,
} from "@vela/shared";
import { DEFAULT_BROWSER_SETTINGS } from "@vela/shared";

import { kernelLabels, surfaceBounds, withTimeout } from "./browser-utils";
import { reportBrowserError } from "./error-report";
import { resolveHostWindow } from "./host-window";
import { httpUrl, matchesNavigationUrl, navigationErrorCode } from "./navigation";
import { installPasswordCapture } from "./password-capture";
import { decideSurface, ViewState, type SurfaceSize, type VisibleSource } from "./view-state";

type StatusListener = (status: BrowserStatus) => void;
type PickListener = (ref: BrowserElementRef) => void;
type ExplicitLoad = { url: string; finish: () => void; fail: (error: unknown) => void };
type MainFrameLoad = { url: string; sameDocument: boolean; committed: boolean; request?: ExplicitLoad };

/**
 * 产品内浏览器底层：Electron WebContentsView。
 * 关键约束：launch 不得 await 可能挂起的 debugger 协议；所有 IPC 路径要有超时。
 * 状态字段与视图生命周期都收敛在本层，上层（browser-cdp / browser-content / service）按子域扩展。
 *
 * 「挂在哪 / 是否可见 / 几何多少」只有一份真相：this.viewState。
 * 所有入口（面板 bounds、弹窗压制、画中画、agent 截图、崩溃恢复）都只提交意图，
 * 由 applyBounds 统一裁决——散落的多份布尔字段会让一条路径修好、另一条路径又被覆盖。
 */
export class BrowserViewManager {
  constructor(readonly scope = "common") {}

  protected canUsePasswords(): boolean {
    return true;
  }

  protected state: BrowserStatus = {
    state: "stopped",
    ...kernelLabels(),
    pageId: null,
    url: "",
    title: "",
    picking: false,
    visible: false,
    pip: false,
    pipHidden: false,
    canGoBack: false,
    canGoForward: false,
  };
  /** 本 scope 的视图意图（可见来源集合 / 几何 / 宿主 / 画中画窗）：applyBounds 唯一输入 */
  protected readonly viewState = new ViewState();
  protected view: WebContentsView | null = null;
  protected sessionPartition?: string;
  protected consoleBuffer: BrowserConsoleEntry[] = [];
  protected networkBuffer: BrowserNetworkEntry[] = [];
  protected statusListeners = new Set<StatusListener>();
  protected pickListeners = new Set<PickListener>();
  protected debuggerAttached = false;
  protected failedNavigationUrl: string | null = null;
  /** 最近一次页面销毁是否由渲染进程崩溃引起（诊断 hiddenReason=crashed 用） */
  private crashed = false;
  private mainFrameLoad: MainFrameLoad | null = null;
  private explicitLoad: ExplicitLoad | null = null;
  private stoppedInPageUrl: string | null = null;
  /** 浏览器设置（UA / 缩放），由 service 层从 ~/.zen/config.json 载入并应用 */
  protected settings: BrowserSettings = { ...DEFAULT_BROWSER_SETTINGS };
  /** 显示路径的可读失败原因（恢复显示时据此清掉旧错误，不误伤导航错误） */
  private static readonly HOST_UNAVAILABLE = "主窗口不可用，无法显示内嵌浏览器视图";
  private static readonly VIEW_UNMOUNTED = "内嵌浏览器视图未挂载到窗口，页面无法显示";
  /**
   * 视图实际挂在哪个窗口上（观察值，不是真相）：唯一真相是 viewState 的 hostWindow / pipWindow。
   * 两者不一致时以状态机为准并打一条 warn，避免再长出「双真相」。
   */
  private attachedWindow: Electron.BrowserWindow | null = null;

  /** 应用浏览器设置：UA 持久生效；缩放作用于 webContents zoom（视图 bounds 仍由面板决定） */
  applyBrowserSettings(settings: BrowserSettings): void {
    this.settings = { ...settings };
    const wc = this.view && !this.view.webContents.isDestroyed() ? this.view.webContents : null;
    if (!wc) {
      return;
    }
    try {
      // 空串 = 恢复默认 UA；zoom 跨导航保持，无需在 did-navigate 重放
      wc.setUserAgent(this.settings.userAgent);
      wc.setZoomFactor(Math.min(3, Math.max(0.5, this.settings.zoomPercent / 100)));
    } catch {
      // 视图可能恰好销毁，忽略
    }
  }

  /** 是否处于画中画悬浮状态（主窗口 reload 自动隐藏逻辑需跳过） */
  isPipFloating(): boolean {
    return this.viewState.pipMode === "floating";
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  onElementPicked(listener: PickListener): () => void {
    this.pickListeners.add(listener);
    return () => this.pickListeners.delete(listener);
  }

  status(): Promise<BrowserStatus> {
    return Promise.resolve(this.getStatus());
  }

  getStatus(): BrowserStatus {
    // 诊断字段按当前视图实时计算（不能只放 state 里：视图可见性可以在 setStatus 之外变化）
    return { ...this.state, ...this.visibilityDiagnostics() };
  }

  /**
   * 可见性诊断：只报有证据的结论，回答「为什么面板里看不到页面」。
   * 旧实现里 diagnostic 默认「已挂载」，会让排障信息看起来正常却证明不了可见，
   * 这里改成：判断不了就给 attached=false + hiddenReason=null（未知 ≠ 正常）。
   */
  protected visibilityDiagnostics(): Pick<
    BrowserStatus,
    "pageAlive" | "attached" | "hiddenReason"
  > {
    const view = this.view;
    if (!view || view.webContents.isDestroyed()) {
      return { pageAlive: false, attached: false, hiddenReason: this.crashed ? "crashed" : null };
    }
    // 画中画悬浮：页面活着但挂在悬浮窗上，面板里本来就看不到
    if (this.viewState.pipMode === "floating") {
      return { pageAlive: true, attached: false, hiddenReason: "pip-moved" };
    }
    // 悬浮窗已关的后台态：视图主动摘出窗口，页面在后台跑，不属于挂载故障
    if (this.viewState.pipMode === "hidden") {
      return { pageAlive: true, attached: false, hiddenReason: "hidden" };
    }
    const win = resolveHostWindow(this.viewState.hostWindow);
    if (!win) {
      return { pageAlive: true, attached: false, hiddenReason: "no-window" };
    }
    const parented = this.viewParented(win);
    if (parented === false) {
      return { pageAlive: true, attached: false, hiddenReason: "detached" };
    }
    let viewVisible: boolean | null;
    try {
      viewVisible = view.getVisible();
    } catch {
      viewVisible = null;
    }
    if (parented === null || viewVisible === null) {
      // children / getVisible 都拿不到：挂没挂上无法确认，不谎报已挂载
      return { pageAlive: true, attached: false, hiddenReason: null };
    }
    if (!viewVisible) {
      return { pageAlive: true, attached: false, hiddenReason: "hidden" };
    }
    return { pageAlive: true, attached: true, hiddenReason: null };
  }

  /**
   * 三态挂载判断：true=确定挂上，false=确定没挂，null=拿不到 children 无法判断。
   * 显示路径用 viewParentedTo（未知按已挂载，避免误熄灭正常视图）；
   * 诊断用这个，未知如实报「不知道」。
   */
  private viewParented(win: Electron.BrowserWindow | null): boolean | null {
    const view = this.view;
    if (!view) return false;
    if (!win || win.isDestroyed()) return false;
    try {
      const children = win.contentView.children as unknown[] | undefined;
      if (!Array.isArray(children)) return null;
      return children.includes(view);
    } catch {
      return null;
    }
  }

  protected setStatus(patch: Partial<BrowserStatus>): void {
    this.state = { ...this.state, ...patch, ...kernelLabels() };
    const snapshot = this.getStatus();
    for (const listener of this.statusListeners) {
      listener(snapshot);
    }
  }

  /** 提交宿主意图：只接受解析出的主窗口，解析不到就保留原状态（由 applyBounds 报 no-window） */
  attachToWindow(win: Electron.BrowserWindow | null): void {
    const resolved = resolveHostWindow(win);
    if (!resolved) {
      if (win) {
        console.warn("[zen-browser] 拒绝把浏览器视图挂到非主窗口");
      }
      this.applyBounds();
      return;
    }
    this.viewState.setHostWindow(resolved);
    this.applyBounds();
  }

  /** 提交几何意图；null = 面板收起（保留 lastGoodBounds 供 agent 按真实尺寸渲染） */
  setBounds(bounds: BrowserViewBounds | null): void {
    this.viewState.setBounds(bounds);
    this.applyBounds();
  }

  /**
   * 提交可见意图。同一来源重复提交幂等；只有来源集合清空（或 dialog 压制）才隐藏。
   * 渲染层面板是最常见的 "panel" 来源；恢复流程用 "recovery"。
   */
  setVisible(visible: boolean, source: VisibleSource = "panel"): void {
    this.viewState.submitVisible(visible, source);
    this.applyBounds();
  }

  /**
   * 弹窗期间隐藏内嵌浏览器视图：macOS sheet / 文件选择等系统弹窗层级低于
   * contentView 上的 WebContentsView，会整个被盖住。返回恢复函数，弹窗关闭后调用。
   * 同一来源幂等：嵌套弹窗按「最后一次恢复」还原，不做计数（计数会与状态机分叉）。
   */
  hideForDialog(): () => void {
    this.viewState.setDialogSuppress(true);
    this.applyBounds();
    return () => {
      this.viewState.setDialogSuppress(false);
      this.applyBounds();
    };
  }

  /**
   * 弹窗压制：只临时隐藏视图但保留几何与页面，恢复时无需重新算 bounds；
   * 与 setBounds(null) 的区别是面板收起会丢几何，这里弹窗关闭立刻原尺寸显示。
   */
  setOverlaySuppressed(suppressed: boolean): void {
    this.viewState.setDialogSuppress(suppressed);
    this.applyBounds();
  }

  /** 弹窗遮挡前抓一帧，渲染层用静态图垫在弹窗后面，避免面板出现黑/白空洞 */
  async captureFrameDataUrl(): Promise<string | null> {
    const wc = this.view?.webContents;
    if (!wc || wc.isDestroyed() || this.state.state !== "running") {
      return null;
    }
    try {
      const image = await withTimeout(wc.capturePage(), 1200, "弹窗冻结帧");
      if (image.isEmpty()) {
        return null;
      }
      return `data:image/jpeg;base64,${image.toJPEG(82).toString("base64")}`;
    } catch {
      return null;
    }
  }

  /** 渲染层 reload / 崩溃恢复：只解除界面侧可见意图，页面与几何留在后台等新界面 attach */
  releaseUiBinding(): void {
    this.viewState.releaseUiBinding();
    this.applyBounds();
  }

  /**
   * 唯一裁决入口：读状态机 → 决定显示在哪/多大/为什么隐藏 → 执行挂载与可见性。
   * 不读任何散字段，也不再「猜」宿主窗口。
   */
  protected applyBounds(): void {
    const view = this.view;
    if (!view) {
      return;
    }
    this.syncAttachedWindow();
    const host = this.resolveHost();
    const pip = this.livePipWindow();
    const floating = this.viewState.pipMode === "floating" && pip !== null;
    const decision = decideSurface({
      bounds: this.viewState.bounds,
      visibleSources: this.viewState.visibleSources,
      pipMode: floating ? "floating" : this.viewState.pipMode,
      hostSize: this.contentSize(host),
      pipSize: this.contentSize(pip),
    });
    try {
      if (!decision.show) {
        // 隐藏态也挂回宿主：游离的视图会被诊断成 detached，界面会误判成挂载故障
        if (!floating && host) {
          this.ensureParented(host);
        }
        // 隐藏前保留一个真实尺寸：0×0 的视图会让页面布局塌成 0（innerWidth=0、canvas 宽 0），
        // 之后 agent 截图只能得到空帧，恢复可见也要等页面重新布局。
        this.keepRenderedSize();
        view.setVisible(false);
        const noHost = decision.hiddenReason === "no-window";
        this.setStatus({
          visible: false,
          pip: false,
          pipHidden: this.viewState.pipMode === "hidden",
          ...(noHost ? { error: BrowserViewManager.HOST_UNAVAILABLE } : {}),
        });
        if (noHost) {
          reportMountFailed("no-window");
        }
        return;
      }
      const target = floating ? pip : host;
      if (!target) {
        this.keepRenderedSize();
        view.setVisible(false);
        this.setStatus({ visible: false, pip: false, pipHidden: false, error: BrowserViewManager.HOST_UNAVAILABLE });
        reportMountFailed("no-window");
        return;
      }
      const parented = this.ensureParented(target);
      if (parented === false) {
        // 挂载失败要给出可读原因，否则用户只看到空白
        view.setVisible(false);
        this.setStatus({ visible: false, error: BrowserViewManager.VIEW_UNMOUNTED });
        reportMountFailed("unmounted");
        return;
      }
      view.setVisible(true);
      view.setBounds(decision.rect);
      // 恢复显示时清掉上一次挂载失败的提示，但不误伤导航错误（那由 commitPage 维护）
      const mountError = this.state.error;
      const clearMountError =
        mountError === BrowserViewManager.HOST_UNAVAILABLE ||
        mountError === BrowserViewManager.VIEW_UNMOUNTED;
      this.setStatus({
        visible: true,
        pip: floating,
        pipHidden: false,
        ...(clearMountError ? { error: undefined } : {}),
      });
    } catch (error) {
      this.setStatus({
        visible: false,
        error: error instanceof Error ? error.message : "设置浏览器视图区域失败",
      });
    }
  }

  /** 解析后的宿主：状态机里的意图窗口先过存活/主窗口过滤，解析结果写回状态机 */
  private resolveHost(): Electron.BrowserWindow | null {
    const host = resolveHostWindow(this.viewState.hostWindow);
    if (host !== this.viewState.hostWindow) {
      this.viewState.setHostWindow(host);
    }
    return host;
  }

  /** 画中画窗口只认状态机里显式记录的那个；已销毁就回到 hidden，不再找别的窗口顶上 */
  private livePipWindow(): Electron.BrowserWindow | null {
    const pip = this.viewState.pipWindow;
    if (!pip) {
      return null;
    }
    if (pip.isDestroyed()) {
      this.viewState.hidePip();
      return null;
    }
    return pip;
  }

  private contentSize(win: Electron.BrowserWindow | null): SurfaceSize | null {
    if (!win) {
      return null;
    }
    try {
      const [width, height] = win.getContentSize();
      const w = Number(width) || 0;
      const h = Number(height) || 0;
      return w > 1 && h > 1 ? { width: w, height: h } : null;
    } catch {
      return null;
    }
  }

  /**
   * 观察字段与状态机不一致时以状态机为准（视图的真实归属仍以 contentView.children 为准）。
   * 只校正记录，不动视图；真正挂载由 ensureParented 完成。
   */
  private syncAttachedWindow(): void {
    const intended = this.viewState.pipMode === "floating" ? this.viewState.pipWindow : this.viewState.hostWindow;
    const current = this.attachedWindow;
    if (!current || current === intended) {
      return;
    }
    console.warn("[zen-browser] attachedWindow 与状态机宿主不一致，按状态机校正");
    // 旧窗口仍然持有视图时先别覆盖记录：ensureParented 要靠它把视图从旧窗口摘下来，
    // 直接改成目标窗口会漏掉 removeChildView，视图同时挂在两个窗口上
    if (!current.isDestroyed() && this.viewParentedTo(current)) {
      return;
    }
    this.attachedWindow = intended && !intended.isDestroyed() ? intended : null;
  }

  /** 隐藏态也要保住真实尺寸：0×0 让页面布局塌成 0，截图只能拿到空帧 */
  private keepRenderedSize(): void {
    const view = this.view;
    if (!view) return;
    try {
      const current = view.getBounds();
      if (current.width > 1 && current.height > 1) return;
      view.setBounds(surfaceBounds(this.viewState.lastGoodBounds));
    } catch {
      // 视图可能恰好销毁，忽略
    }
  }

  /**
   * 确保视图挂到目标窗口（必要时先从不一致的旧宿主摘下）。
   * 返回 true=挂上/判断不了，false=挂载失败（调用方据此报 unmounted）。
   */
  private ensureParented(win: Electron.BrowserWindow): boolean {
    const view = this.view;
    if (!view) return false;
    if (this.viewParentedTo(win)) {
      this.attachedWindow = win;
      return true;
    }
    const foreign = this.attachedWindow;
    if (foreign && foreign !== win && !foreign.isDestroyed()) {
      this.detachViewFrom(foreign);
    }
    try {
      win.contentView.addChildView(view);
    } catch {
      // 窗口正在关闭等竞态：如实报挂载失败，不谎报可见
      reportMountFailed("detached");
      return false;
    }
    this.attachedWindow = win;
    return true;
  }

  /**
   * 视图是否真的挂在窗口的 contentView 下：区分「没挂上」与「挂了但没显示」。
   * 只有在能确定没挂上时才返回 false：拿不到 children（API 差异/异常）一律按已挂载处理，
   * 免得把「判断不了」当成「没挂上」而主动熄灭本来正常的视图。
   */
  private viewParentedTo(win: Electron.BrowserWindow | null): boolean {
    const view = this.view;
    if (!view || !win || win.isDestroyed()) return false;
    try {
      const children = win.contentView.children as unknown[] | undefined;
      if (!Array.isArray(children)) return true;
      return children.includes(view);
    } catch {
      return true;
    }
  }

  /** 把视图从窗口摘下（仍存活，只是不再参与该窗口的合成；子类移动视图时可用） */
  protected detachViewFrom(win: Electron.BrowserWindow): void {
    const view = this.view;
    if (!view) return;
    try {
      if (!win.isDestroyed()) win.contentView.removeChildView(view);
    } catch {
      // 窗口可能已销毁
    }
    if (this.attachedWindow === win) this.attachedWindow = null;
  }

  /**
   * 在「页面有帧可截」的前提下执行一次 agent 操作，结束后按当前状态机重新裁决。
   * 面板收起/画中画隐藏时视图是隐藏的：Chromium 不给隐藏页面出帧，capturePage 只会回空图。
   * 做法同 Antumi 的 keepAwake——把视图摘出窗口（不遮挡任何 UI）后点亮，按上次有效几何
   * 渲染，操作完再隐藏；全程不改变渲染层看到的 status.visible。
   *
   * 关键：结束时不再「无条件挂回旧 host」。期间可能进了画中画、开了系统弹窗、
   * 或宿主窗口已被替换，回放旧快照会把视图挂到错误窗口（截图后挂错窗口的根因）。
   */
  protected async withAgentSurface<T>(run: () => Promise<T>): Promise<T> {
    const view = this.view;
    const wc = view?.webContents;
    if (!view || !wc || wc.isDestroyed()) return run();
    // 已经在屏幕上（面板可见/画中画悬浮）就不折腾视图
    if (this.state.visible || this.viewState.pipMode === "floating") return run();
    // 系统弹窗压制期间不点亮：否则 WebContentsView 会盖住弹窗（宁可交给 CDP 兜底）
    if (this.viewState.has("dialog")) return run();

    const host = this.attachedWindow;
    const throttled = wc.getBackgroundThrottling();
    try {
      if (host) this.detachViewFrom(host);
      this.viewState.submitVisible(true, "agent-surface");
      view.setBounds(surfaceBounds(this.viewState.lastGoodBounds));
      view.setVisible(true);
      wc.setBackgroundThrottling(false);
      return await run();
    } finally {
      this.viewState.submitVisible(false, "agent-surface");
      if (!wc.isDestroyed()) wc.setBackgroundThrottling(throttled);
      this.applyBounds();
    }
  }

  async ensureRunning(): Promise<BrowserStatus> {
    if (this.state.state === "running" && this.view && !this.view.webContents.isDestroyed()) {
      this.applyBounds();
      return this.getStatus();
    }
    return this.launch();
  }

  private launch(): BrowserStatus {
    // 新的启动流程：上一次崩溃标记不再适用（否则启动失败会被误报成 crashed）
    this.crashed = false;
    this.setStatus({ state: "starting", error: undefined });
    try {
      const pip = this.viewState.pipMode === "floating" ? this.livePipWindow() : null;
      const win = pip ?? this.resolveHost();
      if (!win) {
        throw new Error("主窗口不可用");
      }
      this.teardownView();

      if (typeof win.contentView?.addChildView !== "function") {
        throw new Error("当前 Electron 不支持 contentView.addChildView");
      }

      const view = new WebContentsView({
        webPreferences: {
          partition: this.sessionPartition,
          preload: join(__dirname, "../preload/browser-guest.js"),
          // 远程页面：关掉 sandbox，避免个别环境下 guest 网络/渲染异常
          sandbox: false,
          contextIsolation: true,
          nodeIntegration: false,
          javascript: true,
          webSecurity: true,
          // 隐藏（切标签 / 打开弹窗 / 收起面板）时仍保持渲染管线，切回不再黑屏或等重绘
          backgroundThrottling: false,
          spellcheck: false,
        },
      });
      this.view = view;
      try {
        // 避免首帧前透明区域透出窗口黑色底，切回时先看到白底再上内容而不是黑屏
        view.setBackgroundColor("#ffffff");
      } catch {
        // 旧版本 Electron 不支持时忽略
      }
      if (!this.ensureParented(win)) {
        throw new Error(BrowserViewManager.VIEW_UNMOUNTED);
      }

      const wc = view.webContents;
      // 应用持久化设置（UA / 缩放）：新视图也要带上，重启后仍生效
      this.applyBrowserSettings(this.settings);
      const isCurrent = () => this.view === view && !wc.isDestroyed();
      // 绑定到主进程实际创建的标签，忽略来自其他渲染器的保存请求。
      installPasswordCapture(wc, this.scope, () => isCurrent() && this.canUsePasswords());
      wc.setWindowOpenHandler(({ url, disposition, frameName, features, postBody }) => {
        if (isCurrent() && httpUrl(url) && disposition === "foreground-tab" && !frameName && !features && !postBody) {
          this.openLinkInView(url);
        }
        return { action: "deny" };
      });

      wc.on("did-start-navigation", ({ isMainFrame, isSameDocument, url }) => {
        if (!isCurrent() || !isMainFrame) return;
        const explicit = this.explicitLoad;
        const request = explicit && matchesNavigationUrl(explicit.url, url) ? explicit : undefined;
        if (isSameDocument && this.mainFrameLoad && !request) return;
        if (this.stoppedInPageUrl && matchesNavigationUrl(this.stoppedInPageUrl, url)) this.stoppedInPageUrl = null;
        this.mainFrameLoad = { url, sameDocument: isSameDocument, committed: false, request };
      });
      wc.on("did-redirect-navigation", ({ isMainFrame, url }) => {
        if (isCurrent() && isMainFrame && this.mainFrameLoad) this.mainFrameLoad.url = url;
      });
      wc.on("page-title-updated", (event, title) => {
        event.preventDefault();
        if (isCurrent() && !this.failedNavigationUrl && wc.getURL() === this.state.url) this.setStatus({ title });
      });
      wc.on("did-navigate", (_event, url) => {
        const load = this.mainFrameLoad;
        if (!isCurrent() || !load || load.sameDocument || !matchesNavigationUrl(load.url, url)) return;
        load.committed = true;
        this.consoleBuffer = [];
        this.commitPage(wc, url);
      });
      wc.on("did-navigate-in-page", (_event, url, isMainFrame) => {
        if (!isCurrent() || !isMainFrame || wc.getURL() !== url) return;
        if (this.stoppedInPageUrl && matchesNavigationUrl(this.stoppedInPageUrl, url)) return;
        const load = this.mainFrameLoad;
        if (load?.sameDocument) {
          if (!matchesNavigationUrl(load.url, url)) return;
          this.mainFrameLoad = null;
        } else if (load && !load.committed) {
          return;
        }
        this.commitPage(wc, url);
        if (load?.sameDocument) load.request?.finish();
      });
      wc.on("did-finish-load", () => {
        // Chromium 的失败文档也触发 finish（甚至可能结算后一次 loadURL），先核对主帧提交。
        const load = this.mainFrameLoad;
        if (!isCurrent() || !load?.committed || wc.getURL() !== this.state.url) return;
        this.mainFrameLoad = null;
        this.setStatus({ title: wc.getTitle(), ...this.historyState(wc) });
        load.request?.finish();
        if (isCurrent()) this.onMainFrameLoaded(wc);
      });
      wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        const load = this.mainFrameLoad;
        // ERR_ABORTED 可能来自被替换的同 URL 请求，不能结算当前加载。
        if (!isCurrent() || !isMainFrame || errorCode === -3 || !load || !matchesNavigationUrl(load.url, validatedURL)) return;
        this.mainFrameLoad = null;
        const message = `${errorDescription || "页面加载失败"}（${errorCode}）${validatedURL}`;
        if (load.request) {
          load.request.fail(Object.assign(new Error(message), { code: errorDescription, url: validatedURL }));
          this.setStatus(this.historyState(wc));
        } else {
          this.failedNavigationUrl = validatedURL;
          this.setStatus({ ...this.historyState(wc), error: message });
        }
      });
      wc.on("console-message", (_event, level, message, line, sourceId) => {
        if (!isCurrent()) return;
        const levelName =
          typeof level === "number"
            ? (["verbose", "info", "warning", "error"] as const)[level] || "log"
            : String(level);
        this.pushConsole({
          level: levelName,
          text: String(message),
          url: sourceId,
          line,
          ts: Date.now(),
        });
      });
      wc.on("render-process-gone", (_event, details) => {
        if (!isCurrent()) return;
        const error = new Error(`页面渲染进程已退出（${details.reason}）`);
        // 诊断用：崩溃后状态里要能区分「崩溃」与「正常停止」
        this.crashed = true;
        // 采集：只记 reason/exitCode，不带 URL 与页面内容
        reportBrowserError(
          "browser-crash",
          `内嵌页面渲染进程退出（reason=${details.reason}, exitCode=${details.exitCode}）`,
        );
        const retryUrl = this.mainFrameLoad?.url || this.state.url;
        if (retryUrl && retryUrl !== "about:blank") this.failedNavigationUrl = retryUrl;
        this.teardownView();
        this.onViewUnavailable(wc, error);
        this.setStatus({
          state: "error", error: error.message, pageId: null, visible: false, picking: false,
          canGoBack: false, canGoForward: false,
        });
      });
      wc.on("destroyed", () => {
        if (this.view !== view) return;
        this.teardownView();
        this.onViewUnavailable(wc, new Error("页面已关闭"));
        // 当前页面被销毁时一起关闭 PiP，避免留下空壳窗口。
        const pip = this.viewState.pipWindow;
        this.viewState.reset();
        if (pip && !pip.isDestroyed()) pip.destroy();
        this.setStatus({
          state: "stopped", pageId: null, visible: false, picking: false, pip: false, pipHidden: false,
          canGoBack: false, canGoForward: false,
        });
      });

      // 不在 launch 路径 attach debugger（协议 await 可能永久挂起）
      this.debuggerAttached = false;

      this.setStatus({
        state: "running",
        pageId: wc.id,
        url: wc.getURL() || "about:blank",
        title: wc.getTitle() || "",
        picking: false,
        error: undefined,
      });

      // 立即给视图一个状态，但可见性由渲染层 bounds 推送驱动：
      // - 已有合法 bounds（视图销毁重建、面板仍在推送）→ 保留原可见意图；
      // - 无 bounds（面板未开，如 agent 后台启动）→ 保持隐藏。
      // 旧实现在这里无条件 wantVisible=true 并用 fallbackBounds 猜测矩形点亮，
      // 会把视图亮在错误位置盖住其它面板/内容（遮挡 bug 根因之一）。
      if (!this.viewState.bounds || this.viewState.bounds.width < 2) {
        this.viewState.submitVisible(false, "panel");
      }
      this.applyBounds();

      return this.getStatus();
    } catch (error) {
      this.teardownView();
      const message = error instanceof Error ? error.message : "内嵌浏览器启动失败";
      this.setStatus({ state: "error", error: message, pageId: null, visible: false });
      return this.getStatus();
    }
  }

  private historyState({ navigationHistory }: Electron.WebContents) {
    return { canGoBack: navigationHistory.canGoBack(), canGoForward: navigationHistory.canGoForward() };
  }

  private commitPage(wc: Electron.WebContents, url: string): void {
    this.failedNavigationUrl = null;
    this.setStatus({ url, title: wc.getTitle(), error: undefined, ...this.historyState(wc) });
  }

  protected loadPage(wc: Electron.WebContents, url: string, signal: AbortSignal): Promise<void> {
    let explicit: ExplicitLoad | undefined;
    const abort = () => explicit?.fail(signal.reason);
    const load = new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      explicit = { url, finish: resolve, fail: reject };
      this.explicitLoad = explicit;
      signal.addEventListener("abort", abort, { once: true });
      void wc.loadURL(url).catch((error: unknown) => {
        const pending = this.mainFrameLoad;
        // Electron 可在同文档导航提交前因 did-stop-loading 提前拒绝 loadURL。
        if (navigationErrorCode(error) === "ERR_FAILED" && pending?.sameDocument && pending.request === explicit) return;
        reject(error);
      });
    });
    return load.finally(() => {
      signal.removeEventListener("abort", abort);
      if (this.explicitLoad === explicit) this.explicitLoad = null;
      if (explicit && this.mainFrameLoad?.request === explicit) this.mainFrameLoad = null;
    });
  }

  protected stopMainFrameLoad(wc: Electron.WebContents): void {
    if (this.view?.webContents !== wc || wc.isDestroyed()) return;
    if (this.mainFrameLoad?.sameDocument) this.stoppedInPageUrl = this.mainFrameLoad.url;
    this.mainFrameLoad = null;
    this.explicitLoad = null;
    try {
      wc.stop();
    } catch (error) {
      console.warn("[zen-browser] could not stop navigation", error);
    }
  }

  protected openLinkInView(_url: string): void {}

  protected onViewUnavailable(_wc: Electron.WebContents, _error: Error): void {}

  /** 服务层可在主帧完成加载后执行站点级能力；子帧不会触发。 */
  protected onMainFrameLoaded(_wc: Electron.WebContents): void {}

  protected async refreshMeta(): Promise<void> {
    const wc = this.requireWebContents();
    if (this.failedNavigationUrl || wc.getURL() !== this.state.url) return;
    this.setStatus({ title: wc.getTitle(), ...this.historyState(wc) });
  }

  protected pushConsole(entry: BrowserConsoleEntry): void {
    this.consoleBuffer.push(entry);
    if (this.consoleBuffer.length > 300) {
      this.consoleBuffer.splice(0, this.consoleBuffer.length - 300);
    }
  }

  protected requireWebContents(): Electron.WebContents {
    if (!this.view || this.view.webContents.isDestroyed()) {
      throw new Error("内嵌浏览器未启动");
    }
    return this.view.webContents;
  }

  protected async evalPage<T>(expression: string): Promise<T> {
    const wc = this.requireWebContents();
    return (await withTimeout(wc.executeJavaScript(expression, true), 8000, "页面脚本")) as T;
  }

  protected teardownView(): void {
    const view = this.view;
    this.view = null;
    this.debuggerAttached = false;
    this.mainFrameLoad = null;
    this.explicitLoad = null;
    this.stoppedInPageUrl = null;
    this.attachedWindow = null;
    if (!view) return;
    const win = this.viewState.pipMode === "floating" ? this.viewState.pipWindow : this.viewState.hostWindow;
    try {
      if (win && !win.isDestroyed()) win.contentView.removeChildView(view);
    } catch {
      // 窗口可能已关闭。
    }
    try {
      const wc = view.webContents;
      if (!wc.isDestroyed()) wc.close();
    } catch {
      // WebContents 可能已销毁。
    }
  }
}

/** 去重 key 稳定：同一原因（含 scope 前缀由调用方拼）只累计次数，不刷屏 */
function reportMountFailed(reason: "no-window" | "detached" | "unmounted"): void {
  reportBrowserError("browser-mount-failed", `内嵌浏览器视图挂载失败：${reason}`);
}
