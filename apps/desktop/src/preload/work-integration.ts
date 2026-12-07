import { ipcRenderer } from "electron";

import type {
  WorkCollectEvent,
  WorkCollectRun,
  WorkDocSource,
  WorkIntegrationMemoryEntry,
  WorkIntegrationMemoryInput,
  WorkIntegrationSettings,
  WorkIntegrationStatus,
  WorkItem,
  WorkItemDeleteResult,
  WorkItemFilter,
  WorkItemKind,
  WorkItemStatus,
  WorkMemorySaveResult,
} from "@zen/shared";

/** 文档来源保存结果：非法输入整体拒绝并回原因 */
export interface WorkDocSourcesSaveResult {
  ok: boolean;
  error?: "invalid_input" | "invalid_url" | "interval_too_small" | "limit";
  settings: WorkIntegrationSettings;
}

/** 项目地址保存结果：单条、同 URL 规则 */
export interface WorkProjectUrlSaveResult {
  ok: boolean;
  error?: "invalid_input" | "invalid_url";
  settings: WorkIntegrationSettings;
}

/** 工作集成（首期：飞书任务）。只传 id 与设置，路径校验全在 main 侧 */
export const workIntegrationApi = {
  workIntegration: {
    status(): Promise<WorkIntegrationStatus> {
      return ipcRenderer.invoke("wi:status");
    },
    setSettings(patch: Partial<WorkIntegrationSettings>): Promise<WorkIntegrationSettings> {
      return ipcRenderer.invoke("wi:settings:set", patch);
    },
    /** 飞书文档地址（多条）严格保存：非法 URL / 间隔过小 / 超上限回 ok:false + error */
    setDocSources(docSources: WorkDocSource[]): Promise<WorkDocSourcesSaveResult> {
      return ipcRenderer.invoke("wi:doc-sources:set", { docSources });
    },
    /** 旧名兼容：与 setDocSources 同一个通道（旧界面按 sources 传参） */
    setSources(docSources: WorkDocSource[]): Promise<WorkDocSourcesSaveResult> {
      return ipcRenderer.invoke("wi:doc-sources:set", { docSources });
    },
    /** 飞书项目地址（唯一）：null / 空串表示清除 */
    setProjectUrl(projectUrl: string | null): Promise<WorkProjectUrlSaveResult> {
      return ipcRenderer.invoke("wi:project-url:set", { projectUrl });
    },
    runNow(): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("wi:run-now");
    },
    listRuns(limit?: number): Promise<WorkCollectRun[]> {
      return ipcRenderer.invoke("wi:runs:list", limit);
    },
    /** status 支持状态分组（all/advancing/pending_confirm/done）或具体状态 */
    listItems(filter?: WorkItemFilter): Promise<WorkItem[]> {
      return ipcRenderer.invoke("wi:items:list", filter);
    },
    setItemStatus(itemId: string, status: WorkItemStatus): Promise<WorkItem | null> {
      return ipcRenderer.invoke("wi:items:set-status", { itemId, status });
    },
    /** 人工纠正分类（只改本地收集项） */
    setItemKind(itemId: string, kind: WorkItemKind): Promise<WorkItem | null> {
      return ipcRenderer.invoke("wi:set-kind", { itemId, kind });
    },
    /** 本地软删除；幂等；他人任务返回 ok:false */
    deleteItem(itemId: string): Promise<WorkItemDeleteResult> {
      return ipcRenderer.invoke("wi:delete", { itemId });
    },
    assignWorkspace(itemId: string, workspacePath: string): Promise<WorkItem | null> {
      return ipcRenderer.invoke("wi:items:assign-workspace", { itemId, workspacePath });
    },
    advance(itemId: string): Promise<{
      ok: boolean;
      sessionId?: string;
      reason?: string;
      /** 推进时带入的材料概况（文档篇数与缺口），供界面解释「缺文档/无权限」 */
      materials?: unknown;
    }> {
      return ipcRenderer.invoke("wi:items:advance", { itemId });
    },
    /* 飞书集成记忆：按账号隔离，目录必须是已存在目录 */
    listMemory(): Promise<WorkIntegrationMemoryEntry[]> {
      return ipcRenderer.invoke("wi:memory-list");
    },
    saveMemory(input: WorkIntegrationMemoryInput): Promise<WorkMemorySaveResult> {
      return ipcRenderer.invoke("wi:memory-save", input);
    },
    removeMemory(id: string): Promise<{ ok: boolean }> {
      return ipcRenderer.invoke("wi:memory-remove", { id });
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
