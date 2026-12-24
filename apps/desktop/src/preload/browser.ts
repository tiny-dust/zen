import { ipcRenderer } from "electron";

import type {
  BrowserActionResult,
  BrowserAnnotationFrame,
  BrowserAnnotationHit,
  BrowserAnnotationScroll,
  BrowserConsoleEntry,
  BrowserElementRef,
  BrowserEvalResult,
  BrowserExtractResult,
  BrowserHistoryItem,
  BrowserImportSource,
  BrowserImportSourceId,
  BrowserOpenResult,
  BrowserPerformanceMetrics,
  BrowserScreenshotResult,
  BrowserSettings,
  BrowserSnapshot,
  BrowserStatus,
  BrowserViewBounds,
  ImportedBookmark,
  PasswordImportResult,
  StoredPasswordEntry,
} from "@vela/shared";

/**
 * 内嵌浏览器按工作区（workspaceId）隔离。preload 是渲染层全部浏览器 IPC 的必经
 * 边界，在这里维护「当前工作区 scope」并附加到每次 invoke，主进程据此路由到
 * 对应工作区的浏览器服务（BrowserServiceRegistry）。
 *
 * scope 与 chat store 的 sessionWorkspaceId 同源，更新途径：
 * 1. 初始种子：localStorage 的 zen.activeWorkspace（chat store 初始化读取同一 key）；
 * 2. 渲染层确认切换后，chat.bindPanelSessions 统一更新。预读及迟到的会话 IPC 不改变活动工作区。
 */
let browserScope = seedScope();
/**
 * 是否已把本地 scope 显式同步给主进程。本地种子来自 localStorage，主进程「活动工作区」
 * 取决于上次退出时的状态：两者字符串相同**不代表已绑定**。首次同步必须真的 invoke 一次，
 * 否则后续所有 browser:* 调用带的 scope 主进程从没收到过 bind，页面就开在别的工作区
 * ——面板显示「已打开」，但当前视图里看不到内容。
 */
let scopeBound = false;
/**
 * 正在绑定中的目标 scope。同一目标共享一个 promise：并发调用只发一次
 * browser:bind-scope（bind 幂等，重复只是浪费）。
 */
let pendingBind: { scope: string; promise: Promise<void> } | null = null;
/** 最近一次绑定失败是否已 warn：同一失败只提示一次，不随每次业务调用刷屏 */
let bindFailureLogged = false;

function seedScope(): string {
  try {
    // 画中画悬浮窗顶栏（data: URL，无 localStorage 访问权）等环境抛错时回落公共区；
    // 那里的调用由主进程按悬浮窗归属路由，不依赖该值
    return localStorage.getItem("zen.activeWorkspace") || "common";
  } catch {
    return "common";
  }
}

function normalizeScope(workspaceId: string | null | undefined): string {
  return typeof workspaceId === "string" && workspaceId.trim() ? workspaceId.trim() : "common";
}

/**
 * 发起一次 browser:bind-scope。同一 target 复用飞在空中的 promise（并发调用不堆积 IPC）。
 * 失败不抛出：业务请求照常发出（不阻塞用户），但保持「未绑定」让下次调用重试，并 warn 一次。
 */
function startBind(target: string): Promise<void> {
  const promise = ipcRenderer
    .invoke("browser:bind-scope", target)
    .then(() => {
      // 绑定期间又切走了：这次成功只代表旧 scope，不能标记为已绑定
      if (browserScope === target) {
        scopeBound = true;
        bindFailureLogged = false;
      }
    })
    .catch((error: unknown) => {
      if (!bindFailureLogged) {
        bindFailureLogged = true;
        console.warn(
          `[browser] 工作区 scope 绑定失败（${target}）：本次调用照常发出，但可能落在别的工作区`,
          error,
        );
      }
    })
    .then(() => {
      if (pendingBind?.scope === target) {
        pendingBind = null;
      }
    });
  pendingBind = { scope: target, promise };
  return promise;
}

/**
 * 保证「当前 browserScope 已同步给主进程」再发业务请求：
 * - 已绑定 → 返回 null，调用方同步放行，零额外 IPC；
 * - 未绑定 → 返回绑定 promise（同一 target 并发共用，只发一次 bind）。
 *
 * 不在模块加载时自动 bind：画中画窗口种子是 common，自动绑定会劫持主窗口的 scope。
 */
function ensureScopeBound(): Promise<void> | null {
  if (scopeBound) {
    return null;
  }
  if (pendingBind?.scope === browserScope) {
    return pendingBind.promise;
  }
  return startBind(browserScope);
}

/**
 * 绑定失败时给业务结果打标：调用方（UI/Agent）能看出这次结果是在「scope 未确认」
 * 状态下取到的，页面可能开在别的工作区。对象以外的返回值（boolean/数组）只能看日志。
 */
function markScopeBindFailure<T>(result: T): T {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    return { ...(result as Record<string, unknown>), scopeBindFailed: true } as T;
  }
  return result;
}

/** 所有 browser:* IPC 的统一出口：先确保 scope 绑定，再发业务请求 */
function invokeBrowser<T>(channel: string, ...args: unknown[]): Promise<T> {
  const gate = ensureScopeBound();
  if (!gate) {
    return ipcRenderer.invoke(channel, ...args) as Promise<T>;
  }
  return gate.then(() => {
    const request = ipcRenderer.invoke(channel, ...args) as Promise<T>;
    return scopeBound ? request : request.then((result) => markScopeBindFailure(result));
  });
}

/** 会话工作区变化：更新本地 scope 并通知主进程切换活动浏览器服务（幂等） */
export function syncBrowserScope(workspaceId: string | null | undefined): void {
  const next = normalizeScope(workspaceId);
  // 已确认绑定的同一 scope 直接跳过；首次（未绑定）即使与种子相同也要通知主进程
  if (scopeBound ? next === browserScope : pendingBind?.scope === next) {
    return;
  }
  if (next !== browserScope) {
    // 换了工作区，旧绑定不再代表新 scope：业务请求要等新绑定完成再发
    scopeBound = false;
  }
  browserScope = next;
  void startBind(next);
}

export const browserApi = {
  browser: {
    /** 渲染层确认工作区后，随其余面板一起更新 scope */
    setScope(scope: string): void {
      syncBrowserScope(scope);
    },
    status(): Promise<BrowserStatus> {
      return invokeBrowser("browser:status", browserScope);
    },
    newTab(): Promise<BrowserStatus> {
      return invokeBrowser("browser:new-tab", browserScope);
    },
    selectTab(id: string): Promise<BrowserStatus> {
      return invokeBrowser("browser:select-tab", id, browserScope);
    },
    closeTab(id: string): Promise<BrowserStatus> {
      return invokeBrowser("browser:close-tab", id, browserScope);
    },
    ensureRunning(): Promise<BrowserStatus> {
      return invokeBrowser("browser:ensure-running", browserScope);
    },
    stop(): Promise<BrowserStatus> {
      return invokeBrowser("browser:stop", browserScope);
    },
    setBounds(bounds: BrowserViewBounds | null, visible?: boolean): Promise<BrowserStatus> {
      return invokeBrowser("browser:set-bounds", bounds, visible, browserScope);
    },
    setVisible(visible: boolean): Promise<BrowserStatus> {
      return invokeBrowser("browser:set-visible", visible, browserScope);
    },
    /** 弹窗遮挡：只隐藏原生视图、保留几何，关闭后原尺寸恢复 */
    setOverlaySuppressed(suppressed: boolean): Promise<BrowserStatus> {
      return invokeBrowser("browser:overlay-suppress", suppressed, browserScope);
    },
    /** 弹窗打开前抓一帧静态图，渲染层垫在弹窗下方避免空洞 */
    captureFrame(): Promise<string | null> {
      return invokeBrowser("browser:capture-frame", browserScope);
    },
    open(url: string): Promise<BrowserOpenResult> {
      return invokeBrowser("browser:open", url, browserScope);
    },
    goBack(): Promise<BrowserActionResult> {
      return invokeBrowser("browser:go-back", browserScope);
    },
    goForward(): Promise<BrowserActionResult> {
      return invokeBrowser("browser:go-forward", browserScope);
    },
    reload(ignoreCache?: boolean): Promise<BrowserActionResult> {
      return invokeBrowser("browser:reload", ignoreCache, browserScope);
    },
    openExternal(url?: string): Promise<{ ok: boolean; error?: string }> {
      return invokeBrowser("browser:open-external", url, browserScope);
    },
    /** 站点图标：主进程抓取并缓存，返回 data URL（失败为 null，UI 回退占位） */
    favicon(url: string): Promise<string | null> {
      // 非 browser:* 通道，不涉及工作区路由，无需 scope 门控
      return ipcRenderer.invoke("site:favicon", url);
    },
    focusHost(): Promise<{ ok: boolean }> {
      return invokeBrowser("browser:focus-host", browserScope);
    },
    debug(): Promise<Record<string, unknown>> {
      return invokeBrowser("browser:debug", browserScope);
    },
    snapshot(): Promise<BrowserSnapshot> {
      return invokeBrowser("browser:snapshot", browserScope);
    },
    extract(): Promise<BrowserExtractResult> {
      return invokeBrowser("browser:extract", browserScope);
    },
    click(selector: string): Promise<BrowserActionResult> {
      return invokeBrowser("browser:click", selector, browserScope);
    },
    type(
      selector: string,
      text: string,
      options?: { submit?: boolean },
    ): Promise<BrowserActionResult> {
      return invokeBrowser("browser:type", selector, text, options, browserScope);
    },
    console(limit?: number): Promise<{ entries: BrowserConsoleEntry[] }> {
      return invokeBrowser("browser:console", limit, browserScope);
    },
    performance(): Promise<BrowserPerformanceMetrics> {
      return invokeBrowser("browser:performance", browserScope);
    },
    screenshot(): Promise<BrowserScreenshotResult> {
      return invokeBrowser("browser:screenshot", browserScope);
    },
    evaluate(expression: string): Promise<BrowserEvalResult> {
      return invokeBrowser("browser:evaluate", expression, browserScope);
    },
    annotationFrame(input?: BrowserAnnotationScroll): Promise<BrowserAnnotationFrame> {
      return invokeBrowser("browser:annotation-frame", input, browserScope);
    },
    annotationHit(input: BrowserAnnotationHit): Promise<BrowserElementRef | null> {
      return invokeBrowser("browser:annotation-hit", input, browserScope);
    },
    pickStart(): Promise<{ ok: boolean; error?: string }> {
      return invokeBrowser("browser:pick-start", browserScope);
    },
    pickStop(): Promise<{ ok: boolean }> {
      return invokeBrowser("browser:pick-stop", browserScope);
    },
    getSettings(): Promise<BrowserSettings> {
      return invokeBrowser("browser:get-settings", browserScope);
    },
    setSettings(partial: Partial<BrowserSettings>): Promise<BrowserSettings> {
      return invokeBrowser("browser:set-settings", partial, browserScope);
    },
    pipEnter(): Promise<BrowserStatus> {
      return invokeBrowser("browser:pip-enter", browserScope);
    },
    pipExit(): Promise<BrowserStatus> {
      return invokeBrowser("browser:pip-exit", browserScope);
    },
    pipHide(): Promise<BrowserStatus> {
      return invokeBrowser("browser:pip-hide", browserScope);
    },
    onStatus(handler: (status: BrowserStatus) => void): () => void {
      const listener = (_event: Electron.IpcRendererEvent, status: BrowserStatus) => {
        handler(status);
      };
      ipcRenderer.on("browser:status", listener);
      return () => {
        ipcRenderer.removeListener("browser:status", listener);
      };
    },
    onElementPicked(handler: (ref: BrowserElementRef) => void): () => void {
      const listener = (_event: Electron.IpcRendererEvent, ref: BrowserElementRef) => {
        handler(ref);
      };
      ipcRenderer.on("browser:element-picked", listener);
      return () => {
        ipcRenderer.removeListener("browser:element-picked", listener);
      };
    },
    /** 本机可导入的系统浏览器（存在数据文件的才返回） */
    importSources(): Promise<BrowserImportSource[]> {
      return invokeBrowser("browser:import-sources");
    },
    importBookmarks(
      sourceId: BrowserImportSourceId,
    ): Promise<{ ok: boolean; bookmarks: ImportedBookmark[]; error?: string }> {
      return invokeBrowser("browser:import-bookmarks", sourceId);
    },
    importHistory(
      sourceId: BrowserImportSourceId,
    ): Promise<{ ok: boolean; entries: BrowserHistoryItem[]; error?: string }> {
      return invokeBrowser("browser:import-history", sourceId);
    },
    /** 导入密码：主进程弹文件框选浏览器导出的 CSV */
    importPasswordsCsv(): Promise<PasswordImportResult> {
      return invokeBrowser("browser:import-passwords-csv", browserScope);
    },
    importPasswordsFromSource(sourceId: BrowserImportSourceId): Promise<PasswordImportResult> {
      return invokeBrowser("browser:import-passwords-source", sourceId, browserScope);
    },
    listPasswords(): Promise<StoredPasswordEntry[]> {
      return invokeBrowser("browser:passwords-list", browserScope);
    },
    /** 取单条明文密码（复制按钮触发） */
    revealPassword(id: string): Promise<string | null> {
      return invokeBrowser("browser:passwords-reveal", id, browserScope);
    },
    fillPassword(id: string): Promise<BrowserActionResult & { filled?: boolean }> {
      return invokeBrowser("browser:passwords-fill", id, browserScope);
    },
    removePassword(id: string): Promise<boolean> {
      return invokeBrowser("browser:passwords-remove", id, browserScope);
    },
    clearPasswords(): Promise<boolean> {
      return invokeBrowser("browser:passwords-clear", browserScope);
    },
  },
};
