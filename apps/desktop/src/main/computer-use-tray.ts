import { app, Menu, nativeImage, Tray } from "electron";

import type { ComputerUseState } from "@vela/shared";
import type { MainLocale } from "./i18n";

export interface ComputerUseTrayActions {
  onStop(id: string): unknown;
  onStopAll(): unknown;
  onOpenSession(sessionId: string): unknown;
  onOpen(): unknown;
  onQuit(): unknown;
}

export interface ComputerUseTrayOptions extends ComputerUseTrayActions {
  locale?: MainLocale;
  onError?(error: unknown): void;
}

const labels = {
  "zh-CN": {
    idle: "未在控制任何应用", disabled: "桌面控制已关闭", running: "运行中", stopping: "正在停止",
    stop: (name: string) => `停止使用 ${name}`, stopAll: "停止全部桌面控制",
    open: "打开 Vela", quit: "退出 Vela", desktop: "桌面", active: "控制中",
  },
  "en-US": {
    idle: "Not controlling any app", disabled: "Computer Use is turned off", running: "Running", stopping: "Stopping",
    stop: (name: string) => `Stop using ${name}`, stopAll: "Stop all computer use",
    open: "Open Vela", quit: "Quit Vela", desktop: "Desktop", active: "Controlling",
  },
};

function menuText(value: string, max = 80): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

/** Pure menu model; control ids belong to a run, while task links belong to a chat. */
export function buildComputerUseTrayMenu(
  state: ComputerUseState,
  actions: ComputerUseTrayActions,
  locale: MainLocale = "zh-CN",
): Electron.MenuItemConstructorOptions[] {
  const text = labels[locale];
  const controls: Electron.MenuItemConstructorOptions[] = state.sessions.map(session => {
    const name = menuText(session.app?.name || text.desktop, 48);
    return session.phase === "stopping"
      ? { label: `${text.stopping} ${name}…`, enabled: false }
      : { label: text.stop(name), click: () => { actions.onStop(session.id); } };
  });
  if (!controls.length) controls.push({ label: state.enabled ? text.idle : text.disabled, enabled: false });
  else controls.push({ type: "separator" }, { label: text.stopAll, click: () => { actions.onStopAll(); } });
  if (state.lastError) controls.push({ type: "separator" }, { label: menuText(state.lastError, 120), enabled: false });

  const template: Electron.MenuItemConstructorOptions[] = [
    { label: "Vela", enabled: false },
    { label: "Computer Use", submenu: controls },
  ];
  if (state.sessions.length) {
    template.push({ type: "separator" }, { label: text.running, enabled: false });
    const seen = new Set<string>();
    for (const session of state.sessions) {
      if (seen.has(session.sessionId)) continue;
      seen.add(session.sessionId);
      template.push({ label: menuText(session.title || session.app?.name || text.desktop),
        click: () => { actions.onOpenSession(session.sessionId); } });
    }
  }
  template.push(
    { type: "separator" },
    { label: text.open, click: () => { actions.onOpen(); } },
    { label: text.quit, click: () => { actions.onQuit(); } },
  );
  return template;
}

/** Vela's two-leaf silhouette, drawn directly so packaged builds need no asset path. */
function trayImage(platform: NodeJS.Platform, active: boolean): Electron.NativeImage {
  const width = 32;
  const buffer = Buffer.alloc(width * width * 4);
  const outline = [[7, 7], [5, 12], [5, 17], [7, 22], [13, 28], [17, 29], [21, 26], [28, 18], [28, 3], [16, 15]];
  const contains = (x: number, y: number) => {
    let inside = false;
    for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
      const a = outline[i]; const b = outline[j];
      if (!a || !b) continue;
      const [ax = 0, ay = 0] = a; const [bx = 0, by = 0] = b;
      if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) inside = !inside;
    }
    return inside;
  };
  for (let y = 0; y < width; y++) {
    for (let x = 0; x < width; x++) {
      let covered = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          const px = x + (sx + 0.5) / 4; const py = y + (sy + 0.5) / 4;
          if (contains(px, py) || (active && (px - 6) ** 2 + (py - 4) ** 2 < 9)) covered++;
        }
      }
      const offset = (y * width + x) * 4;
      // Electron native bitmaps use premultiplied BGRA; macOS derives tint from alpha.
      if (platform !== "darwin") {
        buffer[offset] = Math.round((230 - y * 3) * covered / 16);
        buffer[offset + 1] = Math.round((175 + x * 2) * covered / 16);
        buffer[offset + 2] = 0;
      }
      buffer[offset + 3] = Math.round(255 * covered / 16);
    }
  }
  const image = nativeImage.createFromBitmap(buffer, { width, height: width, scaleFactor: platform === "darwin" ? 2 : 1 });
  if (platform === "darwin") image.setTemplateImage(true);
  return image;
}

/** One tray per main process. Missing Linux/desktop tray support never blocks startup. */
export function createComputerUseTray(options: ComputerUseTrayOptions, platform: NodeJS.Platform = process.platform) {
  let tray: Tray | null = null;
  let destroyed = false;
  let state: ComputerUseState = { enabled: false, sessions: [] };
  let currentImageActive: boolean | undefined;
  const locale = options.locale ?? "zh-CN";

  function report(error: unknown) {
    try {
      if (options.onError) options.onError(error);
      else console.warn("[computer-use-tray]", error);
    } catch { /* Status reporting must not break desktop supervision. */ }
  }

  function invoke(action: () => unknown) {
    if (destroyed) return;
    try { void Promise.resolve(action()).catch(report); }
    catch (error) { report(error); }
  }

  const actions: ComputerUseTrayActions = {
    onStop: id => invoke(() => options.onStop(id)),
    onStopAll: () => invoke(() => options.onStopAll()),
    onOpenSession: id => invoke(() => options.onOpenSession(id)),
    onOpen: () => invoke(() => options.onOpen()),
    onQuit: () => invoke(() => options.onQuit()),
  };

  function render() {
    if (!tray || destroyed) return;
    try {
      const active = state.sessions.length > 0;
      if (currentImageActive !== active) {
        tray.setImage(trayImage(platform, active));
        currentImageActive = active;
      }
      const text = labels[locale];
      const targetNames = [...new Set(state.sessions.map(session => menuText(session.app?.name || text.desktop, 48)))];
      const task = menuText(state.sessions[0]?.title ?? "", 100);
      tray.setToolTip(active ? `Vela · Computer Use\n${targetNames.join(", ")}${task ? `\n${task}` : ""}`
        : `Vela · ${state.enabled ? text.idle : text.disabled}`);
      // Title exists only on macOS. Other systems keep their native tray geometry.
      if (platform === "darwin") tray.setTitle(active ? text.active : "");
      // Rebuild rather than mutating MenuItems: Linux requires setContextMenu again.
      tray.setContextMenu(Menu.buildFromTemplate(buildComputerUseTrayMenu(state, actions, locale)));
    } catch (error) { report(error); }
  }

  void app.whenReady().then(() => {
    if (destroyed) return;
    try {
      tray = new Tray(trayImage(platform, false));
      currentImageActive = false;
      tray.on("double-click", () => actions.onOpen());
      render();
    } catch (error) {
      const failedTray = tray;
      tray = null;
      try { failedTray?.destroy(); } catch { /* A missing native tray is already reported below. */ }
      report(error);
    }
  }).catch(report);

  return {
    update(next: ComputerUseState) {
      if (destroyed) return;
      state = { ...next, sessions: next.sessions.map(session => ({ ...session, app: session.app ? { ...session.app } : undefined })) };
      render();
    },
    available: () => tray !== null && !destroyed,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      const current = tray;
      tray = null;
      try { current?.destroy(); } catch (error) { report(error); }
    },
  };
}
