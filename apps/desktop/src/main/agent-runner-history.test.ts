import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./managed-services-ipc", () => ({ createManagedServiceBridge: () => ({ acquire: vi.fn(), release: vi.fn() }) }));
vi.mock("./workspace-auto-isolation", () => ({ createAutomaticMutationBridge: () => ({
  activate: async () => undefined,
  prepare: async (paths?: string[]) => ({ token: "fixture-grant", cwd: paths?.[0] }),
  begin: async () => "fixture-grant", finish: async () => undefined,
  complete: async () => ({ pending: [], conflicts: [] }),
}) }));
vi.mock("./workspace-control", () => ({
  createMutationBridge: () => ({ begin: async () => "token", finish: async () => undefined }),
  withWorkspaceMutation: async (_request: unknown, action: () => Promise<unknown>) => action(),
}));
vi.mock("./agent-process", async () => ({ ProcessAgentSession: (await import("@vela/agent-core")).AgentSession }));

const state = vi.hoisted(() => ({
  configs: [] as unknown[],
  starts: [] as unknown[][],
  history: {
    messages: [
      { role: "user", content: "上一轮" },
      {
        role: "assistant",
        content: [{ type: "reasoning", text: "思考", providerOptions: { anthropic: { signature: "signed" } } }],
      },
    ],
    instructions: "[上下文已压缩] 上轮摘要",
  } as unknown,
  mcpTools: [] as unknown[],
}));

vi.mock("@vela/agent-core", () => ({
  AgentSession: class {
    constructor(config: unknown) {
      state.configs.push(config);
    }
    start(...args: unknown[]) {
      state.starts.push(args);
      return Promise.resolve();
    }
    cancel() {
      return Promise.resolve();
    }
  },
  runMockAgent: vi.fn(),
}));
// The unit test must not discover plugins installed in the developer's home directory.
vi.mock("./codex-plugins", () => ({ pluginSkillPaths: async (paths: string[]) => paths }));
vi.mock("@vela/skills", () => ({ prepareSkillContext: vi.fn(async () => ({ skills: [], skillRouter: "" })) }));
vi.mock("./user-ipc", () => ({ loadAppSettings: vi.fn(async () => ({})) }));
vi.mock("./memory-conversations", () => ({
  readConversationSettings: vi.fn(async () => ({ enabled: false })),
  readPersonaBlock: vi.fn(async () => "用户档案"),
  readFactContext: vi.fn(async () => ({ block: "常驻事实", remaining: [] })),
  renderRecallBlock: vi.fn(async () => "相关对话"),
}));
vi.mock("./agent-images", () => ({
  loadImageAttachments: vi.fn(),
  isImagePath: vi.fn(() => false),
  withImageAnalysisText: vi.fn(),
}));
vi.mock("./agent-services", () => ({ getAgentServicesRegistry: vi.fn(() => null) }));
vi.mock("./browser/service", () => ({
  getBrowserRegistry: vi.fn(() => ({ forScope: () => ({}) })),
  createScopeBrowserBridge: vi.fn(() => ({})),
}));
vi.mock("./lark/ipc", () => ({ notifyLarkEvent: vi.fn() }));
vi.mock("./memory", () => ({
  appendMemoryNote: vi.fn(),
  readMemorySnapshot: vi.fn(async () => null),
  renderMemoryContext: vi.fn(),
}));
vi.mock("./mcp-ipc", () => ({ collectMcpReadiness: vi.fn(async () => ({ tools: state.mcpTools, issues: [] })) }));
vi.mock("./model-capabilities", () => ({ inspectModelCapabilities: vi.fn(() => ({})) }));
vi.mock("./model-db", () => ({
  getSelection: vi.fn(async () => ({ providerId: "p-anthropic", modelId: "claude-sonnet-4-6" })),
  listProviders: vi.fn(async () => [
    { id: "p-anthropic", protocol: "anthropic-messages", baseUrl: "https://example.invalid", models: [] },
    { id: "p-openai", protocol: "openai-responses", baseUrl: "https://example.invalid", models: [] },
  ]),
  loadProviderApiKey: vi.fn(async () => "test-key"),
  isChatGptAuthProvider: vi.fn(() => false),
}));
vi.mock("./prompt-presets", () => ({ resolvePromptText: vi.fn(() => "system") }));
vi.mock("./sandbox", () => ({ resolveWorkspaceDir: vi.fn(async () => ({ dir: "/tmp/test-workspace" })) }));
vi.mock("./session-worktree", () => ({ resolveSessionWorktreeRoot: vi.fn(async () => null) }));
vi.mock("./session-checkpoints", () => ({ beginTurnCheckpoint: vi.fn(async () => 1) }));
vi.mock("./websearch-auth-store", () => ({ getWebSearchApiKeys: vi.fn(async () => ({})) }));
vi.mock("./zen-dir", () => ({
  loadAgentSettings: vi.fn(async () => ({
    sandboxMode: "off", permissionMode: "auto", skillExtraPaths: [], approvalRules: [],
  })),
}));
vi.mock("./workspace-db", () => ({
  appendMessage: vi.fn(),
  appendSessionModelHistory: vi.fn(),
  ensureSessionTitle: vi.fn(),
  getSession: vi.fn(() => ({ session: { id: "s1", mode: "interactive" }, messages: [], taskLists: [] })),
  getWorkspace: vi.fn(() => ({ path: "/tmp/test-workspace" })),
  loadSessionModelHistory: vi.fn(() => state.history),
  recordGoalUsage: vi.fn(),
  rewriteSessionModelHistory: vi.fn(),
  saveTaskList: vi.fn(),
  setSessionMode: vi.fn(),
}));

import { prepareSkillContext } from "@vela/skills";
import { isImagePath, loadImageAttachments, withImageAnalysisText } from "./agent-images";
import { runAgentRequest } from "./agent-runner";
import { collectMcpReadiness } from "./mcp-ipc";
import { readConversationSettings, renderRecallBlock } from "./memory-conversations";
import { listProviders, loadProviderApiKey } from "./model-db";
import { inspectModelCapabilities } from "./model-capabilities";
import { loadSessionModelHistory } from "./workspace-db";

describe("runAgentRequest 跨模型历史回放", () => {
  it("passes unavailable MCP reasons alongside healthy tools instead of hiding configured services", async () => {
    const tools = [{ serverId: "healthy-id", serverName: "healthy", name: "list", inputSchema: { type: "object" } }];
    const issues = [{ serverName: "x-doc", message: "请重新授权", requiresAuth: true }];
    vi.mocked(collectMcpReadiness).mockResolvedValueOnce({ tools, issues });
    await runAgentRequest({ sessionId: "s1", workspaceId: "w1", workspaceRoot: "", userMessage: "继续", autoPlan: false }, { sessions: new Map() });
    expect(state.configs[0]).toEqual(expect.objectContaining({ mcpTools: tools, mcpConnectionIssues: issues }));
  });
  beforeEach(() => {
    vi.clearAllMocks();
    state.configs.length = 0;
    state.starts.length = 0;
    state.mcpTools = [{ name: "oldTool" }];
    state.history = {
      messages: [
        { role: "user", content: "上一轮" },
        {
          role: "assistant",
          content: [{ type: "reasoning", text: "思考", providerOptions: { anthropic: { signature: "signed" } } }],
        },
      ],
      instructions: "[上下文已压缩] 上轮摘要",
    };
  });

  it("本地 Super-agent 复用用户消息标识，不转发原生历史、远端工单内容或确认请求", async () => {
    vi.mocked(listProviders).mockResolvedValueOnce([{
      id: "p-openai", name: "Example", protocol: "openai-chat", baseUrl: "https://example.invalid",
      hasApiKey: true, apiKeyMask: "", enabled: true, createdAt: 1, updatedAt: 1,
      models: [{ id: "tool-model", name: "Tool model", enabled: true, capabilities: { toolCall: true } }],
    }]);
    const confirmRemote = vi.fn();
    const framework = "deepseek-superagent-local";
    const result = await runAgentRequest({
      sessionId: "s1", workspaceId: "w1", workspaceRoot: "", userMessage: "新任务",
      display: { id: "m-local", content: "新任务" }, providerId: "p-openai", model: "tool-model", framework,
      history: [{ role: "assistant", content: "远端工单回复" }],
    }, { sessions: new Map(), confirmRemote });
    expect(result.ok, result.error).toBe(true);
    expect(state.configs[0]).toMatchObject({ framework, frameworkRunId: "m-local", model: "tool-model" });
    expect(state.starts[0]).toEqual(["新任务", [], undefined, undefined]);
    expect(loadSessionModelHistory).not.toHaveBeenCalled();
    expect(confirmRemote).not.toHaveBeenCalled();
  });

  it("每轮读取当前 MCP 工具和所选模型，但原样传递已压缩历史与 Anthropic thinking 元数据", async () => {
    const sessions = new Map();
    const first = await runAgentRequest(
      { sessionId: "s1", workspaceId: "w1", workspaceRoot: "", userMessage: "继续", history: [] },
      { sessions },
    );
    expect(first.ok).toBe(true);

    state.mcpTools = [{ name: "newTool" }];
    const second = await runAgentRequest(
      {
        sessionId: "s1", workspaceId: "w1", workspaceRoot: "", userMessage: "换模型继续",
        history: [{ role: "user", content: "展示层兜底历史" }],
        providerId: "p-openai", model: "gpt-6",
      },
      { sessions },
    );
    expect(second.ok).toBe(true);
    expect(loadSessionModelHistory).toHaveBeenCalledTimes(2);
    expect(state.configs).toEqual([
      expect.objectContaining({ model: "claude-sonnet-4-6", protocol: "anthropic-messages", mcpTools: [{ name: "oldTool" }] }),
      expect.objectContaining({ model: "gpt-6", protocol: "openai-responses", mcpTools: [{ name: "newTool" }] }),
    ]);
    expect(state.starts[1]).toEqual([
      "换模型继续",
      [{ role: "user", content: "展示层兜底历史" }],
      undefined,
      state.history,
    ]);
    expect(state.history).toEqual(expect.objectContaining({ instructions: "[上下文已压缩] 上轮摘要" }));
  });

  it("只按本轮正文召回，召回失败也保留常驻记忆", async () => {
    const settings = { enabled: true, recall: true, autoSummarize: false, autoExtractFacts: false, topK: 3, model: null };
    vi.mocked(readConversationSettings).mockResolvedValueOnce(settings).mockResolvedValueOnce(settings);
    const request = { sessionId: "s1", workspaceId: "w1", workspaceRoot: "", userMessage: "正文 加附件",
      display: { content: "正文" }, autoPlan: false };
    await runAgentRequest(request, { sessions: new Map() });
    expect(renderRecallBlock).toHaveBeenCalledExactlyOnceWith(settings, "正文", []);
    expect(state.configs[0]).toMatchObject({ memoryContext: "用户档案\n\n常驻事实", memoryRecall: "相关对话" });
    vi.mocked(renderRecallBlock).mockRejectedValueOnce(new Error("unavailable"));
    await runAgentRequest(request, { sessions: new Map() });
    expect(state.configs[1]).toMatchObject({ memoryContext: "用户档案\n\n常驻事实", memoryRecall: undefined });
  });

  it("每轮只扫描一次技能，将同一份列表和路由传给会话，读取失败时仍可继续", async () => {
    const context = { skills: [{ id: "coder", name: "coder", description: "编码" }], skillRouter: "按需使用", explicitSkillNames: ["demo"] };
    vi.mocked(prepareSkillContext).mockResolvedValueOnce(context).mockRejectedValueOnce(new Error("unavailable"));
    const request = { sessionId: "s1", workspaceId: "w1", workspaceRoot: "", userMessage: "/skill:demo /skill:from-attachment",
      display: { content: "/skill:demo" }, autoPlan: false };
    await runAgentRequest(request, { sessions: new Map() });
    expect(prepareSkillContext).toHaveBeenCalledExactlyOnceWith([], "/skill:demo");
    expect(state.configs[0]).toMatchObject(context);
    await runAgentRequest(request, { sessions: new Map() });
    expect(state.configs[1]).toMatchObject({ skills: [], skillRouter: "" });
  });

  it("API Key 模型按本机配置决定原生视觉、推理和上下文长度，停用后拒绝旧会话请求", async () => {
    const provider = {
      id: "p-anthropic", name: "Example", protocol: "anthropic-messages" as const, baseUrl: "https://example.invalid",
      hasApiKey: true, apiKeyMask: "", enabled: true, createdAt: 1, updatedAt: 1,
      models: [{ id: "claude-sonnet-4-6", name: "Manual", enabled: true,
        capabilities: { vision: true, reasoning: false, contextWindow: 120000 } }],
    };
    vi.mocked(listProviders).mockResolvedValueOnce([provider]).mockResolvedValueOnce([{ ...provider, enabled: false }]);
    vi.mocked(inspectModelCapabilities).mockReturnValueOnce({ vision: false, reasoning: true });
    vi.mocked(isImagePath).mockReturnValueOnce(true);
    vi.mocked(loadImageAttachments).mockResolvedValueOnce([]);
    const request = { sessionId: "s1", workspaceId: "w1", workspaceRoot: "", userMessage: "检查截图", autoPlan: false,
      attachments: [{ name: "example.png", path: "example.png" }] };
    await expect(runAgentRequest(request, { sessions: new Map() })).resolves.toMatchObject({ ok: true });
    expect(state.configs[0]).toMatchObject({ reasoning: false, contextWindow: 120000 });
    expect(loadImageAttachments).toHaveBeenCalledOnce();
    expect(withImageAnalysisText).not.toHaveBeenCalled();
    await expect(runAgentRequest(request, { sessions: new Map() })).resolves.toMatchObject({ ok: false });
    expect(loadProviderApiKey).toHaveBeenCalledOnce();
    expect(state.starts).toHaveLength(1);
  });

  it("MCP 工具准备一直挂起时，有界等待后仍启动模型且不注册未就绪工具", async () => {
    vi.useFakeTimers();
    vi.mocked(collectMcpReadiness).mockImplementationOnce(() => new Promise(() => {}));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const sessions = new Map();
      const run = runAgentRequest(
        {
          sessionId: "s1",
          workspaceId: "w1",
          workspaceRoot: "",
          userMessage: "继续",
          history: [],
          autoPlan: false,
        },
        { sessions },
      );
      await vi.waitFor(() => expect(collectMcpReadiness).toHaveBeenCalledOnce());
      expect(state.starts).toHaveLength(0);

      // 超时定时器在前置 await 之后才创建：推进到 10s 再多跑一轮微任务，确保 MCP 超时回调已执行
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(run).resolves.toMatchObject({ ok: true });
      expect(state.starts).toHaveLength(1);
      expect(state.configs[0]).toMatchObject({
        mcpTools: [],
        mcpConnectionIssues: [{ serverName: "MCP", requiresAuth: false, message: "连接准备超时，本轮尚未获取工具清单" }],
      });
      expect(sessions.has("s1")).toBe(true);
      expect(warn).toHaveBeenCalledWith("[mcp] 工具准备超时，本轮不加载 MCP 工具");
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("持久化历史读取失败时仍传入展示层历史兜底", async () => {
    vi.mocked(loadSessionModelHistory).mockImplementationOnce(() => {
      throw new Error("history unavailable");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const history = [{ role: "user" as const, content: "旧问题" }];
      const result = await runAgentRequest(
        {
          sessionId: "s1",
          workspaceId: "w1",
          workspaceRoot: "",
          userMessage: "继续",
          history,
          autoPlan: false,
        },
        { sessions: new Map() },
      );
      expect(result.ok).toBe(true);
      expect(state.starts[0]).toEqual(["继续", history, undefined, undefined]);
      expect(warn).toHaveBeenCalledWith(
        "[model-history] 载入失败，回落 ChatTurn 历史:",
        expect.objectContaining({ message: "history unavailable" }),
      );
    } finally {
      warn.mockRestore();
    }
  });
});
