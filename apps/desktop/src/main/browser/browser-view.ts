import { join } from "node:path";

import { BrowserWindow, WebContentsView } from "electron";

import type {
  BrowserConsoleEntry,
  BrowserElementRef,
  BrowserNetworkEntry,
  BrowserSettings,
  BrowserStatus,
  BrowserViewBounds,
} from "@zen/shared";
import { DEFAULT_BROWSER_SETTINGS } from "@zen/shared";

import { kernelLabels, surfaceBounds, withTimeout } from "./browser-utils";
import { httpUrl, matchesNavigationUrl, navigationErrorCode } from "./navigation";
import { installPasswordCapture } from "./password-capture";

type StatusListener = (status: BrowserStatus) => void;
type PickListener = (ref: BrowserElementRef) => void;
type ExplicitLoad = { url: string; finish: () => void; fail: (error: unknown) => void };
type MainFrameLoad = { url: string; sameDocument: boolean; committed: boolean; request?: ExplicitLoad };

/**
 * 产品内浏览器底层：Electron WebContentsView。
 * 关键约束：launch 不得 await 可能挂起的 debugger 协议；所有 IPC 路径要有超时。
 * 状态字段与视图生命周期都收敛在本层，上层（browser-cdp / browser-content / service）按子域扩展。
 */
export class BrowserViewManager {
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
  protected hostWindow: BrowserWindow | null = null;
  protected view: WebContentsView | null = null;
  protected bounds: BrowserViewBounds | null = null;
  protected wantVisible = false;
  protected consoleBuffer: BrowserConsoleEntry[] = [];
  protected networkBuffer: BrowserNetworkEntry[] = [];
  protected statusListeners = new Set<StatusListener>();
  protected pickListeners = new Set<PickListener>();
  protected debuggerAttached = false;
  protected failedNavigationUrl: string | null = null;
  private mainFrameLoad: MainFrameLoad | null = null;
  private explicitLoad: ExplicitLoad | null = null;
  private stoppedInPageUrl: string | null = null;
  /** 系统弹窗（sheet/文件选择）显示期间的压制计数，防止 WebContentsView 盖住弹窗 */
  protected dialogSuppress = 0;
  /** 浏览器设置（UA / 缩放），由 service 层从 ~/.zen/config.json 载入并应用 */
  protected settings: BrowserSettings = { ...DEFAULT_BROWSER_SETTINGS };
  /** 画中画模式：off=面板内；floating=悬浮窗；hidden=悬浮窗已关、页面后台运行 */
  protected pipMode: "off" | "floating" | "hidden" = "off";
  /** 画中画悬浮窗（floating 时存在） */
  protected pipWindow: BrowserWindow | null = null;
  /** 画中画顶栏高度（px），页面视图贴在其下方 */
  protected static readonly PIP_TOPBAR = 32;
  /** 显示路径的可读失败原因（恢复显示时据此清掉旧错误，不误伤导航错误） */
  private static readonly HOST_UNAVAILABLE = "主窗口不可用，无法显示内嵌浏览器视图";
  private static readonly VIEW_UNMOUNTED = "内嵌浏览器视图未挂载到窗口，页面无法显示";
  /** 最近一次面板推来的有效几何：agent 在面板收起后仍按该尺寸渲染页面 */
  private lastGoodBounds: BrowserViewBounds | null = null;
  /** 视图当前挂在哪个窗口的 contentView 上（游离态为 null） */
  private attachedWindow: BrowserWindow | null = null;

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
    return this.pipMode === "floating";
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
    return { ...this.state };
  }

  protected setStatus(patch: Partial<BrowserStatus>): void {
    this.state = { ...this.state, ...patch, ...kernelLabels() };
    const snapshot = this.getStatus();
    for (const listener of this.statusListeners) {
      listener(snapshot);
    }
  }

  attachToWindow(win: BrowserWindow | null): void {
    if (!win || win.isDestroyed()) {
      return;
    }
    this.hostWindow = win;
  }

  setBounds(bounds: BrowserViewBounds | null): void {
    // 面板收起时渲染层推 null：保留上一份有效几何，页面按它保持可截图尺寸
    if (bounds && bounds.width > 1 && bounds.height > 1) {
      this.lastGoodBounds = bounds;
    }
    this.bounds = bounds;
    this.applyBounds();
  }

  setVisible(visible: boolean): void {
    this.wantVisible = visible;
    this.applyBounds();
  }

  /**
   * 弹窗期间隐藏内嵌浏览器视图：macOS sheet / 文件选择等系统弹窗层级低于
   * contentView 上的 WebContentsView，会整个被盖住。返回恢复函数，弹窗关闭后调用。
   */
  hideForDialog(): () => void {
    this.dialogSuppress += 1;
    this.applyBounds();
    return () => {
      this.dialogSuppress = Math.max(0, this.dialogSuppress - 1);
      this.applyBounds();
    };
  }

  protected applyBounds(): void {
    const view = this.view;
    if (!view) {
      return;
    }
    const b = this.bounds;
    const show = this.wantVisible && this.dialogSuppress === 0 && b && b.width > 1 && b.height > 1;
    try {
      // 画中画隐藏态：面板还收着时保持后台运行、不点亮视图
      if (this.pipMode === "hidden") {
        if (!this.wantVisible) {
          view.setVisible(false);
          this.setStatus({ visible: false, pip: false, pipHidden: true });
          return;
        }
        // 面板重新展开：退出后台隐藏态，交回面板几何（否则视图永远停在隐藏态，页面加载了也看不见）
        this.pipMode = "off";
        // 与 pipMode 同时复位：pipHidden 残留会让渲染层 syncBounds 永久早退，再也不推 bounds
        this.setStatus({ pip: false, pipHidden: false });
      }
      // 画中画悬浮态：视图贴满悬浮窗顶栏下方区域，忽略面板 bounds 推送
      if (this.pipMode === "floating") {
        const pip = this.pipWindow && !this.pipWindow.isDestroyed() ? this.pipWindow : null;
        if (!pip) {
          return;
        }
        const size = pip.getContentSize();
        const w = Number(size[0]) || 480;
        const h = Number(size[1]) || 300;
        view.setVisible(true);
        view.setBounds({
          x: 0,
          y: BrowserViewManager.PIP_TOPBAR,
          width: Math.max(40, w),
          height: Math.max(40, h - BrowserViewManager.PIP_TOPBAR),
        });
        this.setStatus({ visible: true, pip: true, pipHidden: false });
        return;
      }
      if (!show) {
        // 隐藏前保留一个真实尺寸：0×0 的视图会让页面布局塌成 0（innerWidth=0、canvas 宽 0），
        // 之后 agent 截图只能得到空帧，恢复可见也要等页面重新布局。
        this.keepRenderedSize();
        view.setVisible(false);
        this.setStatus({ visible: false, pip: false, pipHidden: false });
        return;
      }
      // 钳制：不允许盖住窗口 chrome（标题栏/交通灯区），也不越出合理范围
      const win = this.hostWindow && !this.hostWindow.isDestroyed() ? this.hostWindow : null;
      if (!win) {
        // 没有可挂载的宿主窗口：不能把视图报成可见，否则渲染层会停止自愈
        this.keepRenderedSize();
        view.setVisible(false);
        this.setStatus({
          visible: false,
          pip: false,
          pipHidden: false,
          error: BrowserViewManager.HOST_UNAVAILABLE,
        });
        return;
      }
      const size = win.getContentSize();
      const winW = Number(size[0]) || 2000;
      const winH = Number(size[1]) || 1200;
      const minTop = 40; // --titlebar-h 38 + 余量
      const rect = {
        x: Math.max(0, Math.min(Math.round(b.x), Math.max(0, winW - 50))),
        y: Math.max(minTop, Math.min(Math.round(b.y), Math.max(minTop, winH - 40))),
        width: Math.max(40, Math.min(Math.round(b.width), Math.max(40, winW))),
        height: Math.max(40, Math.min(Math.round(b.height), Math.max(40, winH - minTop))),
      };
      // 面板重新打开时确保视图真的挂在窗口上：agent 后台操作会把它摘出窗口渲染，
      // 只设 bounds/visible 而不重新挂回，页面就是"加载了但看不见"。
      this.attachViewTo(win);
      if (!this.viewParentedTo(win)) {
        // attachViewTo 会吞掉窗口关闭竞态的异常；这里要给出可读原因，否则用户只看到空白
        view.setVisible(false);
        this.setStatus({
          visible: false,
          error: BrowserViewManager.VIEW_UNMOUNTED,
        });
        return;
      }
      view.setVisible(true);
      view.setBounds(rect);
      // 恢复显示时清掉上一次挂载失败的提示，但不误伤导航错误（那由 commitPage 维护）
      const mountError = this.state.error;
      const clearMountError =
        mountError === BrowserViewManager.HOST_UNAVAILABLE ||
        mountError === BrowserViewManager.VIEW_UNMOUNTED;
      this.setStatus(clearMountError ? { visible: true, error: undefined } : { visible: true });
    } catch (error) {
      this.setStatus({
        visible: false,
        error: error instanceof Error ? error.message : "设置浏览器视图区域失败",
      });
    }
  }

  /** 隐藏态也要保住真实尺寸：0×0 让页面布局塌成 0，截图只能拿到空帧 */
  private keepRenderedSize(): void {
    const view = this.view;
    if (!view) return;
    try {
      const current = view.getBounds();
      if (current.width > 1 && current.height > 1) return;
      view.setBounds(surfaceBounds(this.lastGoodBounds));
    } catch {
      // 视图可能恰好销毁，忽略
    }
  }

  /** 把视图挂进某个窗口（子类移动视图时走这里，保证归属记录与真实状态一致） */
  protected attachViewTo(win: BrowserWindow): void {
    const view = this.view;
    if (!view || win.isDestroyed()) return;
    try {
      win.contentView.addChildView(view);
      this.attachedWindow = win;
    } catch {
      // 窗口正在关闭
    }
  }

  /**
   * 视图是否真的挂在窗口的 contentView 下：区分「没挂上」与「挂了但没显示」。
   * 只有在能确定没挂上时才返回 false：拿不到 children（API 差异/异常）一律按已挂载处理，
   * 免得把「判断不了」当成「没挂上」而主动熄灭本来正常的视图。
   */
  private viewParentedTo(win: BrowserWindow | null): boolean {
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

  /** 把视图从窗口摘下（仍存活，只是不再参与该窗口的合成） */
  protected detachViewFrom(win: BrowserWindow): void {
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
   * 在「页面有帧可截」的前提下执行一次 agent 操作，结束后恢复原状。
   * 面板收起/画中画隐藏时视图是隐藏的：Chromium 不给隐藏页面出帧，capturePage 只会回空图。
   * 做法同 Antumi 的 keepAwake——把视图摘出窗口（不遮挡任何 UI）后点亮，按上次有效几何
   * 渲染，操作完再隐藏并挂回去；全程不改变渲染层看到的 status.visible。
   */
  protected async withAgentSurface<T>(run: () => Promise<T>): Promise<T> {
    const view = this.view;
    const wc = view?.webContents;
    if (!view || !wc || wc.isDestroyed()) return run();
    // 已经在屏幕上（面板可见/画中画悬浮）就不折腾视图
    if (this.state.visible || this.pipMode === "floating") return run();

    const host = this.attachedWindow;
    const throttled = wc.getBackgroundThrottling();
    try {
      if (host) this.detachViewFrom(host);
      view.setBounds(surfaceBounds(this.lastGoodBounds));
      view.setVisible(true);
      wc.setBackgroundThrottling(false);
      return await run();
    } finally {
      try {
        view.setVisible(false);
      } catch {
        // 视图可能已销毁
      }
      if (host && this.view === view && !host.isDestroyed()) {
        this.attachViewTo(host);
      }
      if (!wc.isDestroyed()) wc.setBackgroundThrottling(throttled);
      this.applyBounds();
    }
  }

  private requireWindow(): BrowserWindow {
    const win =
      this.hostWindow && !this.hostWindow.isDestroyed()
        ? this.hostWindow
        : BrowserWindow.getAllWindows()[0];
    if (!win || win.isDestroyed()) {
      throw new Error("主窗口不可用");
    }
    this.hostWindow = win;
    return win;
  }

  async ensureRunning(): Promise<BrowserStatus> {
    if (this.state.state === "running" && this.view && !this.view.webContents.isDestroyed()) {
      this.applyBounds();
      return this.getStatus();
    }
    return this.launch();
  }

  private launch(): BrowserStatus {
    this.setStatus({ state: "starting", error: undefined });
    try {
      const pip = this.pipMode === "floating" ? this.pipWindow : null;
      const win = pip && !pip.isDestroyed() ? pip : this.requireWindow();
      this.teardownView();

      if (typeof win.contentView?.addChildView !== "function") {
        throw new Error("当前 Electron 不支持 contentView.addChildView");
      }

      // 保存密码：guest preload 提交表单时上报，主进程弹窗确认后入库
      installPasswordCapture();
      const view = new WebContentsView({
        webPreferences: {
          preload: join(__dirname, "../preload/browser-guest.js"),
          // 远程页面：关掉 sandbox，避免个别环境下 guest 网络/渲染异常
          sandbox: false,
          contextIsolation: true,
          nodeIntegration: false,
          javascript: true,
          webSecurity: true,
        },
      });
      this.view = view;
      win.contentView.addChildView(view);
      this.attachedWindow = win;

      const wc = view.webContents;
      // 应用持久化设置（UA / 缩放）：新视图也要带上，重启后仍生效
      this.applyBrowserSettings(this.settings);
      const isCurrent = () => this.view === view && !wc.isDestroyed();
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
        const pip = this.pipWindow;
        this.pipWindow = null;
        this.pipMode = "off";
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
      if (!this.bounds || this.bounds.width < 2) {
        this.wantVisible = false;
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
    const win = this.pipMode === "floating" ? this.pipWindow : this.hostWindow;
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
