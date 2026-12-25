// 复现/回归：runAgentRequest 前置（查会话/落库/清旧 run）抛错只能走 {ok:false}，
// 不能让 agent:run IPC reject——渲染层 send() 会因此卡死运行态（发送无反应 + 侧栏一直转圈）。
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./managed-services-ipc", () => ({ createManagedServiceBridge: () => ({ acquire: vi.fn(), release: vi.fn(), endRun: state.endValidation }) }));
vi.mock("./workspace-auto-isolation", () => ({ createAutomaticMutationBridge: () => ({ activate: async () => undefined, begin: async () => "token", finish: async () => undefined, complete: async () => state.completionWait ?? ({ pending: [], conflicts: state.completionConflicts }) }) }));
vi.mock("./workspace-control", () => ({
  createMutationBridge: () => ({ begin: async () => "token", finish: async () => undefined }),
  withWorkspaceMutation: async (_request: unknown, action: () => Promise<unknown>) => action(),
}));
vi.mock("./agent-process", async () => ({ ProcessAgentSession: (await import("@vela/agent-core")).AgentSession }));

const state = vi.hoisted(() => ({
  sessionRecord: { session: { id: "s1" }, messages: [], taskLists: [] } as unknown,
  endValidation: vi.fn(async (_reason?: string): Promise<void> => undefined),
  completionConflicts: [] as string[],
  completionWait: undefined as Promise<{pending:string[];conflicts:string[]}> | undefined,
  appendError: null as Error | null,
  assistantAppendError: null as Error | null,
  /** 假 AgentSession 跑过的模型，按发生顺序记录（验证两段各用一个模型） */
  ranModels: [] as string[],
  /** 假 AgentSession 收尾时的 done.reason（建议回复只看 stop） */
  doneReason: "stop" as "stop" | "cancelled" | "error" | "max_steps",
  /** 假 AgentSession 收到的配置（按构造顺序，用于验证专家/团队注入） */
  sessionConfigs: [] as Array<Record<string, unknown>>,
  /** ./expert-store / ./team-store 的返回值（默认空，按用例覆盖） */
  experts: [] as unknown[],
  teams: [] as unknown[],
  /**
   * 按模型覆盖假 AgentSession 的行为：是否发 done / done.reason / delta 正文。
   * 用于模拟计划段暂停（不发 done）、空计划、取消等边界。
   */
  runBehaviors: {} as Record<
    string,
    { doneReason?: "stop" | "cancelled" | "error" | "max_steps"; emitDone?: boolean; text?: string; wait?: () => Promise<void> }
  >,
}));

/** 讨论服务替身：验证 discuss 工具经桥接拿到结论（真实编排在 discussion-service.test 覆盖） */
const discussionService = vi.hoisted(() => ({
  createDiscussion: vi.fn(),
  whenSettled: vi.fn(async () => undefined),
  getDiscussion: vi.fn(),
}));
vi.mock("./discussion-service", () => ({ discussions: discussionService }));

// 假 AgentSession：构造时拿 emit，start 时直接推一段正文 + done，覆盖两阶段编排
vi.mock("@vela/agent-core", () => ({
  AgentSession: class {
    private readonly options: {
      sessionId: string;
      model: string;
      emit?: (event: unknown) => void;
    };
    constructor(options: { sessionId: string; model: string; emit?: (event: unknown) => void }) {
      this.options = options;
      state.sessionConfigs.push(options as unknown as Record<string, unknown>);
    }
    getRunState() {
      return { runActive: false, waitingApproval: false, waitingAskCount: 0, inserting: false };
    }
    async cancel() {}
    async start() {
      state.ranModels.push(this.options.model);
      const behavior = state.runBehaviors[this.options.model];
      await behavior?.wait?.();
      this.options.emit?.({
        type: "delta",
        sessionId: this.options.sessionId,
        text: behavior?.text ?? "步骤",
      });
      // 模拟计划段暂停/等审批：run 提前返回，没有 done 事件
      if (behavior?.emitDone === false) {
        return;
      }
      this.options.emit?.({
        type: "done",
        sessionId: this.options.sessionId,
        reason: behavior?.doneReason ?? state.doneReason,
      });
    }
  },
  runMockAgent: vi.fn(),
}));
vi.mock("./session-checkpoints", () => ({
  backupAfterWrite: vi.fn(),
  backupWorkspaceFile: vi.fn(),
  beginTurnCheckpoint: vi.fn(async () => 1),
}));
vi.mock("./user-ipc", () => ({ loadAppSettings: vi.fn(async () => ({})) }));
vi.mock("./websearch-auth-store", () => ({ getWebSearchApiKeys: vi.fn(async () => ({})) }));
vi.mock("./agent-images", () => ({
  loadImageAttachments: vi.fn(),
  isImagePath: vi.fn(() => false),
  withImageAnalysisText: vi.fn(),
}));
vi.mock("./agent-services", () => ({ getAgentServicesRegistry: vi.fn(() => null) }));
vi.mock("./browser/service", () => ({
  getBrowserService: vi.fn(() => null),
  getBrowserRegistry: vi.fn(() => ({ forScope: vi.fn(() => ({})) })),
  // agent 桥按 scope 惰性解析当前注册表：这里只需要一个可赋给 AgentSession 的占位对象
  createScopeBrowserBridge: vi.fn(() => ({})),
}));
vi.mock("./lark/ipc", () => ({ notifyLarkEvent: vi.fn() }));
vi.mock("./memory", () => ({
  appendMemoryNote: vi.fn(),
  readMemorySnapshot: vi.fn(async () => null),
  renderMemoryContext: vi.fn(),
}));
vi.mock("./mcp-ipc", () => ({ collectMcpReadiness: vi.fn(async () => ({ tools: [], issues: [] })) }));
vi.mock("./expert-store", () => ({ loadExperts: vi.fn(async () => state.experts) }));
vi.mock("./team-store", () => ({ loadTeams: vi.fn(async () => state.teams) }));
vi.mock("./model-capabilities", () => ({ inspectModelCapabilities: vi.fn(() => ({})) }));
vi.mock("./model-db", () => ({
  getSelection: vi.fn(async () => ({ providerId: null, modelId: null })),
  listProviders: vi.fn(async () => []),
  loadProviderApiKey: vi.fn(async () => ""),
  isChatGptAuthProvider: vi.fn(() => false),
}));
// ChatGPT 登录凭据：默认 api-key 模式不触发；chatgpt-oauth 用例覆盖专家供应商快照
vi.mock("./chatgpt-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chatgpt-auth")>()),
  resolveChatGptCredentials: vi.fn(async () => ({ accessToken: "tok", accountId: "acc", profile: "codex" as const })),
  getChatGptAuthStatus: vi.fn(async () => ({ loggedIn: true, accountId: "acc" })),
}));
vi.mock("./prompt-presets", () => ({ resolvePromptText: vi.fn(() => "") }));
vi.mock("./sandbox", () => ({ resolveWorkspaceDir: vi.fn() }));
vi.mock("./session-worktree", () => ({ resolveSessionWorktreeRoot: vi.fn(async () => null) }));
vi.mock("./zen-dir", () => ({
  loadAgentSettings: vi.fn(async () => ({
    sandboxMode: "off",
    permissionMode: "auto",
    approvalRules: [],
    skillExtraPaths: [],
  })),
  sessionCacheDir: vi.fn(() => "/tmp/zen-test-session"),
}));
vi.mock("./workspace-db", () => ({
  appendMessage: vi.fn((_sessionId: string, message: { role: string }) => {
    if (state.appendError) {
      throw state.appendError;
    }
    if (message.role === "assistant" && state.assistantAppendError) throw state.assistantAppendError;
  }),
  updateSessionAutoRoute: vi.fn(),
  appendSessionModelHistory: vi.fn(),
  createSession: vi.fn(),
  createWorkspace: vi.fn(),
  ensureSessionTitle: vi.fn(),
  getSession: vi.fn(() => state.sessionRecord),
  getCurrentUserId: vi.fn(() => "local-user"),
  getWorkspace: vi.fn(() => null),
  listWorkspaceGroups: vi.fn(() => []),
  loadSessionModelHistory: vi.fn(() => null),
  recordGoalUsage: vi.fn(),
  rewriteSessionModelHistory: vi.fn(),
  saveTaskList: vi.fn(),
  setSessionMode: vi.fn(),
}));

import { beginAgentPreparation } from "./agent-preparation";
import { cancelAgentPreparation, isAgentPreparing, runAgentRequest } from "./agent-runner";
import { runMockAgent } from "@vela/agent-core";
import { codexCacheSessionId, resolveChatGptCredentials } from "./chatgpt-auth";
import { resolveSessionWorktreeRoot } from "./session-worktree";
import { getSelection, listProviders, isChatGptAuthProvider, loadProviderApiKey } from "./model-db";
import { readMemorySnapshot } from "./memory";
import { loadTeams } from "./team-store";
import { inspectModelCapabilities } from "./model-capabilities";
import { replySuggestions } from "./reply-suggestion";
import { appendMessage, getWorkspace, recordGoalUsage, setSessionMode, updateSessionAutoRoute } from "./workspace-db";

import type { AgentRunRequest, AgentStreamEvent, ProviderSummary } from "@vela/shared";

/** 测试用供应商：一个供应商一个模型，够 resolvePhaseModel 选模 */
function providerSummary(providerId: string, modelId: string): ProviderSummary {
  return {
    id: providerId,
    name: providerId,
    protocol: "openai-chat",
    baseUrl: "",
    enabled: true,
    hasApiKey: true,
    apiKeyMask: "",
    models: [{ id: modelId, name: modelId, enabled: true }],
    createdAt: 1,
    updatedAt: 1,
  };
}

afterEach(() => { state.endValidation.mockReset().mockResolvedValue(undefined); state.completionWait = undefined; state.completionConflicts = []; });

describe("执行框架", () => {
  const base = { sessionId: "sdk", workspaceId: "common", workspaceRoot: "", userMessage: "检查项目",
    providerId: "p1", model: "m1", history: [] };

  it.each(["deep-agents", "openai-agents", "deepseek-superagent-local"] as const)("将 %s 交给独立执行器，不使用阶段模型和内置团队", async framework => {
    state.sessionRecord = { session: { id: "sdk", pairMode: true, actModelProviderId: "p2", actModelId: "m2" }, messages: [], taskLists: [] };
    const provider = providerSummary("p1", "m1");
    provider.models[0]!.capabilities = { toolCall: true };
    vi.mocked(listProviders).mockResolvedValue([provider, providerSummary("p2", "m2")]);
    const reads = vi.mocked(readMemorySnapshot).mock.calls.length;
    const events: AgentStreamEvent[] = [];
    const result = await runAgentRequest({ ...base, framework, collaborationEnabled: true, expertMode: true,
      taskScope: { tools: ["read"], paths: [] }, background: true }, { sessions: new Map(), send: event => events.push(event) });
    expect(result.ok, result.error).toBe(true);
    expect(state.sessionConfigs.at(-1)).toMatchObject({ framework, model: "m1", multiAgent: false,
      collaborationEnabled: false, expertMode: false, experts: [], teams: [], skills: [], mcpTools: [],
      modelHistoryStore: { loadFrameworkState: expect.any(Function), saveFrameworkState: expect.any(Function) },
    });
    if (framework === "deepseek-superagent-local") {
      const runId = events[0]?.runId;
      expect(runId).toBeTruthy();
      expect(state.sessionConfigs.at(-1)?.frameworkRunId).toBe(runId);
      expect(appendMessage).toHaveBeenCalledWith(base.sessionId, expect.objectContaining({ id: runId, role: "user" }));
    }
    expect(readMemorySnapshot).toHaveBeenCalledTimes(reads);
  });

  it.each(["deep-agents", "deepseek-superagent-local"] as const)("%s 禁用模型和非法组合不会转交内置模型", async framework => {
    const provider = providerSummary("p1", "m1");
    provider.enabled = false;
    vi.mocked(listProviders).mockResolvedValue([provider]);
    const count = state.sessionConfigs.length;
    const options = { sessions: new Map() };
    const req = { ...base, framework };
    expect((await runAgentRequest({ ...req, runtimeCli: "codex" }, options)).ok).toBe(false);
    expect((await runAgentRequest({ ...req, model: "" }, options)).ok).toBe(false);
    expect((await runAgentRequest({ ...req, taskScope: { tools: ["read"], paths: [] } }, options)).code).toBe("config_changed");
    expect(state.sessionConfigs).toHaveLength(count);
  });

  it("本地 Super-agent 不接受附件、元素标注、后台终端或不兼容模型，也不请求远端确认", async () => {
    const req = { ...base, framework: "deepseek-superagent-local" as const };
    const options = { sessions: new Map(), confirmRemote: vi.fn() };
    const count = state.sessionConfigs.length;
    const provider = providerSummary("p1", "m1");
    vi.mocked(listProviders).mockResolvedValue([provider]);
    const attachment = { name: "test.png", path: "test.png" };
    expect((await runAgentRequest({ ...req, attachments: [attachment] }, options)).error).toMatch(/文本/);
    expect((await runAgentRequest({ ...req, display: { content: "点击", meta: { elementMarks: [{}] } } }, options)).error).toMatch(/文本/);
    expect((await runAgentRequest({ ...req, taskScope: { tools: ["shell"], paths: [] } }, options)).error).toMatch(/终端/);
    expect((await runAgentRequest(req, options)).error).toMatch(/工具调用/);
    vi.mocked(listProviders).mockResolvedValueOnce([{ ...provider, authMode: "chatgpt-oauth" }]);
    expect((await runAgentRequest(req, options)).error).toMatch(/ChatGPT/);
    expect(state.sessionConfigs).toHaveLength(count);
    expect(options.confirmRemote).not.toHaveBeenCalled();
  });

  it("拒绝本地运行中切换到远端或 CLI，保留原运行的检查点写入权", async () => {
    const active = beginAgentPreparation(base.sessionId);
    active.endPreparation();
    const sessions = new Map();
    sessions.set(base.sessionId, { getRunState: () => ({ runActive: true }) });
    const options = { sessions, confirmRemote: vi.fn() };
    expect(await runAgentRequest({ ...base, framework: "deepseek-superagent" }, options))
      .toMatchObject({ ok: false, code: "remote_not_sent" });
    expect(await runAgentRequest({ ...base, runtimeCli: "codex" }, options)).toMatchObject({ ok: false });
    expect(active.isActive()).toBe(true);
    expect(options.confirmRemote).not.toHaveBeenCalled();
  });
});

describe("自动回迁终态", () => {
  it("验证保护释放确认前不发布完成", async () => {
    state.sessionRecord = { session: { id: "validation-run" }, messages: [], taskLists: [] };
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1")]);
    let release = () => {};
    state.endValidation.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const events: AgentStreamEvent[] = [];
    const run = runAgentRequest({ sessionId: "validation-run", workspaceId: "common", workspaceRoot: "", userMessage: "完成验证", history: [], providerId: "p1", model: "m1" }, { sessions: new Map(), send: event => events.push(event) });
    await vi.waitFor(() => expect(events.some(event => event.type === "delta")).toBe(true));
    expect(state.endValidation).toHaveBeenCalledWith("done");
    expect(events.some(event => event.type === "done")).toBe(false);
    release();
    await run;
    expect(events.some(event => event.type === "done")).toBe(true);
  });

  it("回迁未确认前不发布完成，冲突保留并报告错误终态", async () => {
    state.sessionRecord = { session: { id: "merge-run" }, messages: [], taskLists: [] };
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1")]);
    let finish = (_value: {pending:string[];conflicts:string[]}) => {};
    state.completionWait = new Promise(resolve => { finish = resolve; });
    const events: AgentStreamEvent[] = [];
    const run = runAgentRequest({ sessionId: "merge-run", workspaceId: "common", workspaceRoot: "", userMessage: "完成修改", history: [], providerId: "p1", model: "m1" }, { sessions: new Map(), send: event => events.push(event) });
    await vi.waitFor(() => expect(events.some(event => event.type === "delta")).toBe(true));
    expect(events.some(event => event.type === "done")).toBe(false);
    finish({ pending: [], conflicts: ["auth/file.ts；副本 /private/auth"] });
    await run;
    expect(events).toContainEqual(expect.objectContaining({ type: "error", message: expect.stringContaining("/private/auth") }));
    expect(events).toContainEqual(expect.objectContaining({ type: "done", reason: "error" }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: "done", reason: "stop" }));
    vi.mocked(listProviders).mockResolvedValue([]);
  });
});

describe("准备阶段的取消、超时和代际隔离", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(getSelection).mockReset().mockResolvedValue({ providerId: null, modelId: null });
    vi.mocked(listProviders).mockResolvedValue([]);
    state.runBehaviors = {};
  });

  function request(sessionId: string) {
    state.sessionRecord = { session: { id: sessionId }, messages: [], taskLists: [] };
    return { sessionId, workspaceId: "common", workspaceRoot: "", userMessage: "准备测试", history: [] };
  }

  it("getSelection 永不返回时，取消立即结束准备且只发送一次取消终态", async () => {
    vi.useFakeTimers();
    vi.mocked(getSelection).mockImplementationOnce(() => new Promise(() => {}));
    const events: AgentStreamEvent[] = [];
    const sessions: Parameters<typeof runAgentRequest>[1]["sessions"] = new Map();
    let settled = false;
    const run = runAgentRequest(request("preparing-cancel"), { sessions, send: (event) => events.push(event) })
      .then((value) => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(0);
    expect(isAgentPreparing("preparing-cancel")).toBe(true);
    expect(cancelAgentPreparation("preparing-cancel")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(await run).toMatchObject({ ok: false, code: "preparation_cancelled" });
    expect(isAgentPreparing("preparing-cancel")).toBe(false);
    expect(sessions.size).toBe(0);
    expect(events.filter((event) => event.type === "done")).toMatchObject([{ reason: "cancelled" }]);
  });

  it("准备超时返回结构化错误和终态，不遗留准备状态", async () => {
    vi.useFakeTimers();
    vi.mocked(getSelection).mockImplementationOnce(() => new Promise(() => {}));
    const events: AgentStreamEvent[] = [];
    let result: Awaited<ReturnType<typeof runAgentRequest>> | undefined;
    const run = runAgentRequest(request("preparing-timeout"), { sessions: new Map(), send: (event) => events.push(event) })
      .then((value) => { result = value; });
    await vi.advanceTimersByTimeAsync(120_001);
    expect(result).toMatchObject({ ok: false, code: "preparation_timeout" });
    expect(isAgentPreparing("preparing-timeout")).toBe(false);
    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
    expect(events.filter((event) => event.type === "done")).toMatchObject([{ reason: "error" }]);
    await run;
  });

  it("同会话并发准备乱序完成时仅最新一轮创建和注册 worker", async () => {
    let release = (_selection: Awaited<ReturnType<typeof getSelection>>) => {};
    const selection = new Promise<Awaited<ReturnType<typeof getSelection>>>((resolve) => { release = resolve; });
    let entered = () => {};
    const selecting = new Promise<void>((resolve) => { entered = resolve; });
    vi.mocked(getSelection).mockImplementationOnce(() => { entered(); return selection; });
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1")]);
    state.sessionConfigs = [];
    state.ranModels = [];
    const sessions: Parameters<typeof runAgentRequest>[1]["sessions"] = new Map();
    const firstEvents: AgentStreamEvent[] = [];
    const req = { ...request("preparing-order"), providerId: "p1", model: "m1" };
    const first = runAgentRequest(req, { sessions, send: (event) => firstEvents.push(event) });
    await selecting;
    const beforeReplacement = firstEvents.length;
    await runAgentRequest(req, { sessions });
    const latestSession = sessions.get(req.sessionId);
    release({ providerId: "p1", modelId: "m1" });
    expect(await first).toMatchObject({ ok: false, code: "preparation_superseded" });
    expect(state.ranModels).toEqual(["m1"]);
    expect(state.sessionConfigs).toHaveLength(1);
    expect(sessions.get(req.sessionId)).toBe(latestSession);
    expect(firstEvents).toHaveLength(beforeReplacement);
  });

  it("旧会话取消迟到完成不能删除新一轮已注册的 session", async () => {
    const req = { ...request("preparing-delete"), providerId: "p1", model: "m1" };
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1")]);
    const sessions: Parameters<typeof runAgentRequest>[1]["sessions"] = new Map();
    await runAgentRequest(req, { sessions });
    const previousSession = sessions.get(req.sessionId);
    if (!previousSession) throw new Error("missing initial session");
    let release = () => {};
    let entered = () => {};
    const cancelling = new Promise<void>((resolve) => { entered = resolve; });
    const oldCancellation = new Promise<void>((resolve) => { release = resolve; });
    const cancel = vi.spyOn(previousSession, "cancel").mockResolvedValue(undefined)
      .mockImplementationOnce(() => { entered(); return oldCancellation; });
    const stale = runAgentRequest(req, { sessions });
    await cancelling;
    await runAgentRequest(req, { sessions });
    const replacement = sessions.get(req.sessionId);
    expect(replacement).not.toBe(previousSession);
    release();
    expect(await stale).toMatchObject({ code: "preparation_superseded" });
    expect(sessions.get(req.sessionId)).toBe(replacement);
    cancel.mockRestore();
  });

  it("替代已运行会话时保留旧助手部分回复落库，同时屏蔽旧轮UI事件", async () => {
    const firstRequest = { ...request("replace-running"), providerId: "p1", model: "m1" };
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1"), providerSummary("p2", "m2")]);
    state.sessionConfigs = [];
    vi.mocked(appendMessage).mockClear();
    let release = () => {};
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    let entered = () => {};
    const started = new Promise<void>((resolve) => { entered = resolve; });
    state.runBehaviors["m1"] = { text: "", emitDone: false, wait: () => { entered(); return waiting; } };
    const sessions: Parameters<typeof runAgentRequest>[1]["sessions"] = new Map();
    const oldEvents: AgentStreamEvent[] = [];
    const first = runAgentRequest(firstRequest, { sessions, send: (event) => oldEvents.push(event) });
    await started;
    const emit = state.sessionConfigs[0]?.emit;
    const oldSession = sessions.get(firstRequest.sessionId);
    if (typeof emit !== "function" || !oldSession) throw new Error("missing old run");
    emit({ type: "delta", sessionId: firstRequest.sessionId, text: "需要保留的部分回复" });
    const countBeforeReplacement = oldEvents.length;
    vi.spyOn(oldSession, "cancel").mockImplementation(async () => {
      emit({ type: "done", sessionId: firstRequest.sessionId, reason: "cancelled" });
      release();
    });
    await runAgentRequest({ ...firstRequest, providerId: "p2", model: "m2" }, { sessions });
    await first;
    expect(vi.mocked(appendMessage).mock.calls.some(([, message]) =>
      message.role === "assistant" && message.content === "需要保留的部分回复"
    )).toBe(true);
    expect(oldEvents).toHaveLength(countBeforeReplacement);
  });

  it("准备末尾记忆读取永久挂起也能取消，不能在迟到恢复后构造 worker", async () => {
    const req = { ...request("preparing-memory"), providerId: "p1", model: "m1" };
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1")]);
    state.sessionConfigs = [];
    let entered = () => {};
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    let release = (_value: Awaited<ReturnType<typeof readMemorySnapshot>>) => {};
    const snapshot = new Promise<Awaited<ReturnType<typeof readMemorySnapshot>>>((resolve) => { release = resolve; });
    vi.mocked(readMemorySnapshot).mockImplementationOnce(() => { entered(); return snapshot; });
    const sessions: Parameters<typeof runAgentRequest>[1]["sessions"] = new Map();
    const events: AgentStreamEvent[] = [];
    const run = runAgentRequest(req, { sessions, send: (event) => events.push(event) });
    await reading;
    expect(cancelAgentPreparation(req.sessionId)).toBe(true);
    expect(await run).toMatchObject({ code: "preparation_cancelled" });
    const eventCount = events.length;
    release({ device: null, user: { notes: [] } });
    await Promise.resolve();
    await Promise.resolve();
    expect(sessions.size).toBe(0);
    expect(state.sessionConfigs).toHaveLength(0);
    expect(events).toHaveLength(eventCount);
  });

  it("P/A计划运行超过准备预算仍能完成，执行段准备重新获得完整预算", async () => {
    vi.useFakeTimers();
    const req = { ...request("preparing-pair"), providerId: "p-act", model: "m-act" };
    state.sessionRecord = {
      session: { id: req.sessionId, mode: "interactive", pairMode: true,
        planModelProviderId: "p-plan", planModelId: "m-plan" }, messages: [], taskLists: [],
    };
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p-plan", "m-plan"), providerSummary("p-act", "m-act")]);
    let releasePlan = () => {};
    const planWait = new Promise<void>((resolve) => { releasePlan = resolve; });
    let enteredPlan = () => {};
    const planStarted = new Promise<void>((resolve) => { enteredPlan = resolve; });
    state.runBehaviors["m-plan"] = { wait: () => { enteredPlan(); return planWait; } };
    let enteredAct = () => {};
    const actPreparing = new Promise<void>((resolve) => { enteredAct = resolve; });
    vi.mocked(getSelection)
      .mockResolvedValueOnce({ providerId: null, modelId: null })
      .mockResolvedValueOnce({ providerId: null, modelId: null })
      .mockImplementationOnce(() => { enteredAct(); return new Promise(() => {}); });
    const events: AgentStreamEvent[] = [];
    let settled = false;
    const run = runAgentRequest(req, { sessions: new Map(), send: (event) => events.push(event) })
      .then((value) => { settled = true; return value; });
    await planStarted;
    expect(isAgentPreparing(req.sessionId)).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(settled).toBe(false);
    expect(events.some((event) => event.type === "error")).toBe(false);
    releasePlan();
    await actPreparing;
    expect(isAgentPreparing(req.sessionId)).toBe(true);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await run).toMatchObject({ code: "preparation_timeout" });
    expect(events.filter((event) => event.type === "done")).toMatchObject([{ reason: "error" }]);
    expect(events.filter((event) => event.type === "run_start")).toHaveLength(1);
  });
});

describe("display 落库优先级", () => {
  it("带 display 的请求：落库 content 用 display.content，meta 合并 display.meta", async () => {
    state.sessionRecord = { session: { id: "s1" }, messages: [], taskLists: [] };

    const result = await runAgentRequest(
      {
        sessionId: "s1",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "点击 [页面元素] selector=`#login` …",
        history: [],
        display: {
          content: "点击 $el:登录 按钮",
          meta: {
            elementMarks: [{ token: "$el:登录", ref: { selector: "#login", tag: "button" } }],
          },
        },
      },
      { sessions: new Map() },
    );

    expect(result.ok).toBe(true);
    expect(appendMessage).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({
        role: "user",
        // 展示版正文（原始 token）落库，气泡 tag 依赖它恢复
        content: "点击 $el:登录 按钮",
        meta: expect.objectContaining({
          elementMarks: [{ token: "$el:登录", ref: { selector: "#login", tag: "button" } }],
        }),
      }),
    );
  });

  it("display.id 优先作为落库消息 id：与本地乐观气泡同 id，切会话合并不会出现两条", async () => {
    state.sessionRecord = { session: { id: "s1" }, messages: [], taskLists: [] };

    await runAgentRequest(
      {
        sessionId: "s1",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "你好",
        history: [],
        display: { id: "local-bubble-id", content: "你好" },
      },
      { sessions: new Map() },
    );

    expect(appendMessage).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ id: "local-bubble-id", role: "user", content: "你好" }),
    );
  });

  it("display.id 非法（空串）时回落自生成 id", async () => {
    state.sessionRecord = { session: { id: "s1" }, messages: [], taskLists: [] };

    await runAgentRequest(
      {
        sessionId: "s1",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "你好",
        history: [],
        display: { id: "   ", content: "你好" },
      },
      { sessions: new Map() },
    );

    const saved = vi.mocked(appendMessage).mock.lastCall?.[1];
    expect(typeof saved?.id).toBe("string");
    expect(saved?.id.trim()).not.toBe("");
    expect(saved?.id).not.toBe("   ");
  });

  it("无 display 的请求：沿用 userMessage，仅 attachments 进 meta（与旧行为一致）", async () => {
    state.sessionRecord = { session: { id: "s1" }, messages: [], taskLists: [] };

    await runAgentRequest(
      {
        sessionId: "s1",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "你好",
        history: [],
        attachments: [{ name: "a.png", path: "/tmp/a.png" }],
      },
      { sessions: new Map() },
    );

    expect(appendMessage).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({
        role: "user",
        content: "你好",
        meta: { attachments: [{ name: "a.png", path: "/tmp/a.png" }] },
      }),
    );

    // 空附件 + 无 display：meta 不写（保持旧的 undefined 语义）
    await runAgentRequest(
      { sessionId: "s1", workspaceId: "common", workspaceRoot: "", userMessage: "你好", history: [] },
      { sessions: new Map() },
    );
    expect(vi.mocked(appendMessage).mock.lastCall?.[1]?.meta).toBeUndefined();
  });
});

describe("runAgentRequest 前置失败契约", () => {
  it("用户消息已保存后助手落库 disk full，不reject或重放模型，终态明确为error", async () => {
    state.sessionRecord = { session: { id: "assistant-disk-full" }, messages: [], taskLists: [] };
    state.appendError = null;
    state.assistantAppendError = new Error("disk full");
    state.ranModels = [];
    vi.mocked(appendMessage).mockClear();
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1")]);
    const events: AgentStreamEvent[] = [];
    try {
      await runAgentRequest({
        sessionId: "assistant-disk-full", workspaceId: "common", workspaceRoot: "",
        userMessage: "run once", providerId: "p1", model: "m1", history: [],
      }, { sessions: new Map(), send: (event) => events.push(event) });
      expect(state.ranModels).toEqual(["m1"]);
      expect(vi.mocked(appendMessage).mock.calls.filter(([, message]) => message.role === "user")).toHaveLength(1);
      expect(events.some((event) => event.type === "error" && event.message.includes("保存失败"))).toBe(true);
      expect(events.filter((event) => event.type === "done")).toMatchObject([{ reason: "error" }]);
    } finally {
      state.assistantAppendError = null;
      vi.mocked(listProviders).mockResolvedValue([]);
    }
  });

  it("落库抛错返回 {ok:false} 而不是 reject", async () => {
    state.sessionRecord = { session: { id: "s1" }, messages: [], taskLists: [] };
    state.appendError = new Error("database is locked");

    const result = await runAgentRequest(
      { sessionId: "s1", workspaceId: "common", workspaceRoot: "", userMessage: "你好", history: [] },
      { sessions: new Map() },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("database is locked");
    state.appendError = null;
  });

  it("会话不存在返回 session not found", async () => {
    state.sessionRecord = null;

    const result = await runAgentRequest(
      { sessionId: "missing", workspaceId: "common", workspaceRoot: "", userMessage: "你好", history: [] },
      { sessions: new Map() },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBe("session not found");
    state.sessionRecord = { session: { id: "s1" }, messages: [], taskLists: [] };
  });
});

describe("目标用量事件", () => {
  it("每次 usage 事件按本轮目标和会话记录", async () => {
    state.sessionRecord = {
      session: { id: "goal-session", mode: "interactive", goal: { text: "完成登录", status: "active", tokenBudget: 100 } },
      messages: [], taskLists: [],
    };
    vi.mocked(runMockAgent).mockImplementationOnce(async (sessionId, _message, _signal, emit) => {
      emit({ type: "usage", sessionId, inputTokens: 10, outputTokens: 3 });
      emit({ type: "usage", sessionId, inputTokens: 7, outputTokens: 2 });
      emit({ type: "done", sessionId, reason: "stop" });
    });

    const result = await runAgentRequest(
      { sessionId: "goal-session", workspaceId: "common", workspaceRoot: "", userMessage: "继续", history: [] },
      { sessions: new Map() },
    );

    expect(result.ok).toBe(true);
    expect(recordGoalUsage).toHaveBeenNthCalledWith(1, "goal-session", "完成登录", 10, 3);
    expect(recordGoalUsage).toHaveBeenNthCalledWith(2, "goal-session", "完成登录", 7, 2);
  });

  it("本轮开始时目标暂停则不累计用量", async () => {
    vi.mocked(recordGoalUsage).mockClear();
    state.sessionRecord = {
      session: { id: "paused-session", mode: "interactive", goal: { text: "完成登录", status: "paused", tokenBudget: 100 } },
      messages: [], taskLists: [],
    };
    vi.mocked(runMockAgent).mockImplementationOnce(async (sessionId, _message, _signal, emit) => {
      emit({ type: "usage", sessionId, inputTokens: 10, outputTokens: 3 });
      emit({ type: "done", sessionId, reason: "stop" });
    });

    await runAgentRequest(
      { sessionId: "paused-session", workspaceId: "common", workspaceRoot: "", userMessage: "继续", history: [] },
      { sessions: new Map() },
    );

    expect(recordGoalUsage).not.toHaveBeenCalled();
  });
});

describe("计划模式批准回落 interactive", () => {
  it("plan 会话收到 approvePlan：先落库切回 interactive，run 正常继续", async () => {
    state.sessionRecord = { session: { id: "s1", mode: "plan" }, messages: [], taskLists: [] };

    const result = await runAgentRequest(
      {
        sessionId: "s1",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "批准执行",
        history: [],
        approvePlan: true,
      },
      { sessions: new Map() },
    );

    // 无供应商配置 → mock agent 兜底跑通；批准动作的关键契约是落库切回 interactive
    expect(result.ok).toBe(true);
    expect(setSessionMode).toHaveBeenCalledWith("s1", "interactive");
  });

  it("手打「批准执行」开头的消息同样视为批准（approvePlan 省略）", async () => {
    state.sessionRecord = { session: { id: "s1", mode: "plan" }, messages: [], taskLists: [] };

    const result = await runAgentRequest(
      { sessionId: "s1", workspaceId: "common", workspaceRoot: "", userMessage: "批准执行，但先改一下登录页", history: [] },
      { sessions: new Map() },
    );

    expect(result.ok).toBe(true);
    expect(setSessionMode).toHaveBeenCalledWith("s1", "interactive");
  });

  it("plan 会话的计划反馈消息：保持 plan，不落库切换", async () => {
    state.sessionRecord = { session: { id: "s1", mode: "plan" }, messages: [], taskLists: [] };

    const result = await runAgentRequest(
      { sessionId: "s1", workspaceId: "common", workspaceRoot: "", userMessage: "第二步拆细一点", history: [] },
      { sessions: new Map() },
    );

    expect(result.ok).toBe(true);
    expect(setSessionMode).not.toHaveBeenCalledWith("s1", "interactive");
  });

  it("非 plan 会话即使带 approvePlan 也不落库切换", async () => {
    state.sessionRecord = { session: { id: "s1", mode: "autopilot" }, messages: [], taskLists: [] };

    await runAgentRequest(
      { sessionId: "s1", workspaceId: "common", workspaceRoot: "", userMessage: "批准执行", history: [], approvePlan: true },
      { sessions: new Map() },
    );

    expect(setSessionMode).not.toHaveBeenCalled();
  });
});

describe("自动两阶段（P/A 双模型）", () => {
  it("plan 段 → act 段复用同一条请求：用户消息只落库一次", async () => {
    state.sessionRecord = {
      session: {
        id: "pair-session",
        mode: "interactive",
        pairMode: true,
        planModelProviderId: "p-plan",
        planModelId: "m-plan",
      },
      messages: [],
      taskLists: [],
    };
    vi.mocked(listProviders).mockResolvedValue([
      providerSummary("p-plan", "m-plan"),
      providerSummary("p-act", "m-act"),
    ]);
    state.ranModels = [];
    vi.mocked(appendMessage).mockClear();
    const events: AgentStreamEvent[] = [];

    const result = await runAgentRequest(
      {
        sessionId: "pair-session",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "做个功能",
        history: [],
        providerId: "p-act",
        model: "m-act",
      },
      { sessions: new Map(), send: (event) => events.push(event) },
    );

    expect(result.ok).toBe(true);
    // 起跑即声明 run 身份，且本轮所有事件共用同一个 runId（渲染层据此丢弃旧 run 的输出）
    const runStarts = events.filter((event) => event.type === "run_start");
    expect(runStarts.length).toBeGreaterThan(0);
    // 以最后一次声明为准：其后所有事件必须同属这一轮（渲染层按此丢弃旧 run 的输出）
    const runId = runStarts.at(-1)?.runId;
    expect(typeof runId).toBe("string");
    const afterDeclare = events.slice(events.lastIndexOf(runStarts.at(-1)!));
    expect(afterDeclare.length).toBeGreaterThan(1);
    expect(afterDeclare.every((event) => event.runId === runId)).toBe(true);
    // 两段都跑了：计划段 + 执行段各一次 phase_start，且各用自己的模型
    const phaseStarts = events.filter(
      (event): event is Extract<AgentStreamEvent, { type: "phase_start" }> =>
        event.type === "phase_start",
    );
    expect(phaseStarts).toHaveLength(2);
    expect(state.ranModels).toEqual(["m-plan", "m-act"]);
    // 事件里的模型就是真正传给请求的那份（含来源），前端不需要猜
    expect(phaseStarts[0]).toMatchObject({
      phase: "plan",
      model: { providerId: "p-plan", modelId: "m-plan", label: "m-plan", source: "override" },
    });
    expect(phaseStarts[1]).toMatchObject({
      phase: "act",
      model: { providerId: "p-act", modelId: "m-act", label: "m-act", source: "fallback" },
    });
    // 内层段不再重复落库，否则一次发送会存下多条同样的用户消息
    const userSaves = vi
      .mocked(appendMessage)
      .mock.calls.filter(([, message]) => message.role === "user");
    expect(userSaves).toHaveLength(1);
  });

  it("pairMode 关闭：只有 act 一段，没有 P 段事件", async () => {
    state.sessionRecord = {
      session: {
        id: "pair-off",
        mode: "interactive",
        pairMode: false,
        planModelProviderId: "p-plan",
        planModelId: "m-plan",
      },
      messages: [],
      taskLists: [],
    };
    vi.mocked(listProviders).mockResolvedValue([
      providerSummary("p-plan", "m-plan"),
      providerSummary("p-act", "m-act"),
    ]);
    state.ranModels = [];
    const events: AgentStreamEvent[] = [];

    const result = await runAgentRequest(
      {
        sessionId: "pair-off",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "做个功能",
        history: [],
        providerId: "p-act",
        model: "m-act",
      },
      { sessions: new Map(), send: (event) => events.push(event) },
    );

    expect(result.ok).toBe(true);
    expect(state.ranModels).toEqual(["m-act"]);
    expect(state.sessionConfigs.at(-1)?.systemPrompt).not.toContain("【Plan → Act 交接】");
    expect(events.some((event) => event.type === "phase_start")).toBe(false);
  });

  it("pairMode 开启但计划模型与会话模型相同：不编排 P 段", async () => {
    state.sessionRecord = {
      session: {
        id: "pair-same",
        mode: "interactive",
        pairMode: true,
        planModelProviderId: "p-act",
        planModelId: "m-act",
      },
      messages: [],
      taskLists: [],
    };
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p-act", "m-act")]);
    state.ranModels = [];
    const events: AgentStreamEvent[] = [];

    const result = await runAgentRequest(
      {
        sessionId: "pair-same",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "做个功能",
        history: [],
        providerId: "p-act",
        model: "m-act",
      },
      { sessions: new Map(), send: (event) => events.push(event) },
    );

    expect(result.ok).toBe(true);
    expect(state.ranModels).toEqual(["m-act"]);
    expect(events.some((event) => event.type === "phase_start")).toBe(false);
  });
});

describe("建议回复触发", () => {
  it("done(stop) 后按本轮 roundId 请求一条建议（不阻塞返回）", async () => {
    state.sessionRecord = { session: { id: "s1" }, messages: [], taskLists: [] };
    state.doneReason = "stop";
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1")]);
    const request = vi.spyOn(replySuggestions, "request").mockImplementation(() => {});

    const result = await runAgentRequest(
      {
        sessionId: "s1",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "修一下登录",
        history: [],
        providerId: "p1",
        model: "m1",
      },
      { sessions: new Map() },
    );

    expect(result.ok).toBe(true);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "s1",
        roundId: expect.any(String),
        userText: "修一下登录",
        assistantText: "步骤",
      }),
    );
    request.mockRestore();
    vi.mocked(listProviders).mockResolvedValue([]);
  });

  it("done(cancelled) 不请求建议", async () => {
    state.sessionRecord = { session: { id: "s1" }, messages: [], taskLists: [] };
    state.doneReason = "cancelled";
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1")]);
    const request = vi.spyOn(replySuggestions, "request").mockImplementation(() => {});

    await runAgentRequest(
      {
        sessionId: "s1",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "修一下登录",
        history: [],
        providerId: "p1",
        model: "m1",
      },
      { sessions: new Map() },
    );

    expect(request).not.toHaveBeenCalled();
    request.mockRestore();
    state.doneReason = "stop";
    vi.mocked(listProviders).mockResolvedValue([]);
  });
});

describe("专家团队注入", () => {
  it("同一供应商的不同专家模型分别保存协议与能力快照，不能复用首模型配置", async () => {
    state.sessionRecord = { session: { id: "expert-model-routing", mode: "interactive" }, messages: [], taskLists: [] };
    state.experts = [
      { id: "same", name: "同供应商", instructions: "", scope: "", enabled: true, model: { providerId: "p1", modelId: "responses-model" } },
      { id: "other-a", name: "另一供应商甲", instructions: "", scope: "", enabled: true, model: { providerId: "p2", modelId: "chat-model" } },
      { id: "other-b", name: "另一供应商乙", instructions: "", scope: "", enabled: true, model: { providerId: "p2", modelId: "responses-model" } },
    ];
    const secondProvider = providerSummary("p2", "chat-model");
    secondProvider.models[0]!.capabilities = { chatEndpoint: "anthropic-messages", contextWindow: 24000 };
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1"), secondProvider]);
    vi.mocked(inspectModelCapabilities).mockImplementation((model) => model === "responses-model"
      ? { chatEndpoint: "openai-responses", reasoning: true, contextWindow: 128000 }
      : { chatEndpoint: "openai-chat", reasoning: false, contextWindow: 16000 });
    try {
      await runAgentRequest({ sessionId: "expert-model-routing", workspaceId: "common", workspaceRoot: "", userMessage: "模型路由", providerId: "p1", model: "m1" }, { sessions: new Map() });
      expect(state.sessionConfigs.at(-1)?.modelOverrides).toEqual(expect.arrayContaining([
        expect.objectContaining({ providerId: "p1", model: "responses-model", protocol: "openai-responses", contextWindow: 128000, reasoning: true }),
        expect.objectContaining({ providerId: "p2", model: "responses-model", protocol: "openai-responses" }),
        expect.objectContaining({ providerId: "p2", model: "chat-model", protocol: "anthropic-messages", contextWindow: 24000, reasoning: false }),
      ]));
    } finally {
      state.experts = [];
      vi.mocked(inspectModelCapabilities).mockReset().mockReturnValue({});
      vi.mocked(listProviders).mockResolvedValue([]);
    }
  });
  const expert = {
    id: "expert-fe",
    name: "前端专家",
    scope: "页面实现",
    instructions: "",
    model: null,
    enabled: true,
  };
  const team = {
    id: "team-1",
    name: "研发小组",
    memberIds: ["expert-fe", "expert-be"],
    createdAt: 1,
    updatedAt: 1,
  };

  it("专家模式：团队与专家同一份快照传给 AgentSession", async () => {
    state.sessionRecord = { session: { id: "team-session", mode: "interactive" }, messages: [], taskLists: [] };
    state.experts = [expert];
    state.teams = [team];
    state.sessionConfigs = [];
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1")]);

    const result = await runAgentRequest(
      {
        sessionId: "team-session",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "做个功能",
        history: [],
        providerId: "p1",
        model: "m1",
        expertMode: true,
      },
      { sessions: new Map() },
    );

    expect(result.ok).toBe(true);
    const config = state.sessionConfigs.at(-1)!;
    expect(config.teams).toEqual([team]);
    expect(config.experts).toEqual([expert]);
    expect(config.expertMode).toBe(true);
    // 权限与并发由会话配置决定，团队注入不参与
    expect(config.permissionMode).toBe("auto");
    vi.mocked(listProviders).mockResolvedValue([]);
    state.experts = [];
    state.teams = [];
  });

  it("未开专家模式：专家与团队同样注入，只少「必须派发」的硬约束", async () => {
    state.sessionRecord = { session: { id: "plain-session", mode: "interactive" }, messages: [], taskLists: [] };
    state.experts = [expert];
    state.teams = [team];
    state.sessionConfigs = [];
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1")]);
    vi.mocked(loadTeams).mockClear();

    await runAgentRequest(
      {
        sessionId: "plain-session",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "做个功能",
        history: [],
        providerId: "p1",
        model: "m1",
      },
      { sessions: new Map() },
    );

    // 名单常驻：主 Agent 才可能在普通任务里自行按领域派给专家/团队成员
    expect(loadTeams).toHaveBeenCalled();
    const config = state.sessionConfigs.at(-1)!;
    expect(config.teams).toEqual([team]);
    expect(config.experts).toEqual([expert]);
    expect(config.expertMode).toBe(false);
    vi.mocked(listProviders).mockResolvedValue([]);
    state.experts = [];
    state.teams = [];
  });

  it("专家指向另一供应商：主供应商与专家供应商凭据都解析进 providerOverrides", async () => {
    state.sessionRecord = { session: { id: "expert-override", mode: "interactive" }, messages: [], taskLists: [] };
    state.experts = [
      {
        id: "expert-be",
        name: "后端专家",
        scope: "接口实现",
        instructions: "",
        model: { providerId: "p2", modelId: "m2" },
        enabled: true,
      },
    ];
    state.sessionConfigs = [];
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1"), providerSummary("p2", "m2")]);
    vi.mocked(loadProviderApiKey).mockImplementation(async (id) => `key-${id}`);

    const result = await runAgentRequest(
      {
        sessionId: "expert-override",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "做个功能",
        history: [],
        providerId: "p1",
        model: "m1",
      },
      { sessions: new Map() },
    );

    expect(result.ok).toBe(true);
    const config = state.sessionConfigs.at(-1)!;
    expect(config.providerOverrides).toEqual({
      p1: { protocol: "openai-chat", baseUrl: "", apiKey: "key-p1" },
      p2: { protocol: "openai-chat", baseUrl: "", apiKey: "key-p2" },
    });
    vi.mocked(listProviders).mockResolvedValue([]);
    vi.mocked(loadProviderApiKey).mockResolvedValue("");
    state.experts = [];
  });

  it("专家供应商凭据解析失败：跳过该供应商不阻断 run", async () => {
    state.sessionRecord = { session: { id: "expert-override-fail", mode: "interactive" }, messages: [], taskLists: [] };
    state.experts = [
      {
        id: "expert-be",
        name: "后端专家",
        scope: "接口实现",
        instructions: "",
        model: { providerId: "p2", modelId: "m2" },
        enabled: true,
      },
    ];
    state.sessionConfigs = [];
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1"), providerSummary("p2", "m2")]);
    vi.mocked(loadProviderApiKey).mockImplementation(async (id) => {
      if (id === "p2") {
        throw new Error("密钥缺失");
      }
      return "key-p1";
    });

    const result = await runAgentRequest(
      {
        sessionId: "expert-override-fail",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "做个功能",
        history: [],
        providerId: "p1",
        model: "m1",
      },
      { sessions: new Map() },
    );

    expect(result.ok).toBe(true);
    const overrides = state.sessionConfigs.at(-1)!.providerOverrides as Record<string, { apiKey: string }>;
    expect(overrides.p2).toBeUndefined();
    expect(overrides.p1?.apiKey).toBe("key-p1");
    vi.mocked(listProviders).mockResolvedValue([]);
    vi.mocked(loadProviderApiKey).mockResolvedValue("");
    state.experts = [];
  });

  it("Codex 项目主会话按实际工作树派生缓存路由，公共区仍按会话隔离", async () => {
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1")]);
    vi.mocked(isChatGptAuthProvider).mockReturnValue(true);
    vi.mocked(getWorkspace).mockReturnValueOnce({
      id: "project", name: "project", path: "project", kind: "workspace", pinned: false, archived: false, createdAt: 1,
    });
    vi.mocked(resolveSessionWorktreeRoot).mockResolvedValueOnce("worktree");
    try {
      for (const workspaceId of ["project", "common"]) {
        const sessionId = `test-${workspaceId}`;
        state.sessionRecord = { session: { id: sessionId }, messages: [], taskLists: [] };
        const result = await runAgentRequest({
          sessionId, workspaceId, workspaceRoot: "", userMessage: "ping", history: [], providerId: "p1", model: "m1",
        }, { sessions: new Map() });
        expect(result.ok).toBe(true);
        const config = state.sessionConfigs.at(-1)!;
        expect(config.sessionId).toBe(sessionId);
        expect(config.codexCacheSessionId).toBe(workspaceId === "project" ? codexCacheSessionId({
          userId: "local-user", accountKey: "account:acc", providerId: "p1", model: "m1", workspaceRoot: "worktree",
        }) : undefined);
      }
    } finally {
      vi.mocked(isChatGptAuthProvider).mockReturnValue(false);
      vi.mocked(listProviders).mockResolvedValue([]);
    }
  });

  it("专家供应商为 ChatGPT 登录：providerOverrides 按 chatgpt-oauth 模式解析", async () => {
    state.sessionRecord = { session: { id: "expert-chatgpt", mode: "interactive" }, messages: [], taskLists: [] };
    state.experts = [
      {
        id: "expert-gpt",
        name: "GPT 专家",
        scope: "任意",
        instructions: "",
        model: { providerId: "p2", modelId: "gpt-5" },
        enabled: true,
      },
    ];
    state.sessionConfigs = [];
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1"), providerSummary("p2", "gpt-5")]);
    vi.mocked(isChatGptAuthProvider).mockImplementation((item) => item.id === "p2");

    const result = await runAgentRequest(
      {
        sessionId: "expert-chatgpt",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "做个功能",
        history: [],
        providerId: "p1",
        model: "m1",
      },
      { sessions: new Map() },
    );

    expect(result.ok).toBe(true);
    expect(vi.mocked(resolveChatGptCredentials)).toHaveBeenCalledWith("p2");
    const overrides = state.sessionConfigs.at(-1)!.providerOverrides as Record<string, Record<string, unknown>>;
    expect(overrides.p2).toEqual({
      protocol: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      apiKey: "tok",
      authHeaders: { originator: "codex_cli_rs", "ChatGPT-Account-ID": "acc" },
      chatgptPlan: true,
    });
    vi.mocked(isChatGptAuthProvider).mockReturnValue(false);
    vi.mocked(listProviders).mockResolvedValue([]);
    state.experts = [];
  });
});

describe("P/A 阶段边界（gatePlanPhase 接入编排）", () => {
  const SESSION_ID = "pa-boundary";

  function setupPairSession(mode: "interactive" | "plan" = "interactive", pairMode = true): void {
    state.sessionRecord = {
      session: {
        id: SESSION_ID,
        mode,
        pairMode,
        planModelProviderId: "p-plan",
        planModelId: "m-plan",
      },
      messages: [],
      taskLists: [],
    };
    vi.mocked(listProviders).mockResolvedValue([
      providerSummary("p-plan", "m-plan"),
      providerSummary("p-act", "m-act"),
    ]);
    state.ranModels = [];
    state.sessionConfigs = [];
    state.runBehaviors = {};
    state.doneReason = "stop";
  }

  function runPair(events: AgentStreamEvent[], override: Partial<AgentRunRequest> = {}) {
    return runAgentRequest(
      {
        sessionId: SESSION_ID,
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "做个功能",
        history: [],
        providerId: "p-act",
        model: "m-act",
        ...override,
      },
      { sessions: new Map(), send: (event) => events.push(event) },
    );
  }

  const actPhaseStarts = (events: AgentStreamEvent[]) =>
    events.filter((event) => event.type === "phase_start" && event.phase === "act");

  function setupAuto(text: string) {
    setupPairSession();
    const act = providerSummary("p-act", "m-act");
    act.models[0]!.capabilities = { toolCall: true };
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p-plan", "m-plan"), act]);
    state.runBehaviors["m-plan"] = { doneReason: "stop", text };
    vi.mocked(updateSessionAutoRoute).mockClear();
    return {
      planRouting: {},
      display: { id: "user-1", content: "做个功能", meta: {
        autoRoute: { framework: "vela", planner: "pending", reason: "default", rules: [] },
      } },
    };
  }

  it.each([
    ["V", "vela", false], ["T", "vela", true], ["D", "deep-agents", false],
    ["O", "openai-agents", false], ["S", "deepseek-superagent-local", false],
  ] as const)("Auto 复用两阶段，无额外模型请求，标记 %s 只控制 Act", async (marker, framework, team) => {
    const events: AgentStreamEvent[] = [];
    const request = setupAuto("先读 login.ts 再核对失败路径。\n[[" + marker + "]]");
    const result = await runPair(events, request);
    expect(result.ok).toBe(true);
    expect(state.ranModels).toEqual(["m-plan", "m-act"]);
    const [plan, act] = state.sessionConfigs;
    expect(plan?.systemPrompt).toContain("[[T]]");
    expect(plan?.collaborationEnabled).toBe(false);
    expect(plan?.teams).toEqual([]);
    expect(plan?.discussionBridge).toBeUndefined();
    expect(act?.systemPrompt).not.toContain("[[");
    expect(act?.systemPrompt).toContain("先读 login.ts 再核对失败路径。");
    expect(act?.framework ?? "vela").toBe(framework);
    expect(act?.collaborationEnabled).toBe(team);
    expect(events.filter(event => event.type === "delta").map(event => event.text).join("")).not.toContain("[[");
    expect(actPhaseStarts(events)[0]).toMatchObject({ autoRoute: {
      messageId: "user-1", framework, collaborationEnabled: team, planner: "plan",
    } });
    expect(updateSessionAutoRoute).toHaveBeenCalledWith(SESSION_ID, "user-1", expect.objectContaining({
      planner: "plan", framework, collaborationEnabled: team, modelId: "m-act", planModelId: "m-plan",
    }));
  });

  it.each([
    ["执行计划", {}], ["执行计划\n[[T]]", { team: false }],
    ["执行计划\n[[S]]", { nativeOnly: true }], ["执行计划\n[[X]]", {}],
  ] as const)("不符合约束的结果只走本地回退 %s", async (text, planRouting) => {
    const events: AgentStreamEvent[] = [];
    const result = await runPair(events, { ...setupAuto(text), planRouting });
    expect(result.ok).toBe(true);
    expect(state.ranModels).toEqual(["m-plan", "m-act"]);
    expect(actPhaseStarts(events)[0]).toMatchObject({ autoRoute: {
      framework: "vela", planner: "fallback", collaborationEnabled: false,
    } });
  });

  it("仅有路由标记时不得启动 Act", async () => {
    const events: AgentStreamEvent[] = [];
    const result = await runPair(events, setupAuto("[[T]]"));
    expect(result).toMatchObject({ ok: false, code: "plan_empty" });
    expect(state.ranModels).toEqual(["m-plan"]);
    expect(updateSessionAutoRoute).not.toHaveBeenCalled();
  });

  it.each([true, false])("手动计划模式始终只读并等待批准，仅双模型要求交接（pairMode=%s）", async pairMode => {
    setupPairSession("plan", pairMode);
    const events: AgentStreamEvent[] = [];
    expect((await runPair(events)).ok).toBe(true);
    expect(state.ranModels).toEqual([pairMode ? "m-plan" : "m-act"]);
    expect(actPhaseStarts(events)).toHaveLength(0);
    const config = state.sessionConfigs[0]!;
    expect(config.planReadOnly).toBe(true);
    const prompt = String(config.systemPrompt);
    expect(prompt).toContain("等待用户批准");
    expect(prompt).not.toContain("自动进入执行阶段");
    expect(prompt.includes("【Plan → Act 交接】")).toBe(pairMode);
  });

  it("P 段没有 done（暂停/等审批）：不进 A，并补终态给 UI", async () => {
    setupPairSession();
    // 计划 run 提前返回：没有 done 事件
    state.runBehaviors["m-plan"] = { emitDone: false, text: "半截计划" };
    const events: AgentStreamEvent[] = [];

    const result = await runPair(events);

    expect(result).toMatchObject({ ok: false, code: "plan_not_stopped" });
    // act 段一次都不能跑：既没有执行模型调用，也没有 act 的 phase_start
    expect(state.ranModels).toEqual(["m-plan"]);
    expect(state.ranModels).not.toContain("m-act");
    expect(actPhaseStarts(events)).toHaveLength(0);
    // 计划 run 还挂着时不能只丢一个错误就完：要补终态，UI 不会一直转圈
    expect(events.some((event) => event.type === "error")).toBe(true);
    expect(events.some((event) => event.type === "done" && event.reason === "error")).toBe(true);
  });

  it("P 段 done 非 stop（cancelled）：不进 A，错误里说明结束原因", async () => {
    setupPairSession();
    state.runBehaviors["m-plan"] = { doneReason: "cancelled", text: "半截计划" };
    const events: AgentStreamEvent[] = [];

    const result = await runPair(events);

    expect(result).toMatchObject({ ok: false, code: "plan_not_stopped" });
    expect(state.ranModels).toEqual(["m-plan"]);
    expect(actPhaseStarts(events)).toHaveLength(0);
    expect(
      events.some((event) => event.type === "error" && event.message.includes("cancelled")),
    ).toBe(true);
  });

  it("P 段正文为空：不进 A", async () => {
    setupPairSession();
    state.runBehaviors["m-plan"] = { doneReason: "stop", text: "  \n\t " };
    const events: AgentStreamEvent[] = [];

    const result = await runPair(events);

    expect(result).toMatchObject({ ok: false, code: "plan_empty" });
    expect(state.ranModels).toEqual(["m-plan"]);
    expect(actPhaseStarts(events)).toHaveLength(0);
  });

  it("P 段成功：A 段执行，计划文本在执行段 systemPrompt 里恰好出现一次", async () => {
    setupPairSession();
    const planText = [
      "1. 在 src/login.ts 的 validateLogin 中先对用户名调用 trim()。",
      "2. 若结果为空则返回用户名必填错误，不发请求。保留密码中的空格。",
      "3. 运行 vitest run src/login.test.ts，确认空白用户名和合法登录两组测试通过。",
    ].join("\n");
    state.runBehaviors["m-plan"] = { doneReason: "stop", text: planText };
    state.runBehaviors["m-act"] = { doneReason: "stop", text: "已按计划改完" };
    const events: AgentStreamEvent[] = [];

    const result = await runPair(events);

    expect(result.ok).toBe(true);
    expect(state.ranModels).toEqual(["m-plan", "m-act"]);
    expect(actPhaseStarts(events)).toHaveLength(1);

    const planConfig = state.sessionConfigs[0]!;
    const actConfig = state.sessionConfigs.at(-1)!;
    expect(planConfig.model).toBe("m-plan");
    expect(actConfig.model).toBe("m-act");
    expect(planConfig.systemPrompt).toContain("【Plan → Act 交接】");
    expect(planConfig.systemPrompt).toContain("轻量模型");

    // 计划只注入一次：执行段 systemPrompt 中该正文出现次数必须恰好为 1（不是仅包含）
    const actPrompt = String(actConfig.systemPrompt ?? "");
    expect(actPrompt).not.toContain("【Plan → Act 交接】");
    expect(actPrompt.split(planText)).toHaveLength(2);
    // 计划段自己不注入计划，避免同一份计划既在输入又在输出里
    expect(String(planConfig.systemPrompt ?? "")).not.toContain(planText);

    // 计划段的 done(stop) 不推给 UI，只有执行段结束才收尾
    const dones = events.filter(
      (event): event is Extract<AgentStreamEvent, { type: "done" }> => event.type === "done",
    );
    expect(dones.map((event) => event.reason)).toEqual(["stop"]);
  });
});

describe("专家讨论桥", () => {
  it("discuss 以当前会话发起讨论，等结论后把结论/缺席人映射回 Agent", async () => {
    state.sessionRecord = { session: { id: "discuss-session", mode: "interactive" }, messages: [], taskLists: [] };
    state.sessionConfigs = [];
    vi.mocked(listProviders).mockResolvedValue([providerSummary("p1", "m1")]);
    discussionService.createDiscussion.mockReset().mockResolvedValue({ id: "d1" });
    discussionService.whenSettled.mockClear();
    discussionService.getDiscussion.mockReturnValue({
      id: "d1",
      sessionId: "discuss-session",
      topic: "选哪种鉴权",
      status: "completed",
      hostId: "expert-fe",
      members: [
        { id: "expert-fe", name: "前端专家" },
        { id: "expert-be", name: "后端专家" },
      ],
      rounds: 2,
      completedRounds: 2,
      posts: [],
      conclusion: {
        consensus: ["用 HttpOnly Cookie"],
        disagreements: [],
        actions: ["改登录页"],
        openQuestions: ["旧客户端兼容"],
        participation: {
          present: [],
          absent: [{ memberId: "expert-be", memberName: "后端专家", reason: "超时" }],
        },
        coveredRounds: 2,
        createdAt: 1,
      },
      createdAt: 1,
      updatedAt: 2,
    });

    await runAgentRequest(
      {
        sessionId: "discuss-session",
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "定一下鉴权方案",
        collaborationEnabled: true,
        history: [],
        providerId: "p1",
        model: "m1",
      },
      { sessions: new Map() },
    );

    const config = state.sessionConfigs.at(-1)!;
    const bridge = config.discussionBridge as {
      start: (input: { topic: string; memberIds: string[]; rounds?: number }) => Promise<{ id: string }>;
      status: (id: string) => Promise<{ done: boolean; outcome: { status: string; members: string[]; conclusion: { consensus: string[]; actions: string[]; openQuestions: string[] } | null; absent: Array<{ memberName: string; reason: string }> } }>;
    };
    const started = await bridge.start({ topic: "选哪种鉴权", memberIds: ["expert-fe", "expert-be"], rounds: 2 });
    const result = await bridge.status(started.id);
    expect(result.done).toBe(true);
    const outcome = result.outcome;

    // 发起参数：会话由主进程补，主持人缺省取第一位成员
    expect(discussionService.createDiscussion).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "discuss-session",
        hostId: "expert-fe",
        memberIds: ["expert-fe", "expert-be"],
        rounds: 2,
      }),
      [],
      { providerId: "p1", modelId: "m1" },
    );
    expect(discussionService.whenSettled).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      status: "completed",
      members: ["前端专家", "后端专家"],
      conclusion: {
        consensus: ["用 HttpOnly Cookie"],
        actions: ["改登录页"],
        openQuestions: ["旧客户端兼容"],
      },
      absent: [{ memberName: "后端专家", reason: "超时" }],
    });
    vi.mocked(listProviders).mockResolvedValue([]);
  });
});
