import { ipcMain } from "electron";
import { getCuaService } from "./abilities/cua";
import { createComputerUseTray } from "./computer-use-tray";
import { currentLocale } from "./i18n";
import { loadAgentSettings } from "./zen-dir";

let dispose: (() => void) | null = null;

export function registerComputerUseIpc(options: {
  broadcast(channel: string, payload: unknown): void;
  open(): void;
  openSession(sessionId: string): void;
  quit(): void;
}): void {
  dispose?.();
  let closed = false;
  const cua = getCuaService();
  let tray: ReturnType<typeof createComputerUseTray> | undefined;
  const unsubscribe = cua.subscribe(state => {
    if (closed) return;
    tray?.update(state);
    options.broadcast("cua:changed", state);
  });
  const trayReady = currentLocale().then(locale => {
    if (closed) return;
    tray = createComputerUseTray({
      locale,
      onOpen: options.open, onOpenSession: options.openSession, onQuit: options.quit,
      onStop: id => cua.stop(id), onStopAll: () => cua.stop(),
      onError: () => console.warn("[computer-use] 系统托盘不可用，仍可在应用内停止控制"),
    });
    tray.update(cua.state());
  });
  const settingsReady = loadAgentSettings().then(settings => {
    if (!closed) cua.setEnabled(settings.cuaEnabled === true);
  }).catch(() => console.warn("[computer-use] 无法加载桌面控制设置"));
  const ready = Promise.all([trayReady, settingsReady]);
  ipcMain.handle("cua:state", async () => { await ready; return cua.state(); });
  ipcMain.handle("cua:preview", (_event, id: unknown, token: unknown) =>
    typeof id === "string" && typeof token === "string" ? cua.preview(id, token) : null);
  ipcMain.handle("cua:stop", (_event, id?: unknown) => {
    if (id !== undefined && (typeof id !== "string" || !id)) return { ok: false, error: "无效的桌面控制标识" };
    return cua.stop(id);
  });
  dispose = () => {
    if (closed) return;
    closed = true;
    ipcMain.removeHandler("cua:preview");
    ipcMain.removeHandler("cua:state"); ipcMain.removeHandler("cua:stop");
    unsubscribe(); cua.dispose(); tray?.destroy();
  };
}

export function shutdownComputerUse(): void { dispose?.(); dispose = null; }
