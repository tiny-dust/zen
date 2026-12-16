import { ipcRenderer } from "electron";

import type { AgentServiceInfo, ProcessStat } from "@vela/shared";

export const servicesApi = {
  services: {
    list(): Promise<AgentServiceInfo[]> {
      return ipcRenderer.invoke("services:list");
    },
    /** 进程指标采样：返回真实读到的进程，缺失的 pid 不在结果里 */
    stats(pids: number[]): Promise<ProcessStat[]> {
      return ipcRenderer.invoke("services:stats", pids);
    },
    kill(id: string, force?: boolean): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("services:kill", id, force);
    },
    killProcess(sessionId: string, toolCallId: string, force?: boolean): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("services:kill-process", sessionId, toolCallId, force);
    },
    onChange(handler: (services: AgentServiceInfo[]) => void): () => void {
      const listener = (_event: Electron.IpcRendererEvent, payload: AgentServiceInfo[]) => {
        handler(payload);
      };
      ipcRenderer.on("services:changed", listener);
      return () => {
        ipcRenderer.removeListener("services:changed", listener);
      };
    },
  },
};
