import { ipcRenderer } from "electron";

import type {
  AgentRunRequest,
  AgentSettings,
  AgentStreamEvent,
  AskUserAnswer,
  CliRuntimeId,
  FileCheckpoint,
  PromptPreset,
  SkillFileContent,
  SkillFileInfo,
  SkillPanelInfo,
  SkillSummary,
  ToolApprovalDecision,
  TurnCheckpointGroup,
  WebSearchApiProviderId,
  WebSearchStatus,
} from "@vela/shared";

export const agentApi = {
  agent: {
    superConnection(workspaceId: string) {
      return ipcRenderer.invoke("agent:super-connection", workspaceId);
    },
    inspectSuperRun(id: string, stop?: boolean) {
      return ipcRenderer.invoke("agent:super-inspect", id, stop);
    },
    run(request: AgentRunRequest): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("agent:run", request);
    },
    cancel(sessionId: string): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("agent:cancel", sessionId);
    },
    pause(sessionId: string): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("agent:pause", sessionId);
    },
    resume(sessionId: string): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("agent:resume", sessionId);
    },
    /** 手动重试失败/取消的子 Agent（右栏 Agents 面板「重试」按钮） */
    retrySubAgent(
      sessionId: string,
      agentId: string,
    ): Promise<{ ok: boolean; code?: string; error?: string }> {
      return ipcRenderer.invoke("agent:retry-sub-agent", sessionId, agentId);
    },
    /** 取消单个子 Agent：只停该子任务，主会话与其它子任务继续（清理未完成会回传原因） */
    cancelSubAgent(
      sessionId: string,
      agentId: string,
    ): Promise<{ ok: boolean; code?: string; error?: string }> {
      return ipcRenderer.invoke("agent:cancel-sub-agent", sessionId, agentId);
    },
    insert(sessionId: string, text: string): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("agent:insert", sessionId, text);
    },
    /** 运行中转向：打断当前 run，新指示以最高权重先执行后自动恢复原任务 */
    steer(sessionId: string, text: string): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("agent:steer", sessionId, text);
    },
    resolveApproval(
      sessionId: string,
      decision: ToolApprovalDecision,
    ): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("agent:approval", sessionId, decision);
    },
    resolveAsk(
      sessionId: string,
      answer: AskUserAnswer,
    ): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("agent:ask-resolve", sessionId, answer);
    },
    /** 会话文件快照：写/改文件前的原文件备份，最新在前 */
    listCheckpoints(sessionId: string): Promise<FileCheckpoint[]> {
      return ipcRenderer.invoke("agent:checkpoints:list", sessionId);
    },
    /** 按轮（run）分组的改动摘要：每轮文件数与撤销状态，最新一轮在前 */
    listTurnCheckpoints(sessionId: string): Promise<TurnCheckpointGroup[]> {
      return ipcRenderer.invoke("agent:checkpoints:list-turns", sessionId);
    },
    /** 撤销一轮改动：恢复该轮改前副本（新建文件移除），返回 {ok,error?,applied?,skipped?} */
    undoTurn(sessionId: string, run: number): Promise<{
      ok: boolean;
      error?: string;
      applied?: number;
      skipped?: number;
    }> {
      return ipcRenderer.invoke("agent:checkpoints:undo-turn", sessionId, run);
    },
    /** 重新套用已撤销的一轮：恢复该轮改后副本 */
    reapplyTurn(sessionId: string, run: number): Promise<{
      ok: boolean;
      error?: string;
      applied?: number;
      skipped?: number;
    }> {
      return ipcRenderer.invoke("agent:checkpoints:reapply-turn", sessionId, run);
    },
    restoreCheckpoint(
      sessionId: string,
      checkpointId: string,
    ): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("agent:checkpoints:restore", sessionId, checkpointId);
    },
    /** 删除一轮快照记录与备份文件（只清磁盘占用，不动工作区文件） */
    deleteTurnCheckpoints(
      sessionId: string,
      run: number,
    ): Promise<{ ok: boolean; error?: string; removed?: number }> {
      return ipcRenderer.invoke("agent:checkpoints:delete-turn", sessionId, run);
    },
    getSettings(): Promise<AgentSettings> {
      return ipcRenderer.invoke("agent:get-settings");
    },
    setSettings(partial: Partial<AgentSettings>): Promise<AgentSettings> {
      return ipcRenderer.invoke("agent:set-settings", partial);
    },
    listSkills(): Promise<SkillSummary[]> {
      return ipcRenderer.invoke("agent:list-skills");
    },
    /** 技能调用 tag 弹窗：技能目录文件枚举 */
    skillFiles(dir: string): Promise<SkillFileInfo[]> {
      return ipcRenderer.invoke("agent:skill-files", dir);
    },
    /** 技能面板：读技能目录里的 panel.json（无清单/越权返回 null） */
    skillPanel(dir: string): Promise<SkillPanelInfo | null> {
      return ipcRenderer.invoke("agent:skill-panel", dir);
    },
    /** 技能调用 tag 弹窗：读取技能目录内单个文件（主进程做越权/二进制/大小校验） */
    readSkillFile(dir: string, path: string): Promise<SkillFileContent> {
      return ipcRenderer.invoke("agent:read-skill-file", dir, path);
    },
    pickDirectory(): Promise<string | null> {
      return ipcRenderer.invoke("agent:pick-directory");
    },
    promptPresets(): Promise<PromptPreset[]> {
      return ipcRenderer.invoke("agent:prompt-presets");
    },
    /** 外部 CLI 探测：path 为 null 表示本机未安装 */
    cliRuntimes(): Promise<Array<{ id: CliRuntimeId; label: string; command: string; path: string | null; structured: boolean }>> {
      return ipcRenderer.invoke("agent:cli-runtimes");
    },
    sandboxDir(): Promise<string> {
      return ipcRenderer.invoke("agent:sandbox-dir");
    },
    rebuildSandbox(
      projectPath: string,
    ): Promise<{ ok: boolean; dir?: string; error?: string }> {
      return ipcRenderer.invoke("agent:rebuild-sandbox", projectPath);
    },
    /** 网络搜索供应商 Key 状态（masked 为脱敏预览，仅设置页展示用） */
    webSearchStatus(): Promise<WebSearchStatus> {
      return ipcRenderer.invoke("agent:websearch-status");
    },
    setWebSearchKey(
      provider: WebSearchApiProviderId,
      key: string | null,
    ): Promise<WebSearchStatus> {
      return ipcRenderer.invoke("agent:websearch-set-key", provider, key);
    },
    onSettingsChanged(handler: (settings: AgentSettings) => void): () => void {
      const listener = (_event: Electron.IpcRendererEvent, settings: AgentSettings) => {
        handler(settings);
      };
      ipcRenderer.on("agent:settings-changed", listener);
      return () => {
        ipcRenderer.removeListener("agent:settings-changed", listener);
      };
    },
    onEvent(handler: (event: AgentStreamEvent) => void): () => void {
      const listener = (_event: Electron.IpcRendererEvent, event: AgentStreamEvent) => {
        handler(event);
      };
      ipcRenderer.on("agent:event", listener);
      return () => {
        ipcRenderer.removeListener("agent:event", listener);
      };
    },
  },
};
