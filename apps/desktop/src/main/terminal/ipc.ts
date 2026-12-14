import { ipcMain } from "electron";

import type {
  PtyDataEvent,
  PtyExitEvent,
  TerminalActivity,
  TerminalCreateResult,
  TerminalFontSettings,
  TerminalSessionInfo,
  TerminalShellInfo,
} from "@vela/shared";
import { resolveSystemTerminalFont } from "@vela/tools-terminal";
import { getTerminalService } from "./service";

export function registerTerminalIpc(
  broadcast: (channel: string, payload: unknown) => void,
): void {
  const service = getTerminalService();

  service.onData((event: PtyDataEvent) => {
    broadcast("pty:data", event);
  });
  service.onExit((event: PtyExitEvent) => {
    broadcast("pty:exit", event);
  });
  service.onActivity((event: TerminalActivity) => {
    broadcast("pty:activity", event);
  });

  ipcMain.handle("terminal:shell", (): TerminalShellInfo => service.defaultShell());

  /** 读取系统终端字体（VS Code/iTerm/Terminal.app），并带 Nerd Font 回退 */
  ipcMain.handle("terminal:font", (): TerminalFontSettings => resolveSystemTerminalFont());

  ipcMain.handle("terminal:list", (): TerminalSessionInfo[] => service.list());
  ipcMain.handle("terminal:list-activities", (): TerminalActivity[] => service.listActivities());

  ipcMain.handle(
    "terminal:create",
    async (
      _event,
      options?: { cwd?: string; cols?: number; rows?: number; shell?: string; ownerSessionId?: string },
    ): Promise<TerminalCreateResult> => {
      return service.create(options);
    },
  );

  ipcMain.handle("terminal:write", async (_event, sessionId: string, data: string, ownerSessionId?: string) => {
    return { ok: await service.writeChecked(sessionId, data, ownerSessionId) };
  });

  ipcMain.handle(
    "terminal:resize",
    async (_event, sessionId: string, cols: number, rows: number) => {
      return { ok: service.resize(sessionId, cols, rows) };
    },
  );

  ipcMain.handle("terminal:kill", async (_event, sessionId: string) => {
    return { ok: service.kill(sessionId) };
  });

  ipcMain.handle("terminal:open-external", async (_event, cwd?: string) => {
    return service.openExternal(cwd || process.cwd());
  });
}
