import { BrowserWindow, ipcMain } from "electron";
import { readFile } from "node:fs/promises";

import { DEFAULT_BROWSER_SETTINGS } from "@vela/shared";
import type {
  BrowserActionResult,
  BrowserAnnotationFrame,
  BrowserAnnotationHit,
  BrowserAnnotationScroll,
  BrowserAgentBridge,
  BrowserElementRef,
  BrowserEvalResult,
  BrowserExtractResult,
  BrowserImportSourceId,
  BrowserOpenResult,
  BrowserPerformanceMetrics,
  BrowserScreenshotResult,
  BrowserSettings,
  BrowserSnapshot,
  BrowserStatus,
  BrowserViewBounds,
  PasswordImportResult,
} from "@vela/shared";
import {
  getBrowserRegistry,
  reportScopeBinding,
  setupBrowserRegistry,
  type BrowserService,
  type BrowserServiceRegistry,
} from "./service";
import { isMainHostWindow } from "./host-window";
import { resolveElementSourceFiles } from "./element-source";
import { importBookmarks, importHistory, listImportSources, parsePasswordCsv } from "./import";
import { importNativePasswords } from "./native-passwords";
import {
  autofillPreference,
  clearPasswords,
  listStoredPasswords,
  removePassword,
  revealPassword,
  setAutofillPreference,
  upsertPasswords,
} from "./passwords";
import { showOpenDialogSafe } from "../dialog-safe";
import { loadBrowserSettings, saveBrowserSettings } from "../zen-dir";
import { getWorkspace } from "../workspace-db";

export function registerBrowserIpc(
  broadcast: (channel: string, payload: unknown) => void,
): BrowserAgentBridge {
  /**
   * 每次操作都取「当前」注册表，不在闭包里长期持有引用：
   * 渲染层崩溃恢复会 shutdownBrowserService() 销毁旧注册表并懒建新实例，
   * 抓住旧引用会让 IPC 去查已 dispose 的实例（agent 在新实例开页面 → UI 查旧实例空状态
   *  → 「提示已打开但看不到内容」）。
   */
  const registry = (): BrowserServiceRegistry => getBrowserRegistry();

  /** 服务状态 + 注册表级诊断（activeScope / 非活动工作区标注 other-workspace） */
  const statusOf = (service: BrowserService): BrowserStatus => registry().statusFor(service.scope);

  const currentScope = (scope: string) => scope === registry().currentScope();
  const workspaceSettings = (scope: string, settings: BrowserSettings): BrowserSettings => ({
    ...settings,
    autoFillPasswords: autofillPreference(scope, settings.autoFillPasswords),
  });

  // 注册只做一次性配置，并在新注册表创建时重放（否则恢复后的实例没有 sink / 解析器 / 设置）
  setupBrowserRegistry((target) => {
    // 元素源码解析：拾取后按 sourceHints 在对应工作区根目录做源码检索，
    // 命中文件回填 sourceFiles（公共区 scope 无工作区 → 返回 null，按原 ref 广播）
    target.setElementSourceResolver(async (scope, ref) => {
      const root = getWorkspace(scope)?.path;
      if (!root || !ref.sourceHints?.length) {
        return null;
      }
      const files = await resolveElementSourceFiles(ref.sourceHints, root);
      if (!files.length) {
        return null;
      }
      return { ...ref, sourceFiles: files };
    });

    // 事件门控转发（registry 内按 active scope 过滤）：其它工作区（后台 agent 等）
    // 的导航不更新渲染层 store，也就不会在无关会话里改地址栏/历史、强开浏览器面板。
    // try-catch：渲染帧销毁瞬间（render-process-gone → dispose 链）webContents.send
    // 会抛 Render frame was disposed，事件转发失败不应中断 dispose
    target.setSinks(
      (status) => {
        try {
          broadcast("browser:status", status);
        } catch {
          // ignore
        }
      },
      (ref: BrowserElementRef) => {
        try {
          broadcast("browser:element-picked", ref);
        } catch {
          // ignore
        }
      },
    );

    // 全局浏览器设置（UA/缩放/画中画几何，~/.zen/config.json）：每次新实例按磁盘现状重放，
    // 恢复后不会丢设置（用户在恢复前改过的值也一并生效）
    // 启动时先关闭自动填充，直到拿到对应工作区的选择。
    target.applySettings({ ...DEFAULT_BROWSER_SETTINGS, autoFillPasswords: false });
    void loadBrowserSettings()
      .then((settings) => target.applySettings(settings, workspaceSettings))
      .catch(() => undefined);
  });

  /**
   * 调用方服务解析（多工作区路由）：
   * 1. 画中画悬浮窗（顶栏按钮）发出的调用 → 按悬浮窗归属的服务路由；
   * 2. 其余按 preload 附带的 workspace scope 路由（缺省回落当前工作区）。
   */
  function serviceFor(event: Electron.IpcMainInvokeEvent, scope?: unknown): BrowserService {
    const active = registry();
    const owner = active.serviceOwningPipWindow(BrowserWindow.fromWebContents(event.sender));
    if (owner) {
      return owner;
    }
    return active.forScope(scope);
  }

  /** 把服务挂到发送方所在窗口（画中画悬浮窗发出的调用不重挂 host） */
  function attachHost(event: Electron.IpcMainInvokeEvent, service: BrowserService): void {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !registry().serviceOwningPipWindow(win)) {
      service.attachToWindow(win);
    }
  }

  // 工作区切换：preload 在会话切换（session.create/open/setWorkspace）与右栏面板
  // watch 时推送；主进程隐藏旧工作区视图、切换事件门控的活动 scope。
  // 幂等：preload 首次同步即使 scope 与本地种子相同也会推一次（确认真正绑定）
  ipcMain.handle("browser:bind-scope", (event, scope: string): BrowserStatus => {
    const active = registry();
    const senderWindow = BrowserWindow.fromWebContents(event.sender);
    // 画中画悬浮窗的 preload 种子 scope 是 common：它不该改写主窗口的活动工作区，
    // 顶栏按钮的调用本来就按悬浮窗归属路由（否则点一次「返回面板」就把浏览器绑到公共区）
    if (active.serviceOwningPipWindow(senderWindow)) {
      return active.statusFor(active.currentScope());
    }
    const previous = active.currentScope();
    const service = active.bindScope(scope);
    // 采集 activeKey 变更：只记工作区 key 与 sender 是否主窗口，不带 token / 会话内容
    reportScopeBinding(
      previous,
      service.scope,
      isMainHostWindow(BrowserWindow.fromWebContents(event.sender)),
    );
    return active.statusFor(service.scope);
  });

  ipcMain.handle("browser:status", (_event, scope?: string): BrowserStatus => {
    return registry().statusFor(scope);
  });

  function updateTab(event: Electron.IpcMainInvokeEvent, scope: string, change: () => BrowserService) {
    const active = registry();
    if (scope !== active.currentScope()) return active.statusFor(scope);
    const tab = change();
    attachHost(event, tab);
    return active.statusFor(scope);
  }

  ipcMain.handle("browser:new-tab", (event, scope: string) =>
    updateTab(event, scope, () => registry().newTab(scope)));
  ipcMain.handle("browser:select-tab", (event, id: string, scope: string) =>
    updateTab(event, scope, () => registry().selectTab(scope, id)));
  ipcMain.handle("browser:close-tab", (event, id: string, scope: string) =>
    updateTab(event, scope, () => registry().closeTab(scope, id)));

  ipcMain.handle("browser:ensure-running", async (event, scope?: string): Promise<BrowserStatus> => {
    const service = serviceFor(event, scope);
    attachHost(event, service);
    await service.ensureRunning();
    return statusOf(service);
  });

  ipcMain.handle("browser:stop", async (_event, scope?: string): Promise<BrowserStatus> => {
    const active = registry();
    const service = active.forScope(scope);
    const status = service.getStatus();
    active.dropScope(scope);
    // 服务已销毁：诊断字段按「无页面」如实收口，不再查已 drop 的实例
    return {
      ...status,
      activeScope: active.currentScope(),
      pageAlive: false,
      attached: false,
      hiddenReason: null,
    };
  });

  ipcMain.handle(
    "browser:set-bounds",
    async (event, bounds: BrowserViewBounds | null, visible?: boolean, scope?: string) => {
      const service = serviceFor(event, scope);
      if (service.scope !== registry().currentScope()) return statusOf(service);
      // 与 open/snapshot 一致先挂宿主窗口：否则 hostWindow 为空时只 setVisible 不 addChildView，
      // 视图没挂在窗口上 → status.visible=true 但窗口里看不到（面板推 bounds 也无法自愈）
      attachHost(event, service);
      if (bounds && typeof bounds.x === "number") {
        service.setBounds(bounds);
      }
      if (typeof visible === "boolean") {
        service.setVisible(visible);
      } else if (bounds) {
        service.setVisible(true);
      }
      return statusOf(service);
    },
  );

  ipcMain.handle(
    "browser:overlay-suppress",
    async (event, suppressed: boolean, scope?: string) => {
      const service = serviceFor(event, scope);
      if (service.scope !== registry().currentScope()) return statusOf(service);
      attachHost(event, service);
      service.setOverlaySuppressed(Boolean(suppressed));
      return statusOf(service);
    },
  );

  ipcMain.handle("browser:capture-frame", async (event, scope?: string): Promise<string | null> => {
    const service = serviceFor(event, scope);
    attachHost(event, service);
    return service.captureFrameDataUrl();
  });

  ipcMain.handle(
    "browser:set-visible",
    async (event, visible: boolean, scope?: string) => {
      const service = serviceFor(event, scope);
      if (service.scope !== registry().currentScope()) return statusOf(service);
      attachHost(event, service);
      service.setVisible(Boolean(visible));
      return statusOf(service);
    },
  );

  ipcMain.handle("browser:open", async (event, url: string, scope?: string): Promise<BrowserOpenResult> => {
    const service = serviceFor(event, scope);
    attachHost(event, service);
    return service.open(url);
  });

  ipcMain.handle("browser:go-back", async (_event, scope?: string) =>
    registry().forScope(scope).goBack(),
  );
  ipcMain.handle("browser:go-forward", async (_event, scope?: string) =>
    registry().forScope(scope).goForward(),
  );
  ipcMain.handle("browser:reload", async (_event, ignoreCache?: boolean, scope?: string) =>
    registry().forScope(scope).reload(Boolean(ignoreCache)),
  );
  ipcMain.handle("browser:open-external", async (_event, url?: string, scope?: string) =>
    registry().forScope(scope).openInSystemBrowser(url),
  );
  ipcMain.handle("browser:focus-host", async (_event, scope?: string) =>
    registry().forScope(scope).focusHost(),
  );
  ipcMain.handle("browser:debug", async (_event, scope?: string) =>
    registry().forScope(scope).debugInfo(),
  );

  ipcMain.handle("browser:snapshot", async (event, scope?: string): Promise<BrowserSnapshot> => {
    const service = serviceFor(event, scope);
    attachHost(event, service);
    return service.snapshot();
  });

  ipcMain.handle("browser:extract", async (event, scope?: string): Promise<BrowserExtractResult> => {
    const service = serviceFor(event, scope);
    attachHost(event, service);
    return service.extract();
  });

  ipcMain.handle(
    "browser:click",
    async (_event, selector: string, scope?: string): Promise<BrowserActionResult> => {
      return registry().forScope(scope).click(selector);
    },
  );

  ipcMain.handle(
    "browser:type",
    async (
      _event,
      selector: string,
      text: string,
      options?: { submit?: boolean },
      scope?: string,
    ): Promise<BrowserActionResult> => {
      return registry().forScope(scope).type(selector, text, options);
    },
  );

  ipcMain.handle("browser:console", async (_event, limit?: number, scope?: string) => {
    return registry().forScope(scope).console(limit);
  });

  ipcMain.handle("browser:performance", async (_event, scope?: string): Promise<BrowserPerformanceMetrics> => {
    return registry().forScope(scope).performance();
  });

  ipcMain.handle("browser:screenshot", async (_event, scope?: string): Promise<BrowserScreenshotResult> => {
    return registry().forScope(scope).screenshot();
  });

  ipcMain.handle(
    "browser:evaluate",
    async (_event, expression: string, scope?: string): Promise<BrowserEvalResult> => {
      return registry().forScope(scope).evaluate(expression);
    },
  );

  // 批注画面与命中结果只交给主窗口顶层，不允许页面、画中画或后台工作区读取。
  function annotationTab(event: Electron.IpcMainInvokeEvent, scope: string) {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!isMainHostWindow(win) || win?.webContents !== event.sender ||
        event.senderFrame !== event.sender.mainFrame || !currentScope(scope)) {
      throw new Error("标注窗口或工作区已切换");
    }
    return registry().forScope(scope);
  }
  ipcMain.handle("browser:annotation-frame", async (
    event, input: BrowserAnnotationScroll | undefined, scope: string,
  ): Promise<BrowserAnnotationFrame> => {
    const service = annotationTab(event, scope);
    const frame = await service.annotationFrame(input);
    if (service !== annotationTab(event, scope)) throw new Error("标注标签页已切换");
    return frame;
  });
  ipcMain.handle("browser:annotation-hit", async (
    event, input: BrowserAnnotationHit, scope: string,
  ): Promise<BrowserElementRef | null> => {
    const service = annotationTab(event, scope);
    const ref = await service.annotationHit(input);
    if (!ref || service !== annotationTab(event, scope)) return null;
    return input.preview ? ref : registry().resolvePick(scope, ref);
  });

  ipcMain.handle("browser:pick-start", async (event, scope?: string) => {
    const service = serviceFor(event, scope);
    attachHost(event, service);
    return service.startElementPick();
  });
  ipcMain.handle("browser:pick-stop", async (_event, scope?: string) =>
    registry().forScope(scope).stopElementPick(),
  );

  // ===== 浏览器设置（UA / 缩放，全局共享）与画中画 =====
  ipcMain.handle("browser:get-settings", async (_event, scope = "common") => {
    const settings = await loadBrowserSettings();
    return currentScope(scope) ? workspaceSettings(scope, settings) : settings;
  });

  ipcMain.handle("browser:set-settings", async (_event, partial: Partial<BrowserSettings>, scope = "common") => {
    if (!currentScope(scope) || !partial || typeof partial !== "object") {
      return loadBrowserSettings();
    }
    // 只接受合法字段，缩放钳制到 50–300%
    const patch: Partial<BrowserSettings> = {};
    if (typeof partial.userAgent === "string") patch.userAgent = partial.userAgent;
    if (typeof partial.zoomPercent === "number") {
      patch.zoomPercent = Math.min(300, Math.max(50, Math.round(partial.zoomPercent)));
    }
    if (typeof partial.autoFillPasswords === "boolean") {
      setAutofillPreference(scope, partial.autoFillPasswords);
    }
    const next = await (Object.keys(patch).length ? saveBrowserSettings(patch) : loadBrowserSettings());
    registry().applySettings(next, workspaceSettings);
    return currentScope(scope) ? workspaceSettings(scope, next) : next;
  });

  ipcMain.handle("browser:pip-enter", async (event, scope?: string) => {
    const service = serviceFor(event, scope);
    await service.enterPip();
    return statusOf(service);
  });
  ipcMain.handle("browser:pip-exit", async (event, scope?: string) => {
    const service = serviceFor(event, scope);
    await service.exitPip();
    return statusOf(service);
  });
  ipcMain.handle("browser:pip-hide", async (event, scope?: string) => {
    const service = serviceFor(event, scope);
    await service.hidePip();
    return statusOf(service);
  });

  // ===== 从系统浏览器导入书签 / 历史 / 密码 =====
  ipcMain.handle("browser:import-sources", () => listImportSources());

  ipcMain.handle("browser:import-bookmarks", (_event, sourceId: BrowserImportSourceId) =>
    importBookmarks(sourceId),
  );

  ipcMain.handle("browser:import-history", (_event, sourceId: BrowserImportSourceId) =>
    importHistory(sourceId),
  );

  const canceled = { ok: true, canceled: true } satisfies PasswordImportResult;
  ipcMain.handle("browser:import-passwords-source", async (_event, sourceId: BrowserImportSourceId, scope = "common") => {
    if (!currentScope(scope)) return canceled;
    const result = await importNativePasswords(sourceId);
    if (!currentScope(scope)) return canceled;
    if (!result.ok) {
      return { ok: false, error: result.error, skipped: result.skipped } satisfies PasswordImportResult;
    }
    const saved = await upsertPasswords(result.rows, scope);
    return {
      ok: true,
      imported: saved.imported,
      skipped: result.skipped + saved.skipped,
    } satisfies PasswordImportResult;
  });

  // 密码：只支持浏览器导出的 CSV（Chrome/Edge：设置 → 密码 → 导出）
  ipcMain.handle("browser:import-passwords-csv", async (event, scope = "common") => {
    if (!currentScope(scope)) return canceled;
    const parent = BrowserWindow.fromWebContents(event.sender);
    const picked = await showOpenDialogSafe(parent, {
      title: "选择浏览器导出的密码 CSV",
      properties: ["openFile"],
      filters: [{ name: "CSV", extensions: ["csv"] }],
    });
    const file = picked.filePaths[0];
    if (picked.canceled || !file || !currentScope(scope)) {
      return { ok: true, canceled: true } satisfies PasswordImportResult;
    }
    try {
      const text = await readFile(file, "utf8");
      if (!currentScope(scope)) return canceled;
      const parsed = parsePasswordCsv(text);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error ?? "CSV 解析失败", skipped: parsed.skipped };
      }
      const { imported, skipped } = await upsertPasswords(parsed.rows, scope);
      return {
        ok: true,
        imported,
        skipped: skipped + parsed.skipped,
      } satisfies PasswordImportResult;
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      } satisfies PasswordImportResult;
    }
  });

  ipcMain.handle("browser:passwords-list", (_event, scope = "common") =>
    currentScope(scope) ? listStoredPasswords(scope) : [],
  );
  ipcMain.handle("browser:passwords-reveal", async (_event, id: string, scope = "common") => {
    if (!currentScope(scope)) return null;
    const password = await revealPassword(id, scope);
    return currentScope(scope) ? password : null;
  });
  ipcMain.handle("browser:passwords-fill", (event, id: string, scope = "common") => {
    if (!currentScope(scope)) return { ok: false };
    const service = serviceFor(event, scope);
    return service.scope === scope ? service.fillPassword(id) : { ok: false };
  });
  ipcMain.handle("browser:passwords-remove", (_event, id: string, scope = "common") =>
    currentScope(scope) && removePassword(id, scope),
  );
  ipcMain.handle("browser:passwords-clear", (_event, scope = "common") => {
    if (!currentScope(scope)) return false;
    clearPasswords(scope);
    return true;
  });

  // 返回的 agent 桥按需解析当前活动服务：捕获具体实例会在崩溃恢复后指向已 dispose 的服务
  return {
    status: () => registry().active().status(),
    ensureRunning: () => registry().active().ensureRunning(),
    open: (url) => registry().active().open(url),
    snapshot: () => registry().active().snapshot(),
    extract: () => registry().active().extract(),
    click: (selector) => registry().active().click(selector),
    type: (selector, text, options) => registry().active().type(selector, text, options),
    console: (limit) => registry().active().console(limit),
    performance: () => registry().active().performance(),
    screenshot: () => registry().active().screenshot(),
    evaluate: (expression) => registry().active().evaluate(expression),
  } satisfies BrowserAgentBridge;
}
