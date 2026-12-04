import { ipcRenderer } from "electron";

import type {
  WorkCollectEvent,
  WorkCollectRun,
  WorkIntegrationSettings,
  WorkIntegrationStatus,
  WorkItem,
  WorkItemStatus,
} from "@zen/shared";

/** 工作集成（首期：飞书任务）。只传 id 与设置，路径校验全在 main 侧 */
export const workIntegrationApi = {
  workIntegration: {
    status(): Promise<WorkIntegrationStatus> {
      return ipcRenderer.invoke("wi:status");
    },
    setSettings(patch: Partial<WorkIntegrationSettings>): Promise<WorkIntegrationSettings> {
      return ipcRenderer.invoke("wi:settings:set", patch);
    },
    runNow(): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("wi:run-now");
    },
    listRuns(limit?: number): Promise<WorkCollectRun[]> {
      return ipcRenderer.invoke("wi:runs:list", limit);
    },
    listItems(filter?: {
      from?: number;
      to?: number;
      status?: WorkItemStatus;
    }): Promise<WorkItem[]> {
      return ipcRenderer.invoke("wi:items:list", filter);
    },
    setItemStatus(itemId: string, status: WorkItemStatus): Promise<WorkItem | null> {
      return ipcRenderer.invoke("wi:items:set-status", { itemId, status });
    },
    assignWorkspace(itemId: string, workspacePath: string): Promise<WorkItem | null> {
      return ipcRenderer.invoke("wi:items:assign-workspace", { itemId, workspacePath });
    },
    advance(itemId: string): Promise<{ ok: boolean; sessionId?: string; reason?: string }> {
      return ipcRenderer.invoke("wi:items:advance", { itemId });
    },
    onChanged(handler: (status: WorkIntegrationStatus) => void): () => void {
      const listener = (_event: Electron.IpcRendererEvent, status: WorkIntegrationStatus) => {
        handler(status);
      };
      ipcRenderer.on("wi:changed", listener);
      return () => {
        ipcRenderer.removeListener("wi:changed", listener);
      };
    },
    onItemsChanged(handler: () => void): () => void {
      const listener = () => handler();
      ipcRenderer.on("wi:items-changed", listener);
      return () => {
        ipcRenderer.removeListener("wi:items-changed", listener);
      };
    },
    onRunEvent(handler: (event: WorkCollectEvent) => void): () => void {
      const listener = (_event: Electron.IpcRendererEvent, payload: WorkCollectEvent) => {
        handler(payload);
      };
      ipcRenderer.on("wi:run-event", listener);
      return () => {
        ipcRenderer.removeListener("wi:run-event", listener);
      };
    },
  },
};
