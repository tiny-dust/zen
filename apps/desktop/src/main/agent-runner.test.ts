// 复现/回归：runAgentRequest 前置（查会话/落库/清旧 run）抛错只能走 {ok:false}，
// 不能让 agent:run IPC reject——渲染层 send() 会因此卡死运行态（发送无反应 + 侧栏一直转圈）。
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  sessionRecord: { session: { id: "s1" }, messages: [], taskLists: [] } as unknown,
  appendError: null as Error | null,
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
    { doneReason?: "stop" | "cancelled" | "error" | "max_steps"; emitDone?: boolean; text?: string }
  >,
}));

// 假 AgentSession：构造时拿 emit，start 时直接推一段正文 + done，覆盖两阶段编排
vi.mock("@zen/agent-core", () => ({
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
vi.mock("./mcp-ipc", () => ({ enabledMcpTools: vi.fn(async () => []) }));
vi.mock("./expert-store", () => ({ loadExperts: vi.fn(async () => state.experts) }));
vi.mock("./team-store", () => ({ loadTeams: vi.fn(async () => state.teams) }));
vi.mock("./model-capabilities", () => ({ inspectModelCapabilities: vi.fn(() => ({})) }));
vi.mock("./model-db", () => ({
  getSelection: vi.fn(async () => ({ providerId: null, modelId: null })),
  listProviders: vi.fn(async () => []),
  loadProviderApiKey: vi.fn(async () => ""),
  isChatGptAuthProvider: vi.fn(() => false),
}));
vi.mock("./prompt-presets", () => ({ resolvePromptText: vi.fn(() => "") }));
vi.mock("./sandbox", () => ({ resolveWorkspaceDir: vi.fn() }));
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
  appendMessage: vi.fn(() => {
    if (state.appendError) {
      throw state.appendError;
    }
  }),
  appendSessionModelHistory: vi.fn(),
  createSession: vi.fn(),
  createWorkspace: vi.fn(),
  ensureSessionTitle: vi.fn(),
  getSession: vi.fn(() => state.sessionRecord),
  getWorkspace: vi.fn(() => null),
  listWorkspaceGroups: vi.fn(() => []),
  loadSessionModelHistory: vi.fn(() => null),
  recordGoalUsage: vi.fn(),
  rewriteSessionModelHistory: vi.fn(),
  saveTaskList: vi.fn(),
  setSessionMode: vi.fn(),
}));

import { runAgentRequest } from "./agent-runner";
import { runMockAgent } from "@zen/agent-core";
import { listProviders } from "./model-db";
import { loadTeams } from "./team-store";
import { replySuggestions } from "./reply-suggestion";
import { appendMessage, recordGoalUsage, setSessionMode } from "./workspace-db";

import type { AgentStreamEvent, ProviderSummary } from "@zen/shared";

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

  it("未开专家模式：不读团队配置，下发空团队", async () => {
    state.sessionRecord = { session: { id: "plain-session", mode: "interactive" }, messages: [], taskLists: [] };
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

    expect(loadTeams).not.toHaveBeenCalled();
    expect(state.sessionConfigs.at(-1)?.teams).toEqual([]);
    vi.mocked(listProviders).mockResolvedValue([]);
  });
});

describe("P/A 阶段边界（gatePlanPhase 接入编排）", () => {
  const SESSION_ID = "pa-boundary";

  function setupPairSession(): void {
    state.sessionRecord = {
      session: {
        id: SESSION_ID,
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
    state.sessionConfigs = [];
    state.runBehaviors = {};
    state.doneReason = "stop";
  }

  function runPair(events: AgentStreamEvent[]) {
    return runAgentRequest(
      {
        sessionId: SESSION_ID,
        workspaceId: "common",
        workspaceRoot: "",
        userMessage: "做个功能",
        history: [],
        providerId: "p-act",
        model: "m-act",
      },
      { sessions: new Map(), send: (event) => events.push(event) },
    );
  }

  const actPhaseStarts = (events: AgentStreamEvent[]) =>
    events.filter((event) => event.type === "phase_start" && event.phase === "act");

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
    const planText = "1. 阅读登录页\n2. 改造表单校验";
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

    // 计划只注入一次：执行段 systemPrompt 中该正文出现次数必须恰好为 1（不是仅包含）
    const actPrompt = String(actConfig.systemPrompt ?? "");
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
