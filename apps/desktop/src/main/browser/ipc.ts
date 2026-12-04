import { BrowserWindow, ipcMain } from "electron";
import { readFile } from "node:fs/promises";

import type {
  BrowserActionResult,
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
} from "@zen/shared";
import { getBrowserRegistry, type BrowserService } from "./service";
import { resolveElementSourceFiles } from "./element-source";
import { importBookmarks, importHistory, listImportSources, parsePasswordCsv } from "./import";
import { importNativePasswords } from "./native-passwords";
import {
  clearPasswords,
  listStoredPasswords,
  removePassword,
  revealPassword,
  upsertPasswords,
} from "./passwords";
import { showOpenDialogSafe } from "../dialog-safe";
import { loadBrowserSettings, saveBrowserSettings } from "../zen-dir";
import { getWorkspace } from "../workspace-db";

export function registerBrowserIpc(
  broadcast: (channel: string, payload: unknown) => void,
): BrowserAgentBridge {
  const registry = getBrowserRegistry();

  // 元素源码解析：拾取后按 sourceHints 在对应工作区根目录做源码检索，
  // 命中文件回填 sourceFiles（公共区 scope 无工作区 → 返回 null，按原 ref 广播）
  registry.setElementSourceResolver(async (scope, ref) => {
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

  // 全局浏览器设置（UA/缩放/画中画几何，~/.zen/config.json）载入后对所有工作区服务生效
  void loadBrowserSettings()
    .then((settings) => registry.applySettings(settings))
    .catch(() => undefined);

  // 事件门控转发（registry 内按 active scope 过滤）：其它工作区（后台 agent 等）
  // 的导航不更新渲染层 store，也就不会在无关会话里改地址栏/历史、强开浏览器面板。
  // try-catch：渲染帧销毁瞬间（render-process-gone → dispose 链）webContents.send
  // 会抛 Render frame was disposed，事件转发失败不应中断 dispose
  registry.setSinks(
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

  /**
   * 调用方服务解析（多工作区路由）：
   * 1. 画中画悬浮窗（顶栏按钮）发出的调用 → 按悬浮窗归属的服务路由；
   * 2. 其余按 preload 附带的 workspace scope 路由（缺省回落当前工作区）。
   */
  function serviceFor(event: Electron.IpcMainInvokeEvent, scope?: unknown): BrowserService {
    const owner = registry.serviceOwningPipWindow(BrowserWindow.fromWebContents(event.sender));
    if (owner) {
      return owner;
    }
    return registry.forScope(scope);
  }

  /** 把服务挂到发送方所在窗口（画中画悬浮窗发出的调用不重挂 host） */
  function attachHost(event: Electron.IpcMainInvokeEvent, service: BrowserService): void {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !registry.serviceOwningPipWindow(win)) {
      service.attachToWindow(win);
    }
  }

  // 工作区切换：preload 在会话切换（session.create/open/setWorkspace）与右栏面板
  // watch 时推送；主进程隐藏旧工作区视图、切换事件门控的活动 scope
  ipcMain.handle("browser:bind-scope", (_event, scope: string): BrowserStatus => {
    return registry.bindScope(scope).getStatus();
  });

  ipcMain.handle("browser:status", (_event, scope?: string): BrowserStatus => {
    return registry.forScope(scope).getStatus();
  });

  ipcMain.handle("browser:ensure-running", async (event, scope?: string): Promise<BrowserStatus> => {
    const service = serviceFor(event, scope);
    attachHost(event, service);
    return service.ensureRunning();
  });

  ipcMain.handle("browser:stop", async (_event, scope?: string): Promise<BrowserStatus> => {
    const service = registry.forScope(scope);
    registry.dropScope(scope);
    return service.getStatus();
  });

  ipcMain.handle(
    "browser:set-bounds",
    async (event, bounds: BrowserViewBounds | null, visible?: boolean, scope?: string) => {
      const service = serviceFor(event, scope);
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
      return service.getStatus();
    },
  );

  ipcMain.handle(
    "browser:set-visible",
    async (event, visible: boolean, scope?: string) => {
      const service = serviceFor(event, scope);
      attachHost(event, service);
      service.setVisible(Boolean(visible));
      return service.getStatus();
    },
  );

  ipcMain.handle("browser:open", async (event, url: string, scope?: string): Promise<BrowserOpenResult> => {
    const service = serviceFor(event, scope);
    attachHost(event, service);
    return service.open(url);
  });

  ipcMain.handle("browser:go-back", async (_event, scope?: string) =>
    registry.forScope(scope).goBack(),
  );
  ipcMain.handle("browser:go-forward", async (_event, scope?: string) =>
    registry.forScope(scope).goForward(),
  );
  ipcMain.handle("browser:reload", async (_event, ignoreCache?: boolean, scope?: string) =>
    registry.forScope(scope).reload(Boolean(ignoreCache)),
  );
  ipcMain.handle("browser:open-external", async (_event, url?: string, scope?: string) =>
    registry.forScope(scope).openInSystemBrowser(url),
  );
  ipcMain.handle("browser:focus-host", async (_event, scope?: string) =>
    registry.forScope(scope).focusHost(),
  );
  ipcMain.handle("browser:debug", async (_event, scope?: string) =>
    registry.forScope(scope).debugInfo(),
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
      return registry.forScope(scope).click(selector);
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
      return registry.forScope(scope).type(selector, text, options);
    },
  );

  ipcMain.handle("browser:console", async (_event, limit?: number, scope?: string) => {
    return registry.forScope(scope).console(limit);
  });

  ipcMain.handle("browser:performance", async (_event, scope?: string): Promise<BrowserPerformanceMetrics> => {
    return registry.forScope(scope).performance();
  });

  ipcMain.handle("browser:screenshot", async (_event, scope?: string): Promise<BrowserScreenshotResult> => {
    return registry.forScope(scope).screenshot();
  });

  ipcMain.handle(
    "browser:evaluate",
    async (_event, expression: string, scope?: string): Promise<BrowserEvalResult> => {
      return registry.forScope(scope).evaluate(expression);
    },
  );

  ipcMain.handle("browser:pick-start", async (event, scope?: string) => {
    const service = serviceFor(event, scope);
    attachHost(event, service);
    return service.startElementPick();
  });
  ipcMain.handle("browser:pick-stop", async (_event, scope?: string) =>
    registry.forScope(scope).stopElementPick(),
  );

  // ===== 浏览器设置（UA / 缩放，全局共享）与画中画 =====
  ipcMain.handle("browser:get-settings", async () => loadBrowserSettings());

  ipcMain.handle("browser:set-settings", async (_event, partial: Partial<BrowserSettings>) => {
    if (!partial || typeof partial !== "object") {
      return loadBrowserSettings();
    }
    // 只接受合法字段，缩放钳制到 50–300%
    const patch: Partial<BrowserSettings> = {};
    if (typeof partial.userAgent === "string") patch.userAgent = partial.userAgent;
    if (typeof partial.zoomPercent === "number") {
      patch.zoomPercent = Math.min(300, Math.max(50, Math.round(partial.zoomPercent)));
    }
    if (typeof partial.autoFillPasswords === "boolean") {
      patch.autoFillPasswords = partial.autoFillPasswords;
    }
    const next = await saveBrowserSettings(patch);
    registry.applySettings(next);
    return next;
  });

  ipcMain.handle("browser:pip-enter", async (_event, scope?: string) =>
    registry.forScope(scope).enterPip(),
  );
  ipcMain.handle("browser:pip-exit", async (event, scope?: string) =>
    serviceFor(event, scope).exitPip(),
  );
  ipcMain.handle("browser:pip-hide", async (event, scope?: string) =>
    serviceFor(event, scope).hidePip(),
  );

  // ===== 从系统浏览器导入书签 / 历史 / 密码 =====
  ipcMain.handle("browser:import-sources", () => listImportSources());

  ipcMain.handle("browser:import-bookmarks", (_event, sourceId: BrowserImportSourceId) =>
    importBookmarks(sourceId),
  );

  ipcMain.handle("browser:import-history", (_event, sourceId: BrowserImportSourceId) =>
    importHistory(sourceId),
  );

  ipcMain.handle("browser:import-passwords-source", async (_event, sourceId: BrowserImportSourceId) => {
    const result = await importNativePasswords(sourceId);
    if (!result.ok) {
      return { ok: false, error: result.error, skipped: result.skipped } satisfies PasswordImportResult;
    }
    const saved = await upsertPasswords(result.rows);
    return {
      ok: true,
      imported: saved.imported,
      skipped: result.skipped + saved.skipped,
    } satisfies PasswordImportResult;
  });

  // 密码：只支持浏览器导出的 CSV（Chrome/Edge：设置 → 密码 → 导出）
  ipcMain.handle("browser:import-passwords-csv", async (event) => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const picked = await showOpenDialogSafe(parent, {
      title: "选择浏览器导出的密码 CSV",
      properties: ["openFile"],
      filters: [{ name: "CSV", extensions: ["csv"] }],
    });
    const file = picked.filePaths[0];
    if (picked.canceled || !file) {
      return { ok: true, canceled: true } satisfies PasswordImportResult;
    }
    try {
      const text = await readFile(file, "utf8");
      const parsed = parsePasswordCsv(text);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error ?? "CSV 解析失败", skipped: parsed.skipped };
      }
      const { imported, skipped } = await upsertPasswords(parsed.rows);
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

  ipcMain.handle("browser:passwords-list", () => listStoredPasswords());
  ipcMain.handle("browser:passwords-reveal", (_event, id: string) => revealPassword(id));
  ipcMain.handle("browser:passwords-fill", (event, id: string, scope?: string) =>
    serviceFor(event, scope).fillPassword(id),
  );
  ipcMain.handle("browser:passwords-remove", (_event, id: string) => removePassword(id));
  ipcMain.handle("browser:passwords-clear", () => {
    clearPasswords();
    return true;
  });

  return registry.active();
}
