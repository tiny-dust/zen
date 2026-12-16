import { existsSync } from "node:fs";
import { join } from "node:path";

import { app, BrowserWindow, ipcMain } from "electron";
import electronUpdater from "electron-updater";

import { loadAppSettings } from "./user-ipc";
import { currentLocale, mainT } from "./i18n";
import type { MainLocale } from "./i18n";
import { updaterBlockReason } from "./updater-runtime";

import type { UpdateStatusInfo } from "@vela/shared";

const { autoUpdater } = electronUpdater;

/** 当前已设置的更新源；变化时重新 setFeedURL */
let activeFeedUrl = "";

/** 错误文案用的语言快照：check/download 时刷新（autoUpdater error 回调无法 await） */
let localeSnapshot: MainLocale = "zh-CN";

function broadcast(status: UpdateStatusInfo) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("update:status", status);
    }
  }
}

function releaseNotesText(notes: unknown): string | null {
  if (typeof notes === "string") {
    return notes;
  }
  if (Array.isArray(notes)) {
    return notes
      .map((item) => (typeof item === "string" ? item : (item as { note?: string }).note ?? ""))
      .filter(Boolean)
      .join("\n");
  }
  return null;
}

/** Squirrel.Mac 签名校验失败：ad-hoc 旧包的 DR 钉在旧构建 cdhash 上，重装一次即可恢复 */
function friendlyUpdateError(message: string, locale: MainLocale = localeSnapshot): string {
  if (/did not pass validation|code failed to satisfy/i.test(message)) {
    return mainT(locale, "update.signatureError", { message });
  }
  return message;
}

/**
 * 当前进程能否安全调用 electron-updater。
 * 品牌化 dev 包的 app.isPackaged 不可靠，必须同时确认打包布局与 app-update.yml，
 * 否则 electron-updater 会在下载/检查时直接 ENOENT 读取 app-update.yml。
 */
function currentUpdaterBlockReason(): "dev" | "missing-config" | null {
  return updaterBlockReason({
    rendererUrl: process.env.ELECTRON_RENDERER_URL,
    appPath: app.getAppPath(),
    updateConfigExists: existsSync(join(process.resourcesPath, "app-update.yml")),
  });
}

async function blockedUpdaterError(
  reason: "dev" | "missing-config",
  devKey: "update.devMode" | "update.devModeCheck",
): Promise<string> {
  const locale = await currentLocale();
  localeSnapshot = locale;
  if (reason === "missing-config") {
    return mainT(locale, "update.configMissing");
  }
  return mainT(locale, devKey);
}

function wireAutoUpdaterEvents(): void {
  autoUpdater.on("checking-for-update", () => {
    broadcast({ phase: "checking" });
  });
  autoUpdater.on("update-available", (info) => {
    broadcast({
      phase: "available",
      version: info.version,
      releaseNotes: releaseNotesText(info.releaseNotes),
    });
  });
  autoUpdater.on("update-not-available", () => {
    broadcast({ phase: "not-available" });
  });
  autoUpdater.on("download-progress", (progress) => {
    broadcast({ phase: "downloading", percent: Math.round(progress.percent) });
  });
  autoUpdater.on("update-downloaded", (info) => {
    broadcast({
      phase: "downloaded",
      version: info.version,
      releaseNotes: releaseNotesText(info.releaseNotes),
    });
  });
  autoUpdater.on("error", (error) => {
    broadcast({
      phase: "error",
      message: friendlyUpdateError(error instanceof Error ? error.message : String(error)),
    });
  });
}

export function registerUpdaterIpc(): void {
  // 手动确认下载；下载完成后退出时自动安装，也可在 UI 里立即安装
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  wireAutoUpdaterEvents();

  ipcMain.handle("update:check", async (): Promise<{ ok: boolean; error?: string }> => {
    const blocked = currentUpdaterBlockReason();
    if (blocked) {
      return { ok: false, error: await blockedUpdaterError(blocked, "update.devModeCheck") };
    }
    const settings = await loadAppSettings();
    localeSnapshot = settings.locale === "en-US" ? "en-US" : "zh-CN";
    const url = settings.updateFeedUrl?.trim();
    if (!url) {
      return { ok: false, error: mainT(localeSnapshot, "update.noFeedUrl") };
    }
    if (url !== activeFeedUrl) {
      autoUpdater.setFeedURL({ provider: "generic", url });
      activeFeedUrl = url;
    }
    try {
      await autoUpdater.checkForUpdates();
      return { ok: true };
    } catch (error) {
      const message = friendlyUpdateError(
        error instanceof Error ? error.message : mainT(localeSnapshot, "update.checkFailed"),
        localeSnapshot,
      );
      broadcast({ phase: "error", message });
      return { ok: false, error: message };
    }
  });

  ipcMain.handle(
    "update:download",
    async (): Promise<{ ok: boolean; error?: string }> => {
      const blocked = currentUpdaterBlockReason();
      if (blocked) {
        return { ok: false, error: await blockedUpdaterError(blocked, "update.devMode") };
      }
      try {
        await autoUpdater.downloadUpdate();
        return { ok: true };
      } catch (error) {
        const locale = await currentLocale();
        localeSnapshot = locale;
        const message = friendlyUpdateError(
          error instanceof Error ? error.message : mainT(locale, "update.downloadFailed"),
          locale,
        );
        broadcast({ phase: "error", message });
        return { ok: false, error: message };
      }
    },
  );

  ipcMain.handle("update:install", () => {
    // 退出并安装已下载的更新；未下载完成时由渲染层控制不触发
    if (currentUpdaterBlockReason()) {
      return;
    }
    autoUpdater.quitAndInstall();
  });
}
