import { ipcRenderer } from "electron";

import type {
  WorkAdvanceSessionStrategy,
  WorkCollectEvent,
  WorkItemPageQuery,
  WorkItemPageResult,
  WorkRepositoryMemory,
  WorkRepositoryUpdateInput,
  WorkCollectRun,
  WorkDocSource,
  WorkExtractModelCheckResult,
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
  WorkProjectListResult,
  WorkSchedule,
} from "@vela/shared";

/** 渲染层要用 WorkSchedule 组表单时直接从 preload 取类型，不必再引 shared */
export type { WorkSchedule };

/** 文档来源保存结果：非法输入整体拒绝并回原因 */
export interface WorkDocSourcesSaveResult {
  ok: boolean;
  error?: "invalid_input" | "invalid_url" | "interval_too_small" | "limit";
  settings: WorkIntegrationSettings;
}

/**
 * 查询时段保存结果：与 setDocSources 同风格——非法值整体拒绝并回原因码，
 * settings 是「当前真实生效的配置」（失败时就是原配置）。
 */
export interface WorkScheduleSaveResult {
  ok: boolean;
  error?:
    | "invalid_input"
    | "invalid_frequency"
    | "invalid_time"
    | "invalid_weekdays"
    | "invalid_month_days"
    | "interval_too_small";
  settings: WorkIntegrationSettings;
}

/** 项目设置保存结果：单条；invalid_project_key 表示空间标识格式不对 */
export interface WorkProjectUrlSaveResult {
  ok: boolean;
  error?: "invalid_input" | "invalid_url" | "invalid_project_key";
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
    /**
     * 忽略项（会话名 / 应用名 / 机器人名）：走同一条设置通道，主进程按白名单校验
     * （字符串、≤40 条、每条 ≤60 字符），历史任务不受影响。
     */
    /** 飞书文档地址（多条）严格保存：非法 URL / 间隔过小 / 超上限回 ok:false + error */
    setDocSources(docSources: WorkDocSource[]): Promise<WorkDocSourcesSaveResult> {
      return ipcRenderer.invoke("wi:doc-sources:set", { docSources });
    },
    /** 旧名兼容：与 setDocSources 同一个通道（旧界面按 sources 传参） */
    setSources(docSources: WorkDocSource[]): Promise<WorkDocSourcesSaveResult> {
      return ipcRenderer.invoke("wi:doc-sources:set", { docSources });
    },
    /**
     * 自动查询时段（查询周期 + 起止时间）严格保存：
     * 格式错 / 结束不晚于开始 / 每周每月没选日期 / 间隔 < 15 分钟都整体拒绝并回 error。
     * intervalMinutes 可选：只改时段时不必重复传间隔。
     */
    setSchedule(
      schedule: WorkSchedule,
      intervalMinutes?: number,
    ): Promise<WorkScheduleSaveResult> {
      return ipcRenderer.invoke("wi:schedule:set", {
        schedule,
        ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
      });
    },
    /** 旧字段兼容：只传链接时主进程会尽力解析成 projectKey */
    setProjectUrl(projectUrl: string | null): Promise<WorkProjectUrlSaveResult> {
      return ipcRenderer.invoke("wi:project-url:set", { projectUrl });
    },
    /** 选中的飞书项目空间（simple_name / project_key）；null 表示清除 */
    setProject(
      projectKey: string | null,
      projectName?: string | null,
    ): Promise<WorkProjectUrlSaveResult> {
      return ipcRenderer.invoke("wi:project-url:set", { projectKey, projectName });
    },
    /** 可读取的项目空间列表（主进程执行 meegle，渲染层不 exec） */
    listProjects(): Promise<WorkProjectListResult> {
      return ipcRenderer.invoke("wi:projects:list");
    },
    runNow(): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("wi:run-now");
    },
    listRuns(limit?: number): Promise<WorkCollectRun[]> {
      return ipcRenderer.invoke("wi:runs:list", limit);
    },
    /** status 支持状态分组（unhandled/advancing/done/all/todo/pending_confirm）或具体状态 */
    listItems(filter?: WorkItemFilter): Promise<WorkItem[]> {
      return ipcRenderer.invoke("wi:items:list", filter);
    },
    /** 完整列表分页：projectKind / dateRange 等服务端过滤后再分页 */
    listItemsPage(input?: WorkItemPageQuery): Promise<WorkItemPageResult> {
      return ipcRenderer.invoke("wi:items:page", input);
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
    advance(
      itemId: string,
      sessionStrategy: WorkAdvanceSessionStrategy = "resume",
    ): Promise<{
      ok: boolean;
      sessionId?: string;
      reason?: string;
      /** 推进时带入的材料概况（文档篇数与缺口），供界面解释「缺文档/无权限」 */
      materials?: unknown;
    }> {
      return ipcRenderer.invoke("wi:items:advance", { itemId, sessionStrategy });
    },
    /**
     * 「整理用模型」连通性自检：用户点「测试」才调用，一次极小补全（16 token / 20s）。
     * 不传参数时测已保存的整理模型（未设置则测全局默认）；只回结论与目标标识，不含正文。
     */
    checkExtractModel(input?: {
      providerId: string;
      modelId: string;
    }): Promise<WorkExtractModelCheckResult> {
      return ipcRenderer.invoke("wi:extract-model:check", input);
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
    /* 自动仓库记忆：只读扫描授权工作根，记录仓库事实与工单关联 */
    listRepositories(): Promise<WorkRepositoryMemory> {
      return ipcRenderer.invoke("wi:repositories:list");
    },
    refreshRepositories(): Promise<WorkRepositoryMemory> {
      return ipcRenderer.invoke("wi:repositories:refresh");
    },
    updateRepository(input: WorkRepositoryUpdateInput): Promise<{ ok: boolean }> {
      return ipcRenderer.invoke("wi:repositories:update", input);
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
