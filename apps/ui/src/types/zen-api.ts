import type { CustomTheme, CustomThemePack, ThemeImagePickResult } from "@vela/shared";
import type {
  AbilityProbe,
  ComputerUseProbe,
  ComputerUseState,
  CuaActionResult,
  AddModelInput,
  AddModelsInput,
  AgentRunRequest,
  AgentSettings,
  AgentStreamEvent,
  AppSettings,
  AskUserAnswer,
  CliRuntimeId,
  AuthState,
  ErrorReportAnalysis,
  ErrorReportPayload,
  ErrorReportRecord,
  ExpertAiOptimizedPrompt,
  ExpertAiSuggestion,
  ExpertAiTarget,
  ExpertProfile,
  ExpertTeam,
  SessionTeam,
  CreateDiscussionInput,
  Discussion,
  DiscussionSummary,
  ExternalSessionTrace,
  ExternalSessionsResult,
  ExternalClientCapability,
  ExternalRunEvent,
  ExternalRunRequest,
  ExternalRunStarted,
  SideChatListResult,
  SideChatModelRef,
  SessionCliBinding,
  SessionCliBindingMap,
  SideChatRecord,
  SideChatStreamEvent,
  OcrResult,
  TtsSpeakOptions,
  VoiceStartResult,
  VoiceTranscribeResult,
  BrowserActionResult,
  BrowserConsoleEntry,
  BrowserElementRef,
  BrowserAnnotationFrame,
  BrowserAnnotationHit,
  BrowserAnnotationScroll,
  BrowserEvalResult,
  BrowserExtractResult,
  BrowserHistoryItem,
  BrowserImportSource,
  BrowserImportSourceId,
  BrowserOpenResult,
  BrowserPerformanceMetrics,
  BrowserScreenshotResult,
  BrowserSettings,
  BrowserSnapshot,
  BrowserStatus,
  BrowserViewBounds,
  ImportedBookmark,
  PasswordImportResult,
  StoredPasswordEntry,
  CatalogMatch,
  CatalogModel,
  CatalogRefreshResult,
  CatalogVendor,
  ChatGptAuthStatus,
  ChatMessage,
  HistoryMessage,
  DeviceCodeInfo,
  DirEntry,
  FileCheckpoint,
  FilePreview,
  FetchModelsResult,
  GitBranches,
  GitBranchCleanupResult,
  GitCommitBatch,
  GitCommitDetail,
  GitLogEntry,
  GitPullRequest,
  GitRepository,
  GitStashEntry,
  GitStatus,
  GitSyncResult,
  WorktreeListResult,
  WorktreeRemoveResult,
  LarkChannelMessage,
  LarkLoginEvent,
  LarkStatus,
  McpServerConfig,
  McpServerStatus,
  McpDiscoveredServer,
  MemoryCategory,
  MemoryConsolidationResult,
  ConversationMemoryList,
  ConversationMemorySettings,
  ConversationMemoryState,
  EpisodeConsolidationApplyResult,
  EpisodeConsolidationResult,
  MemoryEpisode,
  PersonaConsolidationApplyResult,
  PersonaConsolidationResult,
  MemoryIngestMessage,
  MemoryIngestResult,
  MemoryNote,
  MemoryScope,
  MemorySnapshot,
  MemoryView,
  ModelCapabilities,
  ModelSelection,
  PreviewModelsInput,
  PetActivity,
  PetCollectionState,
  PetGenerateInput,
  PromptPreset,
  ProviderInput,
  ProviderModel,
  ProviderSummary,
  ProviderUsageSnapshot,
  PtyDataEvent,
  PtyExitEvent,
  TerminalActivity,
  ReadFileResult,
  ScheduledTask,
  ScheduledTaskInput,
  ScheduledTaskRun,
  ScheduledTaskRunEvent,
  Task,
  TaskAttempt,
  TaskInput,
  TaskJournalEntry,
  TaskListResult,
  TaskPlanState,
  TaskQueueInfo,
  TaskStreamEvent,
  SessionRecord,
  SessionWorktree,
  SetModelsEnabledInput,
  AgentServiceInfo,
  ProcessStat,
  GeneratedImageRecord,
  UsageLedger,
  UsageLedgerFilter,
  ImageGenerateInput,
  ImageGenerateResult,
  SkillFileContent,
  SkillFileInfo,
  SkillPanelInfo,
  SkillSummary,
  SyncResult,
  TerminalCreateResult,
  TerminalSessionInfo,
  TerminalShellInfo,
  ToolApprovalDecision,
  TurnCheckpointGroup,
  UpdateStatusInfo,
  UpdateModelInput,
  WebSearchApiProviderId,
  WebSearchStatus,
  WorkspaceFile,
  Workspace,
  WorkspaceGroup,
} from "@vela/shared";
import type {
  SessionExportFormat,
  SessionExportOptions,
  SessionGoal,
  SessionGoalRuntime,
  SessionMode,
  WorkCollectEvent,
  WorkCollectRun,
  WorkIntegrationMemoryEntry,
  WorkIntegrationMemoryInput,
  WorkIntegrationSettings,
  WorkIntegrationStatus,
  WorkAdvanceSessionStrategy,
  WorkItem,
  WorkItemPageQuery,
  WorkItemPageResult,
  WorkRepositoryMemory,
  WorkRepositoryUpdateInput,
  WorkItemDeleteResult,
  WorkItemFilter,
  WorkItemKind,
  WorkItemStatus,
  WorkDocSource,
  WorkExtractModelCheckResult,
  WorkLinkSource,
  WorkMemorySaveResult,
  WorkProjectListResult,
  WorkProjectSummary,
  WorkSchedule,
} from "@vela/shared";

export interface RemoteStatus {
  enabled: boolean;
  relayUrl: string;
  deviceId: string;
  deviceName: string;
  /** 已配对手机档位：view 只读，operate 允许发消息、审批等写操作 */
  access: "view" | "operate";
  status: "disabled" | "connecting" | "connected" | "disconnected" | "error";
  error?: string;
}

export interface AppInfo {
  workspaceRoot: string;
  /** 应用版本（package.json version） */
  version: string;
  versions: {
    electron: string;
    chrome: string;
    node: string;
  };
}

export type ModelSelectionState = ModelSelection & {
  provider?: ProviderSummary;
  model?: ProviderModel;
};

export type WorkflowSnapshot = {
  graph: {
    nodes: Array<
      | { id: string; type: "start" | "end" | "condition" }
      | { id: string; type: "loop"; maxIterations?: number }
      | { id: string; type: "model" | "tool" | "script" | "http" | "approval"; idempotent: boolean }
    >;
    edges: Array<{ from: string; to: string; label: "next" | "true" | "false" | "body" | "exit" | "approved" | "denied" }>;
  };
  nodeSettings: Record<string, { prompt?: string; instructions?: string; providerId?: string; modelId?: string; left?: string; right?: string; operator?: "equals" | "not-equals"; toolName?: string; toolInput?: string; script?: string; runtime?: "shell" | "node"; url?: string; method?: string; headers?: string; body?: string }>;
  budgets: { maxSteps: number; maxEffects: number; maxWallMs: number };
  /** 画布位置（仅渲染层用；旧版本快照没有该字段时按顺序自动排版） */
  layout?: Record<string, { x: number; y: number }>;
};

export type WorkflowDefinition = {
  id: string; name: string; current_version: number; version: number; created_at: number; snapshot: WorkflowSnapshot;
};

export type WorkflowRunSummary = {
  id: string; workflow_id: string; version: number; session_id: string;
  status: string; detail: string | null; created_at: number; updated_at: number;
};

export type WorkflowRun = WorkflowRunSummary & {
  snapshot: WorkflowSnapshot;
  journal: Array<{
    type: "before" | "after" | "transition"; runId: string; step: number; nodeId: string;
    key?: string; outcome?: string; nextId?: string;
  }>;
  outputs: Array<{ key: string; node_id: string; output: string }>;
};

export interface DesktopOpener {
  id: string;
  label: string;
  icon: string;
}

export interface PlatformInfo {
  platform: "darwin" | "win32" | "linux";
  showInFolderLabel: string;
  openFolderLabel: string;
}

/** 补全类任务（commit message 等）显式指定的模型：优先于全局选中 */
export interface GitCompletionModel {
  providerId?: string;
  modelId?: string;
}

/** 飞书文档地址保存结果（main 侧 wi:doc-sources:set 的返回） */
export interface WorkDocSourcesSaveResult {
  ok: boolean;
  error?: "invalid_input" | "invalid_url" | "interval_too_small" | "limit";
  settings: WorkIntegrationSettings;
}

/**
 * 飞书项目空间保存结果（main 侧 wi:project-url:set 的返回，单条）。
 * `invalid_project_key`：空间标识不符合 `^[A-Za-z0-9_-]{1,64}$`。
 */
export interface WorkProjectSaveResult {
  ok: boolean;
  error?: "invalid_input" | "invalid_url" | "invalid_project_key";
  settings: WorkIntegrationSettings;
}

/** 推进时带入的材料概况：docs/evidence 是篇数，gaps 是缺口明细（缺文档 / 无权限） */
export interface WorkAdvanceMaterials {
  docs: number;
  evidence: number;
  gaps: Array<{ label: string; url: string; reason: string }>;
}

/** 推进结果：失败带原因码；成功时 materials 说明本次带入了哪些材料、缺了哪些 */
export interface WorkAdvanceResult {
  ok: boolean;
  sessionId?: string;
  reason?: string;
  error?: string;
  materials?: WorkAdvanceMaterials;
}

export interface VelaApi {
  workspaceManagement: import("@vela/shared").WorkspaceManagementApi;
  managedServices: import("@vela/shared").ManagedServicesApi;
  app: {
    onLegacyTarget?(listener: (target: "workbench" | "workIntegration" | "lark") => void): () => void;
    info(): Promise<AppInfo>;
    openExternal(url: string): Promise<{ ok: boolean; error?: string }>;
    openSystemExternal(url: string): Promise<{ ok: boolean; error?: string }>;
  };
  shell: {
    mentionApps?(): Promise<import("@vela/shared").MentionApp[]>;
    defaultBrowserTabs?(): Promise<import("@vela/shared").MentionTabs>;
    listOpeners(): Promise<DesktopOpener[]>;
    openWith(openerId: string, path: string): Promise<{ ok: boolean; error?: string }>;
    showInFolder(path: string): Promise<{ ok: boolean; error?: string }>;
    openPath(path: string): Promise<{ ok: boolean; error?: string }>;
    platformInfo(): Promise<PlatformInfo>;
  };
  /** 窗口控制：三平台 chrome 均系统原生（红绿灯 / titleBarOverlay），此域仅剩 Linux 双击最大化兜底（apps/desktop/src/main/window-controls.ts） */
  window: {
    /** 平台标识（preload 的 process.platform，同步）：Linux 需要双击兜底 */
    getPlatform(): "darwin" | "win32" | "linux";
    toggleMaximize(): Promise<{ ok: boolean; maximized: boolean }>;
  };
  git: {
    discover(root: string): Promise<GitRepository[]>;
    info(cwd?: string): Promise<{ repo: string; branch: string }>;
    worktrees(cwd: string | string[], currentPath?: string): Promise<WorktreeListResult>;
    createWorktree(repoPath: string, branch: string): Promise<{ ok: boolean; path?: string; error?: string }>;
    removeWorktree(repoPath: string, worktreePath: string, pruneOnly?: boolean): Promise<WorktreeRemoveResult>;
    stage(cwd: string, paths: string[]): Promise<GitSyncResult>;
    unstage(cwd: string, paths: string[]): Promise<GitSyncResult>;
    status(cwd?: string): Promise<GitStatus | null>;
    diff(cwd: string | undefined, path: string, staged?: boolean): Promise<string | null>;
    commit(
      cwd: string,
      message: string,
      files: string[],
      options?: {
        push?: boolean;
        includeUnstaged?: boolean;
        autoMessage?: boolean;
        stagedOnly?: boolean;
        model?: GitCompletionModel;
      },
    ): Promise<{ ok: boolean; error?: string; output?: string; message?: string; aiNote?: string; pushError?: string }>;
    push(cwd: string): Promise<{ ok: boolean; error?: string; output?: string }>;
    /** 刷新远端状态，返回当前分支 ahead/behind（无上游时缺省） */
    fetch(cwd: string): Promise<GitSyncResult>;
    /** 拉取并合并上游（无上游时报清晰错误；冲突时返回冲突文件列表） */
    pull(cwd: string): Promise<GitSyncResult>;
    /** 合并指定分支：冲突时不自动 commit，返回冲突文件列表 */
    merge(cwd: string, branch: string): Promise<GitSyncResult>;
    /** 中止进行中的合并 */
    mergeAbort(cwd: string): Promise<GitSyncResult>;
    /** 撤回工作区改动：files 为空撤回全部（不可恢复，UI 侧需二次确认） */
    discard(cwd: string, files?: string[]): Promise<GitSyncResult>;
    /** 贮藏当前变更（-u 含未跟踪文件；message 可选） */
    stashPush(cwd: string, message?: string): Promise<GitSyncResult>;
    /** 应用贮藏：apply 保留条目，pop 应用成功后删除 */
    stashApply(cwd: string, index: number, mode?: "apply" | "pop"): Promise<GitSyncResult>;
    /** 贮藏列表 */
    stashList(cwd?: string): Promise<GitStashEntry[]>;
    /** 删除指定贮藏 */
    stashDrop(cwd: string, index: number): Promise<GitSyncResult>;
    log(cwd?: string, ref?: string, skip?: number): Promise<GitLogEntry[]>;
    commitDetail(cwd: string | undefined, hash: string): Promise<GitCommitDetail | null>;
    commitFileDiff(cwd: string | undefined, hash: string, path: string): Promise<string | null>;
    commitBatched(
      cwd: string,
      files: string[],
      options?: { push?: boolean; model?: GitCompletionModel },
    ): Promise<{
      ok: boolean;
      batches: GitCommitBatch[];
      error?: string;
      /** AI 规划失败原因：非空表示批次是目录兜底分组而非按内容分组 */
      planNote?: string;
    }>;
    aiMessage(cwd: string, model?: GitCompletionModel, draft?: string): Promise<string>;
    createBranch(
      cwd: string,
      name: string,
      /** 基分支（本地或远程分支名）：缺省从当前 HEAD 创建 */
      base?: string,
    ): Promise<{ ok: boolean; error?: string }>;
    branches(cwd?: string): Promise<GitBranches>;
    cleanupBranches(cwd: string, confirmed: boolean): Promise<GitBranchCleanupResult>;
    checkout(cwd: string, name: string): Promise<{ ok: boolean; error?: string }>;
    pr(cwd?: string): Promise<GitPullRequest | null>;
  };
  auth: {
    state(): Promise<AuthState>;
    login(): Promise<AuthState>;
    logout(): Promise<AuthState>;
    refreshProfile(): Promise<AuthState>;
    onChanged(handler: (state: AuthState) => void): () => void;
    onDeviceCode(handler: (info: DeviceCodeInfo) => void): () => void;
  };
  settings: {
    get(): Promise<AppSettings>;
    set(partial: Partial<AppSettings>): Promise<AppSettings>;
    onChanged(handler: (settings: AppSettings) => void): () => void;
    onGlobalCommand(handler: (command: string) => void): () => void;
  };
  pet: {
    get(): Promise<PetCollectionState>;
    generate(input: PetGenerateInput): Promise<PetCollectionState>;
    /** 主进程选择目录；取消返回 null。 */
    importDirectory(): Promise<PetCollectionState | null>;
    setVisible(id: string, visible: boolean): Promise<PetCollectionState>;
    setSize(id: string, size: number): Promise<PetCollectionState>;
    setStatus(activity: PetActivity): Promise<void>;
    onChanged(handler: (state: PetCollectionState) => void): () => void;
  };
  updates: {
    check(): Promise<{ ok: boolean; error?: string }>;
    download(): Promise<{ ok: boolean; error?: string }>;
    install(): void;
    onStatus(handler: (status: UpdateStatusInfo) => void): () => void;
  };
  models: {
    list(): Promise<ProviderSummary[]>;
    selection(): Promise<ModelSelectionState>;
    select(providerId: string | null, modelId: string | null): Promise<ModelSelectionState>;
    addProvider(input: ProviderInput): Promise<ProviderSummary>;
    updateProvider(id: string, patch: Partial<ProviderInput>): Promise<ProviderSummary>;
    removeProvider(id: string): Promise<ProviderSummary[]>;
    addModel(input: AddModelInput): Promise<ProviderSummary>;
    addModels(input: AddModelsInput): Promise<ProviderSummary>;
    updateModel(input: UpdateModelInput): Promise<ProviderSummary>;
    setEnabled(input: SetModelsEnabledInput): Promise<ProviderSummary>;
    removeModel(providerId: string, modelId: string): Promise<ProviderSummary>;
    fetchFromProvider(providerId: string): Promise<FetchModelsResult>;
    previewModels(input: PreviewModelsInput): Promise<FetchModelsResult>;
    inspect(providerId: string, modelId: string): Promise<ModelCapabilities>;
    catalogVendors(): Promise<CatalogVendor[]>;
    catalogList(vendor?: string): Promise<CatalogModel[]>;
    catalogMatch(modelId: string): Promise<CatalogMatch>;
    catalogRefresh(): Promise<CatalogRefreshResult>;
    catalogUpdatedAt(): Promise<number>;
    /** ChatGPT 账号 OAuth 登录（无 providerId 时自动创建 ChatGPT 供应商） */
    chatgptLogin(providerId?: string): Promise<{
      status: ChatGptAuthStatus;
      provider: ProviderSummary | null;
    }>;
    /** Codex 手动回调登录第一步：生成授权地址并打开浏览器 */
    codexLoginStart(providerId?: string): Promise<{ authorizeUrl: string; redirectUri: string }>;
    /** Codex 手动回调登录第二步：粘贴浏览器回调地址换令牌 */
    codexLoginComplete(providerId: string, callbackInput: string): Promise<{
      status: ChatGptAuthStatus;
      provider: ProviderSummary | null;
    }>;
    chatgptStatus(providerId: string): Promise<ChatGptAuthStatus>;
    /** 刷新登录态：临近/已过期时续期；失效时返回未登录状态与原因 */
    chatgptRefresh(providerId: string): Promise<{ status: ChatGptAuthStatus; error?: string }>;
    chatgptLogout(providerId: string): Promise<ChatGptAuthStatus>;
    getUsage(providerId: string): Promise<ProviderUsageSnapshot>;
    /** 用量账本（明细表）：窗口筛选后的汇总与最近记录；费用不做估算 */
    usageLedger(filter?: UsageLedgerFilter): Promise<UsageLedger>;
  };
  agent: {
    superConnection?(workspaceId: string): Promise<import("@vela/shared").SuperAgentConnection>;
    inspectSuperRun?(id: string, stop?: boolean): Promise<{ state: string; ticketId?: string; text?: string }>;
    run(request: AgentRunRequest): Promise<{ ok: boolean; code?: string; error?: string }>;
    cancel(sessionId: string): Promise<{ ok: boolean; error?: string }>;
    pause(sessionId: string): Promise<{ ok: boolean; error?: string }>;
    resume(sessionId: string): Promise<{ ok: boolean; error?: string }>;
    /** 手动重试失败/取消的子 Agent（右栏 Agents 面板「重试」按钮）；被拒时带原因码 */
    retrySubAgent(
      sessionId: string,
      agentId: string,
    ): Promise<{ ok: boolean; code?: string; error?: string }>;
    /**
     * 取消单个子 Agent（右栏 Agents 面板「取消」按钮）。
     * 桌面侧 preload 尚未暴露该通道：缺省时调用点按「不支持」如实报失败，
     * 不假装已停止。桌面补上 `agent:cancel-sub-agent` 暴露后自动生效。
     */
    cancelSubAgent?(
      sessionId: string,
      agentId: string,
    ): Promise<{ ok: boolean; code?: string; error?: string }>;
    /** 插入执行：打断当前 run（保留 checkpoint），插入消息优先执行后自动恢复原 run */
    insert(sessionId: string, text: string): Promise<{ ok: boolean; error?: string }>;
    /** 运行中转向：打断当前 run，新指示以最高权重先执行后按新方向恢复原任务 */
    steer(sessionId: string, text: string): Promise<{ ok: boolean; error?: string }>;
    resolveApproval(
      sessionId: string,
      decision: ToolApprovalDecision,
    ): Promise<{ ok: boolean; error?: string }>;
    resolveAsk(
      sessionId: string,
      answer: AskUserAnswer,
    ): Promise<{ ok: boolean; error?: string }>;
    getSettings(): Promise<AgentSettings>;
    setSettings(partial: Partial<AgentSettings>): Promise<AgentSettings>;
    listSkills(): Promise<SkillSummary[]>;
    /** 技能调用 tag 弹窗：技能目录文件枚举 */
    skillFiles(dir: string): Promise<SkillFileInfo[]>;
    /** 技能面板：读技能目录里的 panel.json（无清单/越权返回 null，渲染层回退不显示） */
    skillPanel(dir: string): Promise<SkillPanelInfo | null>;
    /** 技能调用 tag 弹窗：读取技能目录内单个文件（主进程做越权/二进制/大小校验） */
    readSkillFile(dir: string, path: string): Promise<SkillFileContent>;
    /** 会话文件快照：writeFile/editFile 写入前的原文件备份清单（最新在前） */
    listCheckpoints(sessionId: string): Promise<FileCheckpoint[]>;
    /** 按轮（run）分组的改动摘要：每轮文件数与撤销状态，最新一轮在前 */
    listTurnCheckpoints(sessionId: string): Promise<TurnCheckpointGroup[]>;
    /** 撤销一轮改动：恢复该轮改前副本（新建文件移除）；applied/skipped 为处理计数 */
    undoTurn(
      sessionId: string,
      run: number,
    ): Promise<{ ok: boolean; error?: string; applied?: number; skipped?: number }>;
    /** 重新套用已撤销的一轮：恢复该轮改后副本 */
    reapplyTurn(
      sessionId: string,
      run: number,
    ): Promise<{ ok: boolean; error?: string; applied?: number; skipped?: number }>;
    /** 把指定快照恢复回工作区原路径 */
    restoreCheckpoint(
      sessionId: string,
      checkpointId: string,
    ): Promise<{ ok: boolean; error?: string }>;
    /** 删除一轮快照记录与备份文件（只清磁盘占用，不动工作区文件） */
    deleteTurnCheckpoints(
      sessionId: string,
      run: number,
    ): Promise<{ ok: boolean; error?: string; removed?: number }>;
    pickDirectory(): Promise<string | null>;
    promptPresets(): Promise<PromptPreset[]>;
    /** 外部 CLI 探测：path 为 null 表示本机未安装 */
    cliRuntimes(): Promise<Array<{ id: CliRuntimeId; label: string; command: string; path: string | null; structured: boolean }>>;
    sandboxDir(): Promise<string>;
    rebuildSandbox(projectPath: string): Promise<{ ok: boolean; dir?: string; error?: string }>;
    /** 网络搜索供应商 Key 配置状态（masked 为脱敏预览，仅设置页展示用） */
    webSearchStatus(): Promise<WebSearchStatus>;
    /** 保存/清除供应商 Key（null 或空串清除）；返回保存后的最新状态 */
    setWebSearchKey(
      provider: WebSearchApiProviderId,
      key: string | null,
    ): Promise<WebSearchStatus>;
    onSettingsChanged(handler: (settings: AgentSettings) => void): () => void;
    onEvent(handler: (event: AgentStreamEvent) => void): () => void;
  };
  cache: {
    savePaste(payload: {
      name: string;
      mime?: string;
      data: ArrayBuffer | Uint8Array;
    }): Promise<{ ok: boolean; path?: string; error?: string }>;
    roots(): Promise<{ root: string; paste: string; screenshots: string }>;
    clearTemporary(): Promise<{ ok: boolean; error?: string }>;
  };
  plugins: {
    list(): Promise<import("@vela/shared").LocalPlugin[]>;
    setEnabled(id: string, revision: string, enabled: boolean): Promise<import("@vela/shared").LocalPlugin[]>;
    install(sourceDir: string): Promise<import("@vela/shared").LocalPlugin[]>;
    uninstall(id: string, revision: string): Promise<import("@vela/shared").LocalPlugin[]>;
  };
  skills: {
    marketSearch(query: string): Promise<{
      ok: boolean;
      items: import("@vela/shared").SkillMarketHit[];
      error?: string;
    }>;
    marketInstall(hit: import("@vela/shared").SkillMarketHit): Promise<{
      ok: boolean;
      dir?: string;
      error?: string;
    }>;
    marketCheckUpdates(skills: import("@vela/shared").SkillSummary[]): Promise<{
      ok: boolean;
      items: import("@vela/shared").SkillUpdateInfo[];
      error?: string;
    }>;
    marketUpdate(skill: import("@vela/shared").SkillSummary): Promise<{
      ok: boolean;
      dir?: string;
      error?: string;
    }>;
    uninstall(skill: import("@vela/shared").SkillSummary): Promise<{
      ok: boolean;
      error?: string;
    }>;
    analyze(req: {
      providerId: string;
      modelId: string;
    }): Promise<{ ok: boolean; report?: string; error?: string }>;
    /** 订阅一键分析的流式增量（skills:analyze 期间 main 定向推送） */
    onAnalyzeEvent(handler: (event: { text: string }) => void): () => void;
    userRoot(): Promise<string>;
  };
  mcp: {
    list(): Promise<McpServerStatus[]>;
    scan(workspaceRoot?: string): Promise<McpDiscoveredServer[]>;
    setServers(servers: McpServerConfig[]): Promise<McpServerStatus[]>;
    /** 发起浏览器 OAuth 授权；成功返回最新状态列表，失败 reject 中文错误 */
    authorize(serverId: string): Promise<McpServerStatus[]>;
  };
  experts: {
    list(): Promise<ExpertProfile[]>;
    save(experts: ExpertProfile[]): Promise<ExpertProfile[]>;
    templates(): Promise<ExpertProfile[]>;
    /** AI 自动配置：为每个专家选模型并改写角色指令（只出建议，不落盘） */
    aiAutoConfig(target: ExpertAiTarget): Promise<ExpertAiSuggestion[]>;
    /** 单专家角色指令优化（只出建议，不落盘） */
    aiOptimize(expertId: string, target: ExpertAiTarget): Promise<ExpertAiOptimizedPrompt>;
  };
  teams: {
    list(): Promise<ExpertTeam[]>;
    save(teams: ExpertTeam[]): Promise<ExpertTeam[]>;
    delete(id: string): Promise<ExpertTeam[]>;
  };
  /** 多 Agent 群聊（讨论）：成员只讨论、不执行工具，结论需用户确认后才转任务 */
  discussions: {
    listTeams(sessionId: string): Promise<SessionTeam[]>;
    onTeamUpdated(handler: (team: SessionTeam) => void): () => void;
    create(input: CreateDiscussionInput): Promise<Discussion>;
    list(sessionId: string): Promise<DiscussionSummary[]>;
    get(id: string): Promise<Discussion | null>;
    cancel(id: string): Promise<Discussion>;
    /** 提前结束并总结（用已完成发言出结论） */
    finish(id: string): Promise<Discussion>;
    retrySummary(id: string): Promise<Discussion>;
    /** 订阅状态摘要变化；返回取消订阅 */
    onUpdated(handler: (summary: DiscussionSummary) => void): () => void;
  };
  memory: {
    /** 对话记忆（对照 Nomi）：摘要 / 事实 / 档案 / 设置，与设备备注各自独立 */
    conversations: {
      state(): Promise<ConversationMemoryState>;
      list(query?: string): Promise<ConversationMemoryList>;
      ingest(
        sessionId: string,
        messages: MemoryIngestMessage[],
        options?: { force?: boolean },
      ): Promise<MemoryIngestResult>;
      updateEpisode(
        id: string,
        patch: { title?: string; summary?: string; pinned?: boolean },
      ): Promise<ConversationMemoryList>;
      upsertFact(input: { id?: string; text: string; kind: string; pinned?: boolean }): Promise<ConversationMemoryList>;
      remove(kind: "episode" | "fact", id: string): Promise<ConversationMemoryList>;
      persona(): Promise<string>;
      setPersona(text: string): Promise<{ ok: boolean }>;
      setSettings(patch: Partial<ConversationMemorySettings>): Promise<ConversationMemoryState>;
      exportAll(format: "json" | "md"): Promise<{ ok: boolean; path?: string; error?: string }>;
      clear(): Promise<ConversationMemoryList>;
      /** 对话摘要整固预览：只算 diff 不落盘；失败返回 {ok:false, error} */
      consolidateEpisodesPreview(
        providerId: string,
        modelId: string,
      ): Promise<EpisodeConsolidationResult>;
      /** 应用对话摘要整固：按 id 只写 title/summary，其余字段以磁盘为准 */
      applyEpisodesConsolidation(after: MemoryEpisode[]): Promise<EpisodeConsolidationApplyResult>;
      /** 用户档案整固预览：纯文本整理，不落盘 */
      consolidatePersonaPreview(
        providerId: string,
        modelId: string,
      ): Promise<PersonaConsolidationResult>;
      /** 应用用户档案整固：expected 为预览时原文，磁盘已变更时拒绝覆盖 */
      applyPersonaConsolidation(
        text: string,
        expected?: string,
      ): Promise<PersonaConsolidationApplyResult>;
      onChanged(handler: () => void): () => void;
    };
    /** 设备域只含分类索引（数量 + 摘要），正文走 notes() 按需读取 */
    get(): Promise<MemoryView>;
    /** 按分类读取备注正文（category 缺省 = 该域全部） */
    notes(scope: MemoryScope, category?: MemoryCategory): Promise<MemoryNote[]>;
    mergeNotesIntoFacts(): Promise<ConversationMemoryList>;
    addNote(scope: MemoryScope, text: string, category?: MemoryCategory): Promise<MemoryView>;
    removeNote(scope: MemoryScope, id: string): Promise<MemoryView>;
    collect(): Promise<MemoryView>;
    /** 整固预览：模型算 diff 不落盘；失败返回 {ok:false, error}，绝不动原始数据 */
    consolidatePreview(scope: MemoryScope, providerId: string, modelId: string): Promise<MemoryConsolidationResult>;
    /** 应用整固：把预览确认过的 notes 原子写回（临时文件 + rename） */
    applyConsolidation(
      scope: MemoryScope,
      notes: Array<{ id: string; text: string; createdAt: number }>,
    ): Promise<MemoryView>;
  };
  sync: {
    upload(): Promise<SyncResult>;
    download(): Promise<SyncResult>;
    exportFile(password: string): Promise<{ ok: boolean; canceled?: boolean; error?: string }>;
    previewImport(password: string): Promise<{
      ok: boolean;
      canceled?: boolean;
      error?: string;
      preview?: { sections: Array<{ id: string; label: string; count: number }> };
    }>;
    applyImport(sectionIds: string[]): Promise<{ ok: boolean; error?: string }>;
  };
  workspace: {
    listFiles(cwd?: string): Promise<WorkspaceFile[]>;
    readDir(cwd: string | undefined, relPath: string): Promise<DirEntry[] | null>;
    readFile(cwd: string | undefined, relPath: string): Promise<ReadFileResult | null>;
    /** 文件预览：图片 data URL / 文本截断 / 二进制 unsupported；path 可为绝对路径 */
    previewFile(cwd: string | undefined, path: string): Promise<FilePreview | null>;
    writeFile(
      cwd: string | undefined,
      relPath: string,
      content: string,
    ): Promise<{ ok: boolean; error?: string }>;
    /** 重命名文件/目录（同目录改名；目标已存在报错）。区别于工作区分组的 rename。 */
    renameEntry(
      cwd: string | undefined,
      relPath: string,
      newName: string,
    ): Promise<{ ok: boolean; error?: string }>;
    /** 删除到系统废纸篓（跨平台 shell.trashItem） */
    trash(cwd: string | undefined, relPath: string): Promise<{ ok: boolean; error?: string }>;
    /** 递归复制到目标目录；同目录粘贴自动生成「name 副本」 */
    copy(
      cwd: string | undefined,
      srcRel: string,
      destDirRel: string,
    ): Promise<{ ok: boolean; error?: string }>;
    list(): Promise<WorkspaceGroup[]>;
    create(): Promise<Workspace | null>;
    pin(id: string, pinned: boolean): Promise<WorkspaceGroup[]>;
    archive(id: string, archived: boolean): Promise<WorkspaceGroup[]>;
    rename(id: string, name: string): Promise<WorkspaceGroup[]>;
    remove(id: string): Promise<WorkspaceGroup[]>;
  };
  session: {
    create(workspaceId: string | null, id?: string): Promise<SessionRecord>;
    root(id: string): Promise<string | null>;
    worktree(id: string): Promise<SessionWorktree | null>;
    createWorktree(id: string): Promise<{ ok: boolean; worktree?: SessionWorktree; error?: string }>;
    removeWorktree(id: string): Promise<{ ok: boolean; error?: string }>;
    /** 会话迁移到其它工作区/公共区（composer 底栏选择器） */
    setWorkspace(id: string, workspaceId: string | null): Promise<void>;
    /** 会话级模型覆盖；null 表示跟随全局默认模型 */
    setModel(id: string, providerId: string | null, modelId: string | null): Promise<void>;
    /** Plan/Act 阶段模型覆盖；null 表示沿用会话模型。 */
    setPhaseModel(id: string, phase: "plan" | "act", providerId: string | null, modelId: string | null): Promise<void>;
    /** P/A 双模型开关（会话级）；关闭后只用会话模型，阶段模型配置保留 */
    setPairMode(id: string, enabled: boolean): Promise<void>;
    /** 会话底座：null = API 模型；'claude'/'codex' = 本机外部 CLI（未安装时 main 侧忽略） */
    setRuntimeCli(id: string, runtimeCli: string | null, framework?: import("@vela/shared").AgentFrameworkId): Promise<void>;
    /** 外部 CLI 续聊绑定（只读，按 CLI 取槽位）：null = 该底座还没绑定 */
    getCliBinding(id: string, runtime: CliRuntimeId): Promise<SessionCliBinding | null>;
    /** 该会话全部 CLI 槽位（key = 产生厂商会话的 CLI）；空对象 = 都没有绑定 */
    listCliBindings(id: string): Promise<SessionCliBindingMap>;
    /** 清除续聊绑定：传 runtime 只清该底座，不传清空全部 */
    clearCliBinding(id: string, runtime?: CliRuntimeId): Promise<void>;
    /** 会话模式（interactive/plan/autopilot）；plan 批准后 main 自动切回 interactive */
    setMode(id: string, mode: SessionMode): Promise<void>;
    /** 会话目标（Goals 目标模式）；null 表示清除目标 */
    setGoal(id: string, goal: SessionGoal | null): Promise<void>;
    /** 当前目标累计用量；按会话及目标文本持久化。 */
    getGoalRuntime(id: string): Promise<SessionGoalRuntime | null>;
    open(id: string): Promise<{
      session: SessionRecord;
      messages: ChatMessage[];
      taskLists?: Array<{ version: number; items: import("@vela/shared").TaskItem[]; createdAt?: number }>;
    } | null>;
    history?(id: string): Promise<{ session: SessionRecord; messages: HistoryMessage[] } | null>;
    /** 不改变当前可见浏览器 scope 的后台只读快照。 */
    snapshot(id: string): Promise<{
      session: SessionRecord;
      messages: ChatMessage[];
      taskLists?: Array<{ version: number; items: import("@vela/shared").TaskItem[]; createdAt?: number }>;
    } | null>;
    /** 只提醒后台会话；主进程跳过已有独立通知的计划任务会话。 */
    notify(id: string, body: string): Promise<void>;
    /** 全局会话搜索（侧栏）：标题 + 消息内容命中，标题命中优先；空词返回空列表 */
    search(query: string, limit?: number): Promise<SessionRecord[]>;
    /** 渲染层自建消息落库（上下文压缩摘要卡）；main 侧会校验并拒绝非法载荷 */
    appendMessage(
      sessionId: string,
      message: ChatMessage,
    ): Promise<{ ok: boolean; error?: string }>;
    /** 编辑插入/重试分叉：删除该时刻起的落库消息 */
    trimMessages(
      sessionId: string,
      fromCreatedAt: number,
    ): Promise<{ ok: boolean; error?: string }>;
    rename(id: string, title: string): Promise<void>;
    /** 自动会话标题：main 侧用模型生成，失败返回 null（渲染层保留现有标题） */
    autoTitle(firstUserMessage: string, assistantReply?: string): Promise<string | null>;
    setDraft(id: string, draft: string): Promise<void>;
    pin(id: string, pinned: boolean): Promise<void>;
    archive(id: string, archived: boolean): Promise<void>;
    remove(id: string): Promise<void>;
    /** 会话导出：主进程按格式渲染并弹保存框；取消返回 { ok, canceled } */
    exportSession(
      id: string,
      format: SessionExportFormat,
      options?: SessionExportOptions,
    ): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }>;
    /** 从某条消息分叉出新会话（复制该消息及之前的对话，原会话不变） */
    fork(
      id: string,
      messageId: string,
    ): Promise<{ ok: boolean; sessionId?: string; messageCount?: number; error?: string }>;
    /** CLI `zen-cli open <sessionId>`：主进程广播请求，渲染层切到目标会话 */
    onOpenRequest(handler: (sessionId: string) => void): () => void;
  };
  workflow: {
    list(sessionId: string): Promise<Array<{ id: string; name: string; current_version: number; created_at: number }>>;
    listRuns(sessionId: string): Promise<WorkflowRunSummary[]>;
    /** 当前会话可用的工具清单（内置 + 已启用 MCP），供工具节点选择 */
    listTools(sessionId: string): Promise<Array<{ name: string; description: string }>>;
    open(id: string, sessionId: string, version?: number): Promise<WorkflowDefinition | null>;
    save(name: string, snapshot: WorkflowSnapshot, sessionId: string, id?: string): Promise<{ id: string; version: number }>;
    start(workflowId: string, sessionId: string): Promise<WorkflowRun | null>;
    get(id: string, sessionId: string): Promise<WorkflowRun | null>;
    resume(id: string, sessionId: string): Promise<WorkflowRun | null>;
    cancel(id: string, sessionId: string): Promise<{ ok: boolean; status: string }>;
    review(id: string, decision: boolean | "skip" | "retry", sessionId: string, confirmation?: string): Promise<WorkflowRun | null>;
  };
  pathForFile(file: File): string;
  browser: {
    newTab?(): Promise<BrowserStatus>;
    selectTab?(id: string): Promise<BrowserStatus>;
    closeTab?(id: string): Promise<BrowserStatus>;
    /** 校正当前工作区的内嵌浏览器 scope（会话切换确认后由 chat store 同步） */
    setScope(scope: string): void;
    status(): Promise<BrowserStatus>;
    ensureRunning(): Promise<BrowserStatus>;
    stop(): Promise<BrowserStatus>;
    setBounds(bounds: BrowserViewBounds | null, visible?: boolean): Promise<BrowserStatus>;
    setVisible(visible: boolean): Promise<BrowserStatus>;
    setOverlaySuppressed(suppressed: boolean): Promise<BrowserStatus>;
    captureFrame(): Promise<string | null>;
    open(url: string): Promise<BrowserOpenResult>;
    goBack(): Promise<BrowserActionResult>;
    goForward(): Promise<BrowserActionResult>;
    reload(ignoreCache?: boolean): Promise<BrowserActionResult>;
    openExternal(url?: string): Promise<{ ok: boolean; error?: string }>;
    /** 站点图标（主进程抓取 + 缓存）：返回 data URL，取不到为 null，由 UI 回退占位 */
    favicon(url: string): Promise<string | null>;
    focusHost(): Promise<{ ok: boolean }>;
    debug(): Promise<Record<string, unknown>>;
    snapshot(): Promise<BrowserSnapshot>;
    extract(): Promise<BrowserExtractResult>;
    click(selector: string): Promise<BrowserActionResult>;
    type(
      selector: string,
      text: string,
      options?: { submit?: boolean },
    ): Promise<BrowserActionResult>;
    console(limit?: number): Promise<{ entries: BrowserConsoleEntry[] }>;
    performance(): Promise<BrowserPerformanceMetrics>;
    screenshot(): Promise<BrowserScreenshotResult>;
    evaluate(expression: string): Promise<BrowserEvalResult>;
    annotationFrame(input?: BrowserAnnotationScroll): Promise<BrowserAnnotationFrame>;
    annotationHit(input: BrowserAnnotationHit): Promise<BrowserElementRef | null>;
    pickStart(): Promise<{ ok: boolean; error?: string }>;
    pickStop(): Promise<{ ok: boolean }>;
    getSettings(): Promise<BrowserSettings>;
    setSettings(partial: Partial<BrowserSettings>): Promise<BrowserSettings>;
    pipEnter(): Promise<BrowserStatus>;
    pipExit(): Promise<BrowserStatus>;
    pipHide(): Promise<BrowserStatus>;
    onStatus(handler: (status: BrowserStatus) => void): () => void;
    onElementPicked(handler: (ref: BrowserElementRef) => void): () => void;
    /** 本机可导入的系统浏览器（存在数据文件的才返回） */
    importSources(): Promise<BrowserImportSource[]>;
    importBookmarks(
      sourceId: BrowserImportSourceId,
    ): Promise<{ ok: boolean; bookmarks: ImportedBookmark[]; error?: string }>;
    importHistory(
      sourceId: BrowserImportSourceId,
    ): Promise<{ ok: boolean; entries: BrowserHistoryItem[]; error?: string }>;
    /** 导入密码：主进程弹文件框选浏览器导出的 CSV */
    importPasswordsCsv(): Promise<PasswordImportResult>;
    importPasswordsFromSource(sourceId: BrowserImportSourceId): Promise<PasswordImportResult>;
    listPasswords(): Promise<StoredPasswordEntry[]>;
    /** 取单条明文密码（复制按钮触发） */
    revealPassword(id: string): Promise<string | null>;
    fillPassword(id: string): Promise<BrowserActionResult & { filled?: boolean }>;
    removePassword(id: string): Promise<boolean>;
    clearPasswords(): Promise<boolean>;
  };
  terminal: {
    shell(): Promise<TerminalShellInfo>;
    /** 系统终端字体（含 Nerd Font 回退栈） */
    font(): Promise<import("@vela/shared").TerminalFontSettings>;
    list(): Promise<TerminalSessionInfo[]>;
    listActivities(): Promise<TerminalActivity[]>;
    create(options?: {
      cwd?: string;
      cols?: number;
      rows?: number;
      shell?: string;
      ownerSessionId?: string;
    }): Promise<TerminalCreateResult>;
    write(sessionId: string, data: string, ownerSessionId?: string): Promise<{ ok: boolean }>;
    resize(sessionId: string, cols: number, rows: number): Promise<{ ok: boolean }>;
    kill(sessionId: string): Promise<{ ok: boolean }>;
    openExternal(cwd?: string): Promise<{ ok: boolean; opener?: string; error?: string }>;
    onData(handler: (event: PtyDataEvent) => void): () => void;
    onExit(handler: (event: PtyExitEvent) => void): () => void;
    onActivity(handler: (event: TerminalActivity) => void): () => void;
  };
  /** 长驻服务（runTerminal 起的 dev server 等）：主进程进程组跟踪，可关闭 */
  services: {
    list(): Promise<AgentServiceInfo[]>;
    /** 真实进程指标采样；读不到的 pid 不会出现在结果里 */
    stats(pids: number[]): Promise<ProcessStat[]>;
    kill(id: string, force?: boolean): Promise<{ ok: boolean; error?: string }>;
    killProcess(sessionId: string, toolCallId: string, force?: boolean): Promise<{ ok: boolean; error?: string }>;
    onChange(handler: (services: AgentServiceInfo[]) => void): () => void;
  };
  /** 聊天区图片背景：主进程负责选图、校验与复制，渲染层只拿文件名与 data URL */
  themeImage: {
    pick(): Promise<ThemeImagePickResult>;
    read(id: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }>;
    clear(id: string): Promise<{ ok: boolean; error?: string }>;
    exists(id: string): Promise<boolean>;
  };
  /** 主题包导入/导出：兼容 nomi 的 .nomitheme.json 与 .nomitheme（ZIP） */
  themePack: {
    import(): Promise<{ ok: boolean; canceled?: boolean; pack?: CustomThemePack; error?: string }>;
    export(theme: CustomTheme): Promise<{ ok: boolean; canceled?: boolean; error?: string }>;
  };
  /** 生图与本地素材库（~/.zen/images，每条记录带绝对路径可直接作会话附件） */
  images: {
    generate(input: ImageGenerateInput): Promise<ImageGenerateResult>;
    list(): Promise<GeneratedImageRecord[]>;
    read(id: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }>;
    remove(id: string): Promise<{ ok: boolean; error?: string }>;
    cancel(): Promise<{ ok: boolean }>;
  };
  /** 飞书桥接：lark-cli 网关状态（lark:status / lark:changed，main 侧托管启停） */
  lark: {
    status(refresh?: boolean): Promise<LarkStatus>;
    installCli(): Promise<{ ok: boolean; error?: string }>;
    onChanged(handler: (status: LarkStatus) => void): () => void;
    /** 发起飞书登录（lark-cli device flow）；各阶段经 onLoginEvent 推送 */
    login(): Promise<void>;
    cancelLogin(): Promise<void>;
    /** 设置页发送测试问询卡片（验证卡片按钮回调链路） */
    testAskCard(): Promise<{ ok: boolean; error?: string }>;
    onLoginEvent(handler: (event: LarkLoginEvent) => void): () => void;
    /** 入站群消息（顶部渠道浮层展示用；不含任何指令执行语义） */
    onChannelMessage(handler: (message: LarkChannelMessage) => void): () => void;
  };
  remote: {
    getConfig(): Promise<RemoteStatus>;
    setConfig(input: { enabled?: boolean; relayUrl?: string; deviceName?: string }): Promise<RemoteStatus>;
    requestPairCode(): Promise<{ code: string; expiresAt: number }>;
    revoke(): Promise<RemoteStatus>;
    /** 切换已配对手机档位：降级时桌面会断开手机现有连接 */
    setAccess(access: "view" | "operate"): Promise<RemoteStatus>;
    onStatus(handler: (status: RemoteStatus) => void): () => void;
  };
  /** 定时/计划任务：到点自动在目标工作区运行 agent 并通知 */
  /** 持续任务：CRUD、执行控制、执行记录与实时事件 */
  tasks: {
    list(): Promise<TaskListResult>;
    get(id: string): Promise<{ task: Task; attempts: TaskAttempt[]; queue?: TaskQueueInfo } | null>;
    journal(id: string): Promise<TaskJournalEntry[]>;
    create(input: TaskInput): Promise<Task | { error: string }>;
    update(patch: { id: string } & Partial<TaskInput>): Promise<Task | { error: string }>;
    runNow(id: string): Promise<{ ok: boolean; error?: string }>;
    pause(id: string): Promise<Task | null>;
    resume(id: string): Promise<Task | null>;
    cancel(id: string): Promise<Task | null>;
    accept(id: string): Promise<Task | null>;
    /** 批准当前计划：未批准前不能执行、不能验收；expectedAttemptId 对不上按 stale 拒绝 */
    approvePlan(id: string, expectedAttemptId?: string): Promise<Task | { error: string } | null>;
    /** 计划状态（生成中 / 待批准 / 已批准 / 失效）：只读，前端不自己推断 */
    planState(id: string): Promise<TaskPlanState | null>;
    /** 重做：结束态重新排队，换新锚会话与新 worktree（旧 worktree 保留） */
    redo(id: string): Promise<Task | null>;
    reject(id: string, feedback: string): Promise<Task | null>;
    archive(id: string): Promise<Task | null>;
    unarchive(id: string): Promise<Task | null>;
    ack(id: string): Promise<Task | null>;
    remove(id: string): Promise<{ ok: boolean }>;
    decide(id: string, approve: boolean, text?: string): Promise<Task | null>;
    onEvent(handler: (event: TaskStreamEvent) => void): () => void;
  };
  /** 工作集成（首期：飞书任务收集与推进） */
  workIntegration: {
    status(): Promise<WorkIntegrationStatus>;
    setSettings(patch: Partial<WorkIntegrationSettings>): Promise<WorkIntegrationSettings>;
    /** 飞书文档地址（多条）严格保存：非法 URL / 间隔过小 / 超上限回 ok:false，不静默丢弃 */
    setDocSources(docSources: WorkDocSource[]): Promise<WorkDocSourcesSaveResult>;
    /** 旧名兼容：与 setDocSources 同一条通道 */
    setSources(sources: WorkLinkSource[]): Promise<WorkDocSourcesSaveResult>;
    /**
     * 自动查询时段（查询周期 + 起止时间）严格保存：格式错 / 结束不晚于开始 /
     * 每周每月没选日期 / 间隔 < 15 分钟都整体拒绝并回 error。
     * intervalMinutes 可选：只改时段时不必重复传间隔。
     */
    setSchedule(
      schedule: WorkSchedule,
      intervalMinutes?: number,
    ): Promise<{
      ok: boolean;
      error?:
        | "invalid_input"
        | "invalid_frequency"
        | "invalid_time"
        | "invalid_weekdays"
        | "invalid_month_days"
        | "interval_too_small";
      settings: WorkIntegrationSettings;
    }>;
    /** 可读取的飞书项目空间列表（「最近访问」口径）；失败回原因码 + 提示，不冒充空列表 */
    listProjects(): Promise<WorkProjectListResult>;
    /** 选中的飞书项目空间（simple_name / project_key）+ 展示名；projectKey 传 null 表示清除 */
    setProject(
      projectKey: string | null,
      projectName?: string | null,
    ): Promise<WorkProjectSaveResult>;
    runNow(): Promise<{ ok: boolean; error?: string }>;
    listRuns(limit?: number): Promise<WorkCollectRun[]>;
    listItems(filter?: WorkItemFilter): Promise<WorkItem[]>;
    listItemsPage(input?: WorkItemPageQuery): Promise<WorkItemPageResult>;
    setItemStatus(itemId: string, status: WorkItemStatus): Promise<WorkItem | null>;
    /** 人工纠正分类（只改本地收集项） */
    setItemKind(itemId: string, kind: WorkItemKind): Promise<WorkItem | null>;
    deleteItem(itemId: string): Promise<WorkItemDeleteResult>;
    assignWorkspace(itemId: string, workspacePath: string): Promise<WorkItem | null>;
    advance(
      itemId: string,
      sessionStrategy?: WorkAdvanceSessionStrategy,
    ): Promise<{ ok: boolean; sessionId?: string; reason?: string }>;
    /**
     * 「整理用模型」连通性自检（用户点「测试」才调用，一次极小补全）。
     * 不传参数测已保存的整理模型（未设置则测全局默认）；只回结论与目标标识，不含正文。
     */
    checkExtractModel(input?: {
      providerId: string;
      modelId: string;
    }): Promise<WorkExtractModelCheckResult>;
    listMemory(): Promise<WorkIntegrationMemoryEntry[]>;
    saveMemory(input: WorkIntegrationMemoryInput): Promise<WorkMemorySaveResult>;
    removeMemory(id: string): Promise<{ ok: boolean }>;
    listRepositories(): Promise<WorkRepositoryMemory>;
    refreshRepositories(): Promise<WorkRepositoryMemory>;
    updateRepository(input: WorkRepositoryUpdateInput): Promise<{ ok: boolean }>;
    onChanged(handler: (status: WorkIntegrationStatus) => void): () => void;
    onItemsChanged(handler: () => void): () => void;
    onRunEvent(handler: (event: WorkCollectEvent) => void): () => void;
  };
  scheduler: {
    list(): Promise<ScheduledTask[]>;
    /** 某任务的运行历史（新→旧；展开任务卡历史时拉取） */
    listRuns(taskId: string): Promise<ScheduledTaskRun[]>;
    create(input: ScheduledTaskInput): Promise<ScheduledTask | { error: string }>;
    update(
      id: string,
      patch: Partial<ScheduledTaskInput>,
    ): Promise<ScheduledTask | null | { error: string }>;
    remove(id: string): Promise<{ ok: boolean }>;
    toggle(id: string, enabled: boolean): Promise<ScheduledTask | null>;
    /** 立即执行一次（不看 enabled 与调度周期），运行状态走 onRunEvent */
    runNow(id: string): Promise<{ ok: boolean; error?: string }>;
    onChanged(handler: (tasks: ScheduledTask[]) => void): () => void;
    onRunEvent(handler: (event: ScheduledTaskRunEvent) => void): () => void;
  };
  /** 可选功能目录（运行时分发）：目录 + probe 结果 */
  features: {
    list(): Promise<import("@vela/shared").FeatureCatalogResult>;
  };
  /** 语音输入（ASR）：点击开始/结束，转写文本回填输入框 */
  voice: {
    probe(): Promise<AbilityProbe>;
    start(locale?: string, workspaceName?: string): Promise<VoiceStartResult>;
    stop(): Promise<VoiceTranscribeResult>;
    cancel(): Promise<void>;
    openSettings(permission: "speech" | "microphone"): Promise<void>;
    onLevel(handler: (value: number) => void): () => void;
    onEnded(handler: () => void): () => void;
    /** 录音期间实时中间结果（partial 字幕）；返回取消订阅函数 */
    onPartial(handler: (text: string) => void): () => void;
  };
  /** TTS 播报：助手消息「朗读」；stop 打断当前播报 */
  tts: {
    probe(): Promise<AbilityProbe>;
    speak(text: string, options?: TtsSpeakOptions): Promise<{ ok: boolean; error?: string }>;
    stop(): Promise<{ ok: boolean }>;
    /** 播报结束推送（自然读完/打断/出错）：复位朗读按钮状态 */
    onEnded(handler: () => void): () => void;
  };
  /** OCR：图片附件「识别文字」，结果回填输入框 */
  ocr: {
    probe(): Promise<AbilityProbe>;
    recognize(imagePath: string): Promise<OcrResult>;
  };
  /** CUA 桌面自动化：agent 工具域（cuaEnabled 总开关控制），此处仅 probe */
  cua: {
    probe(): Promise<ComputerUseProbe>;
    preview(id: string, token: string): Promise<string | null>;
    state(): Promise<ComputerUseState>;
    stop(id?: string): Promise<CuaActionResult>;
    onChanged(handler: (state: ComputerUseState) => void): () => void;
  };
  /** 异常中心：主进程 + 渲染层运行时报错的统一收集（errors:* IPC） */
  errors: {
    report(payload: ErrorReportPayload): Promise<{ ok: boolean }>;
    list(): Promise<ErrorReportRecord[]>;
    /** ids 缺省清空全部；返回 { ok } */
    clear(ids?: string[]): Promise<{ ok: boolean }>;
    /** 本地启发式分析是否与软件（Zen 自身代码）相关；不可判定返回 null */
    analyze(id: string): Promise<ErrorReportAnalysis | null>;
    /** 异常记录变更广播（无载荷，收到后重新 list） */
    onChanged(handler: () => void): () => void;
  };

  /** 外部 agent 会话（只读）：本机 Claude Code / Codex / Gemini / DSH / Grok 的会话文件 */
  externalSessions: {
    list(): Promise<ExternalSessionsResult>;
    trace(id: string): Promise<ExternalSessionTrace>;
    capabilities(): Promise<ExternalClientCapability[]>;
    send(request: ExternalRunRequest): Promise<ExternalRunStarted | { error: string; blocked?: string }>;
    stop(runId: string): Promise<{ ok: boolean }>;
    onRun(handler: (event: ExternalRunEvent) => void): () => void;
  };

  /** 侧边对话：独立落库，关闭标签只关闭视图 */
  sideChat: {
    list(sessionId: string): Promise<SideChatListResult>;
    create(sessionId: string): Promise<SideChatRecord>;
    save(record: SideChatRecord): Promise<{ ok: boolean; error?: string }>;
    remove(id: string): Promise<{ ok: boolean }>;
    setModel(id: string, model: SideChatModelRef | null, effort: string | null): Promise<{ ok: boolean }>;
    send(id: string, text: string): Promise<{ ok: boolean; error?: string }>;
    stop(id: string): Promise<{ ok: boolean }>;
    onStream(handler: (event: SideChatStreamEvent) => void): () => void;
  };
}
