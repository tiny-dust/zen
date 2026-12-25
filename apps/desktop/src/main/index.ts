import { getSuperAgentConnection } from "./super-agent";
import { cancelRemoteRun, inspectRemoteRun, interruptRemoteRuns, isRemoteRunActive } from "./framework-remote";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";

import { registerMcpRuntime } from "@vela/agent-core";
import { BrowserWindow, app, dialog, ipcMain, nativeImage, shell } from "electron";

import { runAgentRequest, continueLarkChat, startLarkChat, stopCliRun, stopCliRunsForPermissionChange, resolveCliApproval, cancelAgentPreparation, cancelAllAgentPreparations, isAgentPreparing } from "./agent-runner";
import { getAgentServicesRegistry, initAgentServices, shutdownAgentServices } from "./agent-services";
import { registerAgentServicesIpc } from "./agent-services-ipc";
import { registerImageIpc } from "./image-ipc";
import { ensureBuiltinSkills } from "./builtin-skills";
import { setupApplicationMenu } from "./app-menu";
import { registerAgentIpc } from "./agent-ipc";
import { registerGitIpc } from "./git-ipc";
import { registerShellIpc } from "./shell-ipc";
import {
  deleteTurnCheckpoints,
  listFileCheckpoints,
  listTurnCheckpoints,
  reapplyTurnCheckpoints,
  restoreFileCheckpoint,
  undoTurnCheckpoints,
} from "./session-checkpoints";
import { initUserState, loadAppSettings, registerUserIpc } from "./user-ipc";
import { registerThemeImageIpc } from "./theme-image";
import { registerThemePackIpc } from "./theme-pack";
import { registerUpdaterIpc } from "./updater";
import { registerModelIpc } from "./model-ipc";
import { registerPetIpc, restorePetWindow } from "./pet-service";
import { isPetTrayWindow } from "./pet-tray-window";
import { isPetWindow } from "./pet-window";
import { registerExternalSessionsIpc } from "./external-sessions-ipc";
import { stopExternalRunsForPermissionChange } from "./external-resume";
import { registerSideChatIpc, shutdownSideChatRuns } from "./side-chat-ipc";
import { registerSessionIpc } from "./session-ipc";
import { classifyInsertGuard, insertFailureEvents } from "./insert-guard";
import { assertRetryAllowed, cancelSubAgent, clearCancelPending } from "./sub-agent-control";
import { resolvePhaseModel } from "./session-mode";
import { registerWorkflowIpc } from "./workflow-ipc";
import { startGoalReminders, shutdownGoalReminders } from "./goal-reminders";
import { resolveWorkspaceDir } from "./sandbox";
import { resolveSessionWorktreeRoot } from "./session-worktree";
import { registerWorkspaceIpc } from "./workspace-ipc";
import { pluginSkillPaths } from "./codex-plugins";
import { registerMcpIpc, shutdownMcp } from "./mcp-ipc";
import { registerSyncIpc } from "./config-sync";
import { registerBrowserIpc } from "./browser/ipc";
import { setBrowserHostWindowProvider } from "./browser/host-window";
import {
  attachBrowserWindow,
  getBrowserRegistry,
  hideAllBrowserViews,
  releaseBrowserUiBinding,
  shutdownBrowserService,
} from "./browser/service";
import { registerCacheIpc } from "./cache-ipc";
import { registerExpertIpc } from "./expert-ipc";
import { registerTeamIpc } from "./team-ipc";
import { markInterruptedDiscussions } from "./discussion-store";
import { registerDiscussionIpc } from "./discussion-ipc";
import { registerFaviconIpc } from "./favicons";
import { registerSkillsMarketIpc } from "./skills-market";
import { registerTerminalIpc } from "./terminal/ipc";
import { shutdownTerminalService } from "./terminal/service";
import { startCliServer, stopCliServer } from "./cli-server";
import { recordErrorReport, registerErrorReportsIpc } from "./error-reports";
import { registerFeatureCatalogIpc } from "./feature-catalog";
import { ensureSessionCacheDir, initZenDir, loadAgentSettings, zenRoot } from "./zen-dir";
import { migrateLegacyData } from "./startup-migration";
import { initDeviceMemory } from "./memory";
import { registerMemoryIpc } from "./memory-ipc";
import { registerSchedulerIpc, shutdownScheduler } from "./scheduler-ipc";
import { registerTasksIpc, shutdownTasks } from "./tasks-ipc";
import { registerLarkIpc, shutdownLark, syncLarkGatewayWithSettings } from "./lark/ipc";
import {
  notifyWorkIntegrationChanged,
  registerWorkIntegrationIpc,
  shutdownWorkIntegration,
} from "./work-integration/ipc";
import { removeMemory as removeWorkMemory } from "./work-integration/memory";
import { readRemoteAutoAdvance } from "./work-integration/remote";
import { readRemoteWorkMemory, saveRemoteWorkMemory } from "./work-integration/remote-memory";
import {
  deleteItem as deleteRemoteWorkItem,
  getItem as getRemoteWorkItem,
  listItemsPage,
  setItemKind as setRemoteWorkItemKind,
  updateItem as updateRemoteWorkItem,
} from "./work-integration/store";
import { readLarkAuthSnapshot } from "./lark/auth";
import { registerWindowControlsIpc, registerTitleBarOverlayThemeSync, titleBarOverlayOptions } from "./window-controls";
import { registerSystemAbilitiesIpc, shutdownSystemAbilities } from "./abilities/ipc";
import { registerComputerUseIpc, shutdownComputerUse } from "./computer-use-ipc";
import { unregisterAllGlobalShortcuts } from "./global-shortcuts";
import {
  appendMessage, createSession, getSession, getSessionRecord, getWorkspace, listWorkspaceGroups, setSessionArchived, setSessionModel,
} from "./workspace-db";
import { acceptTask, getTaskDetail, getTaskPlanState, listTasks, runTaskNow } from "./tasks/service";
import { getSelection, listProviders } from "./model-db";
import { enabledMcpTools } from "./mcp-ipc";
import { listSkills } from "@vela/skills";
import { RemoteBridge } from "./remote/bridge";
import { launchTarget, legacyTarget, LegacyNavigation } from "./legacy-window";

import type { AgentSessionHandle as AgentSession } from "./agent-process-types";
import { shutdownAgentProcesses, updateAgentProcessesPermissionMode } from "./agent-process";
import { withWorkspaceMutation } from "./workspace-control";
import { registerWorkspaceManagementIpc } from "./workspace-management-ipc";
import { registerManagedServicesIpc, shutdownManagedServices, releaseManagedValidation } from "./managed-services-ipc";
import { archiveSessionWithResources } from "./session-resources";
import { normalizeSessionMode } from "@vela/shared";
import type {
  AgentRunRequest,
  AgentStreamEvent,
  AskUserAnswer,
  SessionRecord,
  ToolApprovalDecision,
} from "@vela/shared";

const sessions = new Map<string, AgentSession>();

// All windows share the same coordinator. A second app instance must not create
// an independent writer/service registry against the same local profile.
const initialTarget = launchTarget(process.argv);
if (!app.requestSingleInstanceLock(initialTarget ? { legacyTarget: initialTarget } : {})) app.exit(0);
const legacyNavigation = new LegacyNavigation(initialTarget);
let workbenchReady = false;
app.on("second-instance", (_event, _argv, _cwd, data) => {
  if (quitCleanupStarted) return;
  const target = legacyTarget((data as { legacyTarget?: unknown } | undefined)?.legacyTarget);
  if (target) legacyNavigation.request(target);
  // A second launch can arrive while IPC and the primary profile are initializing.
  if (!workbenchReady) return;
  const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
});

function isSessionBusy(sessionId: string): boolean {
  if (isAgentPreparing(sessionId) || isRemoteRunActive(sessionId)) return true;
  const state = sessions.get(sessionId)?.getRunState();
  return !!state && (state.runActive || state.waitingApproval || state.waitingAskCount > 0 || state.inserting);
}

/**
 * 手机端「上下文 N%」要用的模型窗口：按桌面同一套阶段模型优先级解析
 * （会话覆盖 → 全局阶段默认 → 全局选择），只读真实配置；解析不出已启用模型或窗口时返回 null，
 * 手机端据此整块不渲染，不做估算。
 */
async function sessionContextWindow(session: SessionRecord): Promise<number | null> {
  const [selection, appSettings, providers] = await Promise.all([
    getSelection(),
    // 设置读取失败不阻塞手机端：回落到会话模型，与 agent-runner 的降级一致。
    loadAppSettings().catch(() => null),
    listProviders(),
  ]);
  const picked = resolvePhaseModel(
    session,
    normalizeSessionMode(session.mode),
    {
      providerId: session.modelProviderId || selection.providerId,
      modelId: session.modelId || selection.modelId,
    },
    appSettings ? { planModel: appSettings.planModel, actModel: appSettings.actModel } : undefined,
  );
  const provider = providers.find((item) => item.id === picked.providerId && item.enabled);
  const model = provider?.models.find((item) => item.id === picked.modelId && item.enabled);
  const window = model?.capabilities?.contextWindow;
  return typeof window === "number" && Number.isSafeInteger(window) && window > 0 ? window : null;
}

const remote = new RemoteBridge({
  file: join(zenRoot(), "remote-device.json"),
  broadcast,
  listGroups: listWorkspaceGroups,
  getSession,
  createSession,
  isBusy: (id) => {
    const state = sessions.get(id)?.getRunState();
    return Boolean(state && (state.runActive || state.waitingApproval || state.waitingAskCount > 0 || state.inserting));
  },
  resolveAsk: (id, askId, answer) => sessions.get(id)?.resolveAsk(askId, answer) ?? false,
  continueChat: (id, text, send, onFinished) => continueLarkChat(id, text, sessions, send, onFinished),
  // App 目录：只给已启用供应商/模型、已安装技能、已启用 MCP 工具；密钥与 MCP 配置不出主进程
  listCatalog: async () => {
    const settings = await loadAgentSettings();
    const [providers, skills, tools] = await Promise.all([
      listProviders(),
      pluginSkillPaths(settings.skillExtraPaths).then(listSkills).catch(() => []),
      enabledMcpTools().catch(() => []),
    ]);
    return {
      models: providers.filter((provider) => provider.enabled).flatMap((provider) =>
        provider.models.filter((model) => model.enabled).map((model) => ({
          providerId: provider.id, modelId: model.id, label: model.name || model.id, providerName: provider.name,
        }))),
      skills: skills.map((skill) => ({ name: skill.name, description: skill.description })),
      tools: tools.map((tool) => ({ server: tool.serverName, name: tool.name, description: tool.description ?? "" })),
    };
  },
  setSessionModel: (id, providerId, modelId) => setSessionModel(id, providerId, modelId),
  // 手机任务命令面：直接转给任务服务，门禁语义与桌面 IPC 一致（不另开队列）
  listTasks,
  getTaskDetail,
  getTaskPlanState,
  runTaskNow,
  acceptTask,
  // 手机只能归档；取消归档不在本批登记的动作里
  archiveSession: (id) => archiveSessionWithResources(id, true),
  // 手机端上下文占比：真实模型窗口，解析不出就 null（中继只转发数值，不转发模型配置）
  contextWindowTokens: sessionContextWindow,
  // 飞书收集任务只读视图：owner 只取桌面当前登录身份，手机传来的身份一律忽略
  readWorkOwner: async () => {
    const auth = await readLarkAuthSnapshot();
    return auth.available ? auth.userOpenId : null;
  },
  listWorkItemPage: (ownerOpenId, input) => listItemsPage(ownerOpenId, input),
  getWorkItem: getRemoteWorkItem,
  workAutoAdvance: readRemoteAutoAdvance,
  // 手机端写操作：完成走同一状态机（pending_confirm → done 允许），分类/删除复用桌面 store 实现，
  // 都不触达飞书原消息；owner 由 bridge 从桌面登录态取得，手机传入的身份字段一律忽略。
  completeWorkItem: (ownerOpenId, id) => {
    const item = updateRemoteWorkItem(ownerOpenId, id, { status: "done" });
    if (item) notifyWorkIntegrationChanged();
    return Boolean(item);
  },
  setWorkItemKind: (ownerOpenId, id, kind) => {
    const item = setRemoteWorkItemKind(ownerOpenId, id, kind);
    if (item) notifyWorkIntegrationChanged();
    return Boolean(item);
  },
  deleteWorkItem: (ownerOpenId, id) => {
    const ok = deleteRemoteWorkItem(ownerOpenId, id);
    if (ok) notifyWorkIntegrationChanged();
    return ok;
  },
  // 记忆：目录只以 token + 相对标签下发，写入前按当前授权根目录解析 token
  listWorkMemory: readRemoteWorkMemory,
  saveWorkMemory: (ownerOpenId, input) => {
    const result = saveRemoteWorkMemory(ownerOpenId, input);
    if (result.ok) notifyWorkIntegrationChanged();
    return result;
  },
  removeWorkMemory: (ownerOpenId, id) => {
    const ok = removeWorkMemory(ownerOpenId, id);
    if (ok) notifyWorkIntegrationChanged();
    return ok;
  },
  // 会话运行态只从内存中的 agent 会话读；没有对象就 null（手机端据此显示「状态未同步」）
  workSessionRunState: (id) => {
    const state = sessions.get(id)?.getRunState();
    return state
      ? {
          runActive: state.runActive,
          paused: state.paused,
          waitingApproval: state.waitingApproval,
          waitingAskCount: state.waitingAskCount,
          inserting: state.inserting,
        }
      : null;
  },
});
let mainWindow: BrowserWindow | null = null;

const execFileAsync = promisify(execFile);

function emit(webContents: Electron.WebContents, event: AgentStreamEvent): void {
  remote.forwardAgentEvent(event);
  if (!webContents.isDestroyed()) {
    webContents.send("agent:event", event);
  }
}

/**
 * 插入执行是「立即接受 + 异步完成」：失败必须收尾，否则渲染层的插入锁定解不开。
 * 日志只带原因（截断，不落正文），事件沿用既有 insert_* 协议。
 */
function reportInsertFailure(sessionId: string, webContents: Electron.WebContents, reason: string): void {
  const detail = reason.trim().slice(0, 200) || "insert failed";
  console.warn(`[insert] session=${sessionId} failed: ${detail}`);
  for (const event of insertFailureEvents(sessionId, detail)) {
    emit(webContents, event);
  }
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 880,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: "#181818",
    title: isDevRenderer ? "Vela Dev" : "Vela",
    titleBarStyle: "hidden",
    // 交通灯在 38px 标题栏内垂直居中（--titlebar-h / --titlebar-lead 与之一致）
    trafficLightPosition: { x: 12, y: 13 },
    // Windows/Linux：原生 titleBarOverlay 三键（系统自绘，点击不走渲染层拖拽区）。
    // 自绘三键在 Linux/Windows 会被后登记的 drag 矩形盖住导致点击被吞，故弃用。
    // 主题切换由 registerTitleBarOverlayThemeSync 重放配色。
    ...(process.platform !== "darwin" ? { titleBarOverlay: titleBarOverlayOptions() } : {}),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow = window;
  window.on("closed", () => {
    if (mainWindow === window) {
      legacyNavigation.disconnect();
      mainWindow = null;
    }
    if (process.platform !== "darwin") app.quit();
  });
  window.on("ready-to-show", () => {
    window.show();
  });

  // 整页刷新（Cmd/Ctrl+R、F5）会丢终端面板等渲染层状态：一律拦截。
  // dev 保留 CmdOrCtrl+Alt+R 手动重载（见 app-menu.ts），故带 Alt 的组合放行。
  window.webContents.on("before-input-event", (event, input) => {
    const key = (input.key || "").toLowerCase();
    const reloadCombo =
      (key === "r" && (input.control || input.meta) && !input.alt) ||
      (key === "f5" && !input.alt);
    if (reloadCombo) {
      event.preventDefault();
    }
  });

  // 锁定窗口标题（页面 <title> 会覆盖 BrowserWindow 的 title，dev/prod 需可区分）
  window.on("page-title-updated", (event) => {
    event.preventDefault();
  });

  // 渲染进程异常退出时自动恢复，避免整窗黑屏
  window.webContents.on("render-process-gone", (_event, details) => {
    if (details.reason !== "clean-exit") {
      // 只解除界面绑定（隐藏视图、清掉面板/弹窗意图），页面 WebContents 保留：
      // reload 完成后 did-finish-load → attachBrowserWindow 会把同一页面挂到新渲染层，
      // 不再像旧实现那样 shutdownBrowserService() 把所有工作区的页面一起销毁
      releaseBrowserUiBinding();
      window.webContents.reload();
      // 异常退出落异常中心（clean-exit 视为正常退出，不记录）
      void recordErrorReport(
        "main",
        "render-process-gone",
        `渲染进程异常退出: ${details.reason} (exitCode=${details.exitCode})`,
      ).catch(() => undefined);
    }
  });

  // 渲染层整页刷新/热更新后：隐藏并重建浏览器视图，避免旧 WebContentsView 盖在左上角。
  // 画中画悬浮时跳过：视图此时挂在悬浮窗上，不该被主窗口的刷新逻辑隐藏
  window.webContents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) legacyNavigation.disconnect();
  });
  window.webContents.on("did-start-loading", () => {
    hideAllBrowserViews();
  });
  window.webContents.on("did-finish-load", () => {
    // 全部工作区服务重新指向主窗口（macOS 关窗后 activate 重建场景），保持隐藏，
    // 等各工作区面板重新 setBounds；画中画悬浮的除外，避免悬浮窗页面被连坐熄灭
    attachBrowserWindow(window);
    hideAllBrowserViews();
  });

  window.webContents.setWindowOpenHandler((details) => {
    const url = details.url || "";
    if (/^https?:\/\//i.test(url)) {
      // 网页一律进右侧浏览器面板，不拉起系统浏览器、也不导航主窗口
      const registry = getBrowserRegistry();
      void registry.newTab(registry.currentScope())
        .open(url)
        .catch(() => undefined);
      return { action: "deny" };
    }
    if (/^(mailto:|tel:)/i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  const rendererUrl = process.env["ELECTRON_RENDERER_URL"];
  if (rendererUrl) {
    void window.loadURL(rendererUrl);
  } else {
    void window.loadFile(join(__dirname, "../renderer/index.html"));
  }

  return window;
}

function registerIpc(): void {
  ipcMain.on("app:legacy-ready", (event) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) return;
    legacyNavigation.connect((target) => event.sender.send("app:legacy-target", target));
  });
  ipcMain.handle("remote:get-config", () => remote.getConfig());
  ipcMain.handle("remote:set-config", (_event, input: unknown) => remote.setConfig(input));
  ipcMain.handle("remote:request-pair-code", () => remote.requestPairCode());
  ipcMain.handle("remote:revoke", () => remote.revoke());
  ipcMain.handle("remote:set-access", (_event, access: unknown) => remote.setAccess(access));

  ipcMain.handle("app:info", () => ({
    workspaceRoot: process.cwd(),
    version: app.getVersion(),
    versions: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    },
  }));

  ipcMain.handle("git:info", async (_event, cwd?: string) => {
    const workdir = cwd || process.cwd();
    try {
      const [{ stdout: branch }, { stdout: toplevel }] = await Promise.all([
        execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: workdir }),
        execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd: workdir }),
      ]);
      return { repo: basename(toplevel.trim()), branch: branch.trim() };
    } catch {
      return { repo: "", branch: "" };
    }
  });

  ipcMain.handle("agent:super-connection", (_event, workspaceId: string) => {
    const root = typeof workspaceId === "string" && workspaceId !== "common" && getWorkspace(workspaceId)?.path;
    return root ? getSuperAgentConnection(root) : { available: false, reason: "请先选择已连接仓库的项目" };
  });
  ipcMain.handle("agent:super-inspect", async (_event, id: string, stop?: boolean) => {
    if (typeof id !== "string" || !id) throw new Error("无效会话");
    return inspectRemoteRun(id, stop === true);
  });

  // run 主体抽到 agent-runner.ts（渲染层入口：send 回传 webContents，行为不变）
  ipcMain.handle("agent:run", async (event, request: AgentRunRequest) =>
    runAgentRequest({ ...request, taskScope: undefined }, {
      sessions,
      confirmRemote: async (detail) => {
        const parent = BrowserWindow.fromWebContents(event.sender);
        if (!parent || parent.isDestroyed()) return false;
        const answer = await dialog.showMessageBox(parent, {
          type: "warning", title: "DeepSeek Super-agent", message: "允许发送并交给远端服务执行？",
          detail, buttons: ["取消", "发送并执行"], defaultId: 0, cancelId: 0,
        });
        return answer.response === 1;
      },
      send: (streamEvent) => emit(event.sender, streamEvent),
    }),
  );

  ipcMain.handle("agent:cancel", async (_event, sessionId: string) => {
    await releaseManagedValidation(sessionId);
    if (isRemoteRunActive(sessionId)) return cancelRemoteRun(sessionId);
    const preparing = cancelAgentPreparation(sessionId);
    const session = sessions.get(sessionId);
    if (!session) {
      // 外部 CLI 会话不在 AgentSession 表里：交给 CLI 停止（进程组整体收掉）
      return stopCliRun(sessionId) || preparing ? { ok: true } : { ok: false, error: "session not running" };
    }
    try {
      await session.cancel();
      if (sessions.get(sessionId) === session) sessions.delete(sessionId);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "无法确认任务已停止，请稍后重试" };
    }
  });

  ipcMain.handle("agent:pause", async (_event, sessionId: string) => {
    await releaseManagedValidation(sessionId, { runOnly: true });
    const session = sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: "session not running" };
    }
    await session.pause();
    return { ok: true };
  });

  ipcMain.handle("agent:resume", async (_event, sessionId: string) => {
    const session = sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: "session not running" };
    }
    await session.resume();
    return { ok: true };
  });

  // 手动重试失败/取消的子 Agent（右栏 Agents 面板「重试」按钮）
  ipcMain.handle("agent:retry-sub-agent", async (_event, sessionId: string, agentId: string) => {
    const session = sessions.get(sessionId);
    if (!session) {
      return { ok: false, code: "session_not_running", error: "session not running" };
    }
    // 旧 attempt 还在清理时拒绝重试：原因码供渲染层区分，不做文案匹配
    const allowed = assertRetryAllowed(session, sessionId, agentId);
    if (!allowed.ok) {
      return allowed;
    }
    if (!await session.retrySubAgent(agentId)) {
      return { ok: false, code: "not_retryable", error: "子 Agent 不存在或不在可重试状态" };
    }
    clearCancelPending(sessionId, agentId);
    return { ok: true };
  });

  // 取消单个子 Agent（右栏 Agents 面板「取消」按钮）：只停该子任务，主会话与其它子任务继续
  ipcMain.handle("agent:cancel-sub-agent", async (_event, sessionId: string, agentId: string) => {
    const session = sessions.get(sessionId);
    if (!session) {
      return { ok: false, code: "session_not_running", error: "session not running" };
    }
    return cancelSubAgent(session, sessionId, agentId);
  });

  // 插入执行：打断当前 run（保留 checkpoint），插入消息以最高权重先执行，
  // 完成后原 run 从断点自动 resume。前置校验失败（等审批/提问/并发插入）直接拒绝，
  // 不落库用户消息；校验通过后落库插入消息并异步驱动 insert，错误经流事件透出。
  ipcMain.handle(
    "agent:insert",
    async (event, sessionId: string, text: string) => {
      const session = sessions.get(sessionId);
      if (!session) {
        return { ok: false, code: "session_not_running", error: "session not running" };
      }
      if (typeof text !== "string" || !text.trim()) {
        return { ok: false, code: "invalid_request", error: "invalid insert request" };
      }
      // 拒绝原因给稳定原因码：「已有插入在执行」这类正常拒绝由渲染层保留队列，
      // 不靠中文文案匹配（classifyInsertGuard 把运行态还原成 code）
      const guard = classifyInsertGuard(session);
      if (!guard.ok) {
        return guard;
      }
      appendMessage(sessionId, {
        id: randomUUID(),
        role: "user",
        content: text,
        createdAt: Date.now(),
        meta: { inserted: true },
      });
      // 立即返回接受，但异步失败必须可见：写日志（不带正文）+ 走既有 insert_* 协议收尾，
      // 否则渲染层的插入锁定永远解不开（「再次插入会话异常」的成因之一）
      const sender = event.sender;
      void session
        .insert(text)
        .then((result) => {
          if (!result.ok) {
            reportInsertFailure(sessionId, sender, result.error ?? "insert failed");
          }
        })
        .catch((error: unknown) => {
          reportInsertFailure(
            sessionId,
            sender,
            error instanceof Error ? error.message : "insert failed",
          );
        });
      return { ok: true };
    },
  );

  // 运行中转向（steer）：打断当前 run（保留 checkpoint），新指示以最高权重先执行，
  // 完成后结合新方向自动恢复原任务；消息带 meta.steer 供气泡渲染「转向」标识。
  // 前置校验失败（等审批/提问/并发插入/无运行中 run）直接拒绝，不落库。
  ipcMain.handle("agent:steer", async (_event, sessionId: string, text: string) => {
    const session = sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: "session not running" };
    }
    if (typeof text !== "string" || !text.trim()) {
      return { ok: false, error: "invalid steer request" };
    }
    const guard = session.canInsert();
    if (!guard.ok) {
      return guard;
    }
    appendMessage(sessionId, {
      id: randomUUID(),
      role: "user",
      content: text,
      createdAt: Date.now(),
      meta: { steer: true },
    });
    void session.insert(text, { steer: true }).catch(() => undefined);
    return { ok: true };
  });

  ipcMain.handle(
    "agent:approval",
    async (_event, sessionId: string, decision: ToolApprovalDecision) => {
      const session = sessions.get(sessionId);
      if (!session) {
        // 外部 CLI 的权限请求不在 sessions 里：按 approvalId 精确回到那一轮
        if (!decision?.approvalId || typeof decision.approved !== "boolean") {
          return { ok: false, error: "invalid approval decision" };
        }
        return resolveCliApproval(sessionId, decision.approvalId, decision.approved)
          ? { ok: true }
          : { ok: false, error: "approval not found" };
      }
      if (!decision?.approvalId || typeof decision.approved !== "boolean") {
        return { ok: false, error: "invalid approval decision" };
      }
      await session.approve(decision);
      return { ok: true };
    },
  );

  ipcMain.handle(
    "agent:ask-resolve",
    async (_event, sessionId: string, answer: AskUserAnswer) => {
      const session = sessions.get(sessionId);
      if (!session) {
        return { ok: false, error: "session not running" };
      }
      if (!answer?.askId || typeof answer.answer !== "string") {
        return { ok: false, error: "invalid ask answer" };
      }
      const resolved = await session.resolveAsk(answer.askId, answer.answer);
      return resolved ? { ok: true } : { ok: false, error: "ask not found" };
    },
  );

  // 会话文件快照（检查点）：列出 / 恢复写改前备份的原文件
  ipcMain.handle("agent:checkpoints:list", (_event, sessionId: string) =>
    listFileCheckpoints(sessionId),
  );

  // 按轮（run）分组的改动摘要：每轮文件数与撤销状态，「文件快照」区分组展示
  ipcMain.handle("agent:checkpoints:list-turns", (_event, sessionId: string) =>
    listTurnCheckpoints(sessionId),
  );

  // 与 runAgentRequest 同口径：按会话归属工作区解析实际根目录（沙箱模式生效）
  async function checkpointWorkspaceRoot(sessionId: string): Promise<string | null> {
    // 打开会话后还会解析执行目录，此处仅校验归属并读取工作区，避免再次加载全部历史。
    const record = getSessionRecord(sessionId);
    if (!record) {
      return null;
    }
    const projectPath = getWorkspace(record.workspaceId)?.path;
    if (projectPath) {
      const worktreeRoot = await resolveSessionWorktreeRoot(sessionId, projectPath);
      if (worktreeRoot) {
        return worktreeRoot;
      }
      const agentSettings = await loadAgentSettings();
      return (await resolveWorkspaceDir(projectPath, agentSettings.sandboxMode)).dir;
    }
    return ensureSessionCacheDir(sessionId);
  }

  // 公共区会话没有工作区：文件写在会话缓存目录，右侧文件面板需要同一个基准
  ipcMain.handle("session:root", (_event, sessionId: unknown) =>
    typeof sessionId === "string" && sessionId.trim() ? checkpointWorkspaceRoot(sessionId) : null,
  );

  ipcMain.handle(
    "agent:checkpoints:restore",
    async (_event, sessionId: string, checkpointId: string) => {
      const workspaceRoot = await checkpointWorkspaceRoot(sessionId);
      if (!workspaceRoot) {
        return { ok: false, error: "session not found" };
      }
      return withWorkspaceMutation({ownerId:sessionId,workspaceRoot,kind:"file"},()=>restoreFileCheckpoint(sessionId, workspaceRoot, checkpointId));
    },
  );

  // 撤销一轮：恢复该轮所有改前副本（新建文件移除）；仅允许最新未撤销轮（防旧副本覆盖新改动）
  ipcMain.handle("agent:checkpoints:undo-turn", async (_event, sessionId: string, run: number) => {
    const workspaceRoot = await checkpointWorkspaceRoot(sessionId);
    if (!workspaceRoot) {
      return { ok: false, error: "session not found" };
    }
    return withWorkspaceMutation({ownerId:sessionId,workspaceRoot,kind:"file"},()=>undoTurnCheckpoints(sessionId, workspaceRoot, run));
  });

  // 重新套用已撤销的一轮：恢复该轮所有改后副本
  ipcMain.handle(
    "agent:checkpoints:reapply-turn",
    async (_event, sessionId: string, run: number) => {
      const workspaceRoot = await checkpointWorkspaceRoot(sessionId);
      if (!workspaceRoot) {
        return { ok: false, error: "session not found" };
      }
      return withWorkspaceMutation({ownerId:sessionId,workspaceRoot,kind:"file"},()=>reapplyTurnCheckpoints(sessionId, workspaceRoot, run));
    },
  );

  // 删除一轮快照（记录 + 备份文件）：只清磁盘占用，不动工作区文件
  ipcMain.handle("agent:checkpoints:delete-turn", (_event, sessionId: string, run: number) =>
    deleteTurnCheckpoints(sessionId, run),
  );

  // 飞书桥接：lark:status 查询 + 答案写回（遍历 sessions Map）/ 会话状态快照
  registerLarkIpc(broadcast, {
    resolveAsk: async (askId, answer) => {
      for (const session of sessions.values()) {
        if (await session.resolveAsk(askId, answer)) {
          return true;
        }
      }
      return false;
    },
    sessionState: (sessionId) => sessions.get(sessionId)?.getRunState() ?? null,
    // 「对话」命令：按项目路径找到/新建工作区 + 新建会话并异步运行 agent
    startChat: (workspacePath, message) => startLarkChat(workspacePath, message, sessions),
    // 「继续」/续聊：向已有会话追加消息
    continueChat: (sessionId, message) => continueLarkChat(sessionId, message, sessions),
  });
}

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !isPetWindow(win) && !isPetTrayWindow(win)) {
      win.webContents.send(channel, payload);
    }
  }
}

// 主进程兜底异常采集：uncaught/unhandled 落异常中心（~/.zen/error-reports.json），
// 保留 console.error 日志、不让进程退出；记录链路自身抛错就地吞掉，避免异常钩子死循环。
process.on("uncaughtException", (error: Error) => {
  console.error("[zen] uncaughtException:", error);
  try {
    void recordErrorReport(
      "main",
      "uncaught",
      error instanceof Error ? error.message : String(error),
      error instanceof Error ? error.stack : undefined,
    ).catch(() => undefined);
  } catch {
    // 记录自身失败不再上抛
  }
});

process.on("unhandledRejection", (reason: unknown) => {
  console.error("[zen] unhandledRejection:", reason);
  try {
    void recordErrorReport(
      "main",
      "unhandled",
      reason instanceof Error ? reason.message : String(reason),
      reason instanceof Error ? reason.stack : undefined,
    ).catch(() => undefined);
  } catch {
    // 记录自身失败不再上抛
  }
});

// dev 与生产 app 名称区分（dev 为 Vela Dev），避免安装生产包时与开发包混淆
const isDevRenderer = Boolean(process.env.ELECTRON_RENDERER_URL);
app.setName(isDevRenderer ? "Vela Dev" : "Vela");
process.title = isDevRenderer ? "Vela Dev" : "Vela";
// Vela 使用独立 userData；启动时按用户确认复制旧版 Zen 数据。
const userDataPath = join(app.getPath("appData"), "@vela/desktop");
mkdirSync(userDataPath, { recursive: true });
app.setPath("userData", userDataPath);

// macOS Dock 图标（dev 下 Electron 可执行文件名仍显示 Electron，需显式设置）。
// nativeImage 只支持 PNG/JPEG，不支持 icns：运行时用 build/icon.png，
// 打包后的 Dock 图标由 electron-builder 注入 build/icon.icns，无需运行时设置。
function applyDockBrand() {
  if (process.platform !== "darwin" || app.isPackaged) {
    return;
  }
  const iconPath = join(__dirname, "../../build/icon.png");
  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    console.warn("[zen] Dock 图标缺失：", iconPath);
    return;
  }
  try {
    app.dock?.setIcon(icon);
  } catch (error) {
    console.warn("[zen] Dock 图标设置失败：", error);
  }
}

app.whenReady().then(async () => {
  await migrateLegacyData(homedir(), app.getPath("appData"), async () => {
    const { response } = await dialog.showMessageBox({
      type: "question",
      title: "迁移 Zen 数据",
      message: "发现旧版 Zen 的本地数据，是否复制到 Vela？",
      detail: "请先完全退出旧版 Zen，以保证数据一致。旧数据会保留；选择不迁移将使用全新数据。",
      buttons: ["迁移数据", "不迁移"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    return response === 0;
  });
  applyDockBrand();
  registerIpc();
  void remote.start().catch((error) => console.warn("[zen] 远程配置初始化失败:", error));
  // 在首次列出技能前完成本地路由同步。模板缺失或用户自定义时跳过。
  await ensureBuiltinSkills();
  // 启动即同步飞书桥接设置（enabled 时拉起事件网关；registerLarkIpc 已就绪）
  void loadAgentSettings().then((settings) => syncLarkGatewayWithSettings(settings));
  registerUserIpc();
  registerThemeImageIpc();
  registerThemePackIpc();
  registerModelIpc();
  registerPetIpc(() => mainWindow, sessions, (sessionId) => {
    const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow();
    window.show();
    window.focus();
    const sendOpenRequest = () => window.webContents.send("session:open-request", sessionId);
    if (window.webContents.isLoading()) window.webContents.once("did-finish-load", sendOpenRequest);
    else sendOpenRequest();
  });
  registerSessionIpc(isSessionBusy);
  registerExternalSessionsIpc();
  // 侧边对话：独立落库的续聊（共用 sessions 登记表，事件走 side-chat:stream 广播）
  registerSideChatIpc({
    sessions,
    broadcast: (event) => broadcast("side-chat:stream", event),
  });
  registerWorkflowIpc(isSessionBusy);
  registerWorkspaceIpc();
  registerWorkspaceManagementIpc(isSessionBusy, broadcast);
  registerManagedServicesIpc(broadcast);
  registerGitIpc();
  registerShellIpc(() => mainWindow?.webContents);
  registerAgentIpc(broadcast, async (mode) => {
    if (mode !== "full") interruptRemoteRuns();
    await Promise.all([
      updateAgentProcessesPermissionMode(mode),
      stopCliRunsForPermissionChange(),
      stopExternalRunsForPermissionChange(),
    ]);
  });
  registerAgentServicesIpc(initAgentServices(broadcast));
  registerImageIpc();
  registerMcpIpc(() => mainWindow?.webContents);
  registerCacheIpc();
  registerExpertIpc();
  // 专家团队：具名成员集合（成员引用专家 id），派活仍由主 Agent 走 spawnAgent
  registerTeamIpc();
  // 群聊讨论：成员只讨论不执行工具；重启遗留的运行中讨论标 interrupted（不自动重跑）
  try {
    markInterruptedDiscussions();
  } catch (error) {
    console.warn("[zen] 讨论状态修复失败:", error);
  }
  registerDiscussionIpc(broadcast);
  // 站点图标（浏览器历史 / 网络来源）：主进程抓取 + 缓存，渲染层只拿 data URL
  registerFaviconIpc();
  registerSkillsMarketIpc();
  // 异常中心：主/渲染层异常统一收集 + errors:* IPC（渲染层上报与异常中心面板）
  registerErrorReportsIpc(broadcast);
  registerSyncIpc(() => mainWindow);
  registerUpdaterIpc();
  setBrowserHostWindowProvider(() => mainWindow);
  registerBrowserIpc(broadcast);
  registerTerminalIpc(broadcast);
  registerMemoryIpc();
  // 系统能力四件套：语音输入 / TTS / OCR / CUA（probe 驱动 UI 显隐，平台不支持自动隐藏）
  registerSystemAbilitiesIpc(() => mainWindow?.webContents);
  registerComputerUseIpc({
    broadcast,
    open: () => {
      const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow();
      window.show(); window.focus();
    },
    openSession: sessionId => {
      const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow();
      window.show(); window.focus();
      const open = () => window.webContents.send("session:open-request", sessionId);
      if (window.webContents.isLoading()) window.webContents.once("did-finish-load", open);
      else open();
    },
    quit: () => app.quit(),
  });
  // 定时任务：IPC + 每分钟调度循环（含启动补跑错过的 daily 任务）
  registerSchedulerIpc(broadcast, sessions);
  registerWorkIntegrationIpc(broadcast);
  // 持续任务：IPC + 队列/执行循环（复用旧计划的到期算法，独立于上面的定时任务）
  registerTasksIpc(broadcast, sessions);
  registerWindowControlsIpc();
  registerTitleBarOverlayThemeSync();
  // 可选功能目录：feature:list 返回目录 + probe 结果
  registerFeatureCatalogIpc();
  // zen CLI：本地 TCP 服务（127.0.0.1 随机端口 + token 写 ~/.zen/cli-socket.json）
  startCliServer(broadcast, sessions);
  // 应用菜单：去掉 Reload 角色（禁用整页刷新），保留复制粘贴等系统快捷键角色
  setupApplicationMenu(isDevRenderer);
  workbenchReady = true;
  createWindow();
  void restorePetWindow().catch((error) => console.warn("[zen] 桌宠恢复失败:", error));
  startGoalReminders({
    isSessionRunning: isSessionBusy,
    openSession: (sessionId) => {
      const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createWindow();
      window.show();
      window.focus();
      const sendOpenRequest = () => window.webContents.send("session:open-request", sessionId);
      if (window.webContents.isLoading()) {
        window.webContents.once("did-finish-load", sendOpenRequest);
      } else {
        sendOpenRequest();
      }
    },
  });
  // ~/.zen 初始化 + agent-core 的 MCP 调用运行时（callMcpTool 在 mcp-ipc 内）
  void initZenDir().then(() => registerMcpRuntime(() => import("./mcp-ipc")));
  // 旧 safeStorage 凭据就地升级为 aes:v1（更新后不再丢密钥/掉登录）；auth token 迁移在 loadStoredAuth 内
  void import("./model-db").then(({ migrateProviderSecrets }) => migrateProviderSecrets());
  // 记忆：~/.zen/memory 缺设备快照时自动采集（PATH 工具扫描），失败不阻塞启动
  void initDeviceMemory();
  void initUserState();

  app.on("activate", () => {
    // macOS may reactivate the app while its managed services are already shutting down.
    if (quitCleanupStarted) return;
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
    }
  });
}).catch((error: unknown) => {
  // 启动链路任一环节失败必须可见：否则进程存活但永远不建窗口，用户只看到"点开没反应"。
  console.error("[zen] 启动失败:", error);
  dialog.showErrorBox(
    "Vela 启动失败",
    error instanceof Error ? `${error.message}\n\n${error.stack ?? ""}` : String(error),
  );
  app.exit(1);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

let quitCleanupStarted = false;
let quitCleanupFinished = false;
app.on("before-quit", (event) => {
  if (quitCleanupFinished) return;
  event.preventDefault();
  if (quitCleanupStarted) return;
  quitCleanupStarted = true;
  shutdownComputerUse();
  cancelAllAgentPreparations();
  interruptRemoteRuns();
  // Stop producers first; will-quit does not wait for promises and can orphan detached commands.
  remote.shutdown();
  shutdownLark();
  shutdownScheduler();
  shutdownTasks();
  const finish = () => {
    if (quitCleanupFinished) return;
    quitCleanupFinished = true;
    app.quit();
  };
  const timer = setTimeout(finish, 10_000);
  void Promise.allSettled([shutdownAgentProcesses(), shutdownAgentServices(), shutdownManagedServices().then((result)=>{
    if (!result.ok) console.warn("[managed-services] 退出清理未确认:",result.error);
  })]).finally(() => {
    clearTimeout(timer);
    finish();
  });
});

app.on("will-quit", () => {
  remote.shutdown();
  shutdownMcp();
  shutdownTerminalService();
  shutdownBrowserService();
  shutdownSystemAbilities();
  shutdownLark();
  shutdownScheduler();
  shutdownWorkIntegration();
  shutdownTasks();
  shutdownGoalReminders();
  // 侧聊在跑的 run：取消并清空登记（记录已落库，重启后按记录继续）
  shutdownSideChatRuns();
  unregisterAllGlobalShortcuts();
  void stopCliServer().catch((error) => {
    console.warn("[zen] CLI 服务清理失败:", error);
  });
  void shutdownAgentServices().catch((error) => {
    console.warn("[zen] 长驻服务清理失败:", error);
  });
});
