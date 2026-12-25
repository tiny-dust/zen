// 运行中发送默认排队（回归）：
// - 运行中发送文本/附件消息 → 一并入队（不打断当前 run），输入框与附件清空；
// - run 正常结束后队列按序自动续发（读取队列正文与附件，走 agent.run）；
// - 「立即插入」仍走 agent.insert（打断当前任务 → 先跑这条 → 自动恢复），
//   带附件的排队消息不支持插入执行（插入通道只传文本）；
// - 计划模式批准 → 以「批准执行」用户消息 + approvePlan 标记走 agent.run。
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultFramework, setDefaultFramework } from "@/stores/framework-default";
import { useChatStore } from "@/stores/chat";
import { useModelsStore } from "@/stores/models";

const agentRun = vi.fn();
const agentInsert = vi.fn();
const agentSteer = vi.fn();

function stubZen() {
  vi.stubGlobal("vela", {
    app: { info: vi.fn().mockResolvedValue({}) },
    agent: {
      onEvent: vi.fn(() => () => undefined),
      superConnection: vi.fn().mockResolvedValue({ available: true }),
      run: agentRun,
      insert: agentInsert,
      steer: agentSteer,
    },
    session: {
      create: vi.fn(async (_workspaceId: string | null, id?: string) => ({
        id: id ?? "created",
        title: "新会话",
        workspaceId: null,
        draft: "",
        pinned: false,
        archived: false,
        pairMode: true,
        createdAt: 1,
        updatedAt: 1,
      })),
      open: vi.fn(),
      setDraft: vi.fn(),
      rename: vi.fn(),
      trimMessages: vi.fn().mockResolvedValue(undefined),
      setWorkspace: vi.fn(),
      setMode: vi.fn(),
      setPhaseModel: vi.fn(),
      setRuntimeCli: vi.fn(),
      setModel: vi.fn(),
      setPairMode: vi.fn(),
      autoTitle: vi.fn().mockResolvedValue(""),
    },
    workspace: {
      list: vi.fn().mockResolvedValue([
        {
          id: "common",
          name: "公共区",
          kind: "common",
          path: null,
          archived: false,
          pinned: false,
          sessions: [],
        },
      ]),
    },
    git: {
      info: vi.fn().mockResolvedValue({ repo: "", branch: "" }),
      status: vi.fn().mockResolvedValue(null),
    },
  });
}

let pinia: ReturnType<typeof createPinia>;

beforeEach(() => {
  localStorage.clear();
  pinia = createPinia();
  setActivePinia(pinia);
  stubZen();
  // 发送路径前置：模型已选中，跳过 modelsStore.refresh
  const models = useModelsStore();
  models.selection = { providerId: "p1", modelId: "m1" };
});

afterEach(() => {
  disposePinia(pinia);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("Auto 聊天策略", () => {
  beforeEach(() => {
    useModelsStore().providers = ["p1", "p2"].map(id => ({
      id, name: id, protocol: "openai-chat", baseUrl: "", enabled: true,
      hasApiKey: true, apiKeyMask: "", createdAt: 1, updatedAt: 1,
      models: [
        { id: "m1", name: "Pro", enabled: true, capabilities: { toolCall: true, reasoning: true } },
        { id: "flash", name: "Flash", enabled: true, capabilities: { toolCall: true } },
        { id: "image", name: "Image", enabled: id === "p2", capabilities: { toolCall: true, vision: true } },
      ],
    }));
    agentRun.mockResolvedValue({ ok: true });
  });
  const finish = (chat: ReturnType<typeof useChatStore>) =>
    chat.handleStreamEvent({ type: "done", sessionId: chat.sessionId, reason: "cancelled" });

  it("逐轮选模型与团队，预览匹配发送，手动团队和会话模型不变", async () => {
    const chat = useChatStore();
    chat.setExpertMode(true);
    chat.setCollaborationEnabled(true);
    useModelsStore().setAutoRoute(true);
    await chat.setSessionFramework("auto");
    chat.input = "你好";
    const preview = chat.autoPreview;
    expect(preview).toMatchObject({ framework: "vela", modelId: "flash", collaborationEnabled: false });
    await chat.send();
    const first = agentRun.mock.calls[0]![0];
    expect(first).toMatchObject({ providerId: "p1", model: "flash", collaborationEnabled: false, expertMode: false });
    expect(first.framework).toBeUndefined();
    expect(first.display.meta.autoRoute).toEqual(preview);
    expect(chat.messages[0]?.meta?.autoRoute).toEqual(preview);
    expect(chat.effectiveSelection.modelId).toBe("m1");
    expect(useModelsStore().lastRouting).toBeNull();
    finish(chat);
    chat.input = "并行实现前后端";
    await chat.send();
    expect(agentRun.mock.calls[1]![0]).toMatchObject({ model: "m1", collaborationEnabled: true, expertMode: false });
    expect(chat.collaborationEnabled).toBe(true);
    finish(chat);
    chat.input = "继续，不要启用团队";
    await chat.send();
    expect(agentRun.mock.calls[2]![0].collaborationEnabled).toBe(false);
    await chat.setSessionFramework("vela");
    expect(chat.autoAgent).toBe(false);
    expect(chat.collaborationEnabled).toBe(true);
    expect(chat.expertMode).toBe(true);
    expect(chat.activeModelSelection.modelId).toBe("m1");
    expect(window.vela!.agent.superConnection).not.toHaveBeenCalled();
  });

  it("仅允许本机工单，续跑保留同一模型与框架，切换 CLI 退出 Auto", async () => {
    const chat = useChatStore();
    await chat.setSessionFramework("auto");
    chat.input = "处理工单 #128";
    await chat.send();
    finish(chat);
    await chat.send("继续");
    for (const [request] of agentRun.mock.calls) {
      expect(request).toMatchObject({
        framework: "deepseek-superagent-local", providerId: "p1", model: "m1", history: [], collaborationEnabled: false,
      });
    }
    expect(agentRun.mock.calls[1]![0].display.meta.autoRoute.reason).toBe("continue");
    expect(window.vela!.agent.superConnection).not.toHaveBeenCalled();
    await chat.setSessionRuntimeCli("codex");
    expect(chat.autoAgent).toBe(false);
  });

  it("当前供应商无视觉模型时保留草稿、图片和历史，不跨供应商；启用后走原生", async () => {
    const chat = useChatStore();
    await chat.setSessionFramework("auto");
    const original = { id: "old", role: "user" as const, content: "原始内容", createdAt: 1 };
    chat.messages = [original];
    chat.startEditFrom(original);
    chat.input = "调研图中内容";
    chat.attachments = [{ id: "a", name: "test.png", isImage: true, path: "test.png", size: 5 }];
    await chat.send();
    expect(agentRun).not.toHaveBeenCalled();
    expect(chat.lastError).toContain("视觉");
    expect(chat.input).toBe("调研图中内容");
    expect(chat.attachments).toHaveLength(1);
    expect(window.vela!.session.trimMessages).not.toHaveBeenCalled();
    useModelsStore().providers[0]!.models[2]!.enabled = true;
    await chat.send();
    expect(agentRun.mock.calls[0]![0]).toMatchObject({ providerId: "p1", model: "image" });
    expect(agentRun.mock.calls[0]![0].framework).toBeUndefined();
  });

  it("排队记住 Auto 和原供应商，切换远端后不会立即插入或使用远端", async () => {
    const chat = useChatStore();
    chat.input = "第一条";
    await chat.send();
    await chat.setSessionFramework("auto");
    chat.input = "调研主流框架";
    await chat.send();
    const id = chat.queuedMessages[0]!.id;
    await chat.insertQueued(id);
    expect(agentInsert).not.toHaveBeenCalled();
    await chat.setSessionFramework("deepseek-superagent");
    await chat.setSessionModel("p2", "flash");
    finish(chat);
    await chat.insertQueued(id);
    expect(agentRun.mock.calls[1]![0]).toMatchObject({
      framework: "deep-agents", providerId: "p1", model: "m1", collaborationEnabled: false,
    });
    expect(chat.framework).toBe("deepseek-superagent");
    expect(chat.queuedMessages).toHaveLength(0);
  });

  it("两阶段 Auto 先走内置 Plan，实际执行结果回写消息，继续时复用而不重复决策", async () => {
    const chat = useChatStore();
    await chat.setSessionFramework("auto");
    await chat.setPhaseModel("plan", "p1", "m1");
    await chat.setPhaseModel("act", "p1", "flash");
    chat.input = "帮我完成这个任务";
    await chat.send();
    const first = agentRun.mock.calls[0]![0];
    expect(first.framework).toBeUndefined();
    expect(first.planRouting).toMatchObject({ nativeOnly: false });
    expect(first.display.meta.autoRoute.planner).toBe("pending");
    expect(chat.allowInsert).toBe(false);
    chat.handleStreamEvent({ type: "phase_start", sessionId: chat.sessionId, phase: "act",
      autoRoute: { messageId: first.display.id, framework: "deepseek-superagent-local",
        collaborationEnabled: false, planner: "plan" } });
    expect(chat.messages[0]?.meta).toMatchObject({
      framework: "deepseek-superagent-local",
      autoRoute: { planner: "plan", framework: "deepseek-superagent-local", modelId: "flash" },
    });
    expect(chat.allowInsert).toBe(false);
    finish(chat);
    chat.input = "继续";
    await chat.send();
    const next = agentRun.mock.calls[1]![0];
    expect(next).toMatchObject({ framework: "deepseek-superagent-local", model: "flash", autoPlan: false });
    expect(next.planRouting).toBeUndefined();
    expect(next.history).toEqual([]);
  });

  it("用户明确关闭团队时约束 Plan，不能按本地关键词误开启", async () => {
    const chat = useChatStore();
    await chat.setSessionFramework("auto");
    await chat.setPhaseModel("plan", "p1", "m1");
    await chat.setPhaseModel("act", "p1", "flash");
    chat.input = "不要开启团队，调研三个方案";
    await chat.send();
    const request = agentRun.mock.calls[0]![0];
    expect(request.planRouting.team).toBe(false);
    expect(request.framework).toBeUndefined();
    chat.handleStreamEvent({ type: "phase_start", sessionId: chat.sessionId, phase: "act",
      autoRoute: { messageId: request.display.id, framework: "vela", collaborationEnabled: false, planner: "plan" } });
    expect(chat.allowInsert).toBe(true);
    expect(chat.messages[0]?.meta?.autoRoute).toMatchObject({ framework: "vela", collaborationEnabled: false, planner: "plan" });
  });

  it("保留 Plan/Act 编排，批准时切到 Act，批准前不切框架", async () => {
    const chat = useChatStore();
    await chat.setSessionFramework("auto");
    await chat.setPhaseModel("plan", "p1", "m1");
    await chat.setPhaseModel("act", "p1", "flash");
    chat.input = "调研几个框架";
    expect(chat.autoPreview).toMatchObject({ planner: "pending", modelId: "flash", planModelId: "m1" });
    await chat.setSessionMode("plan");
    await chat.send();
    expect(agentRun.mock.calls[0]![0].model).toBe("m1");
    finish(chat);
    await chat.approvePlan();
    expect(agentRun.mock.calls[1]![0]).toMatchObject({ model: "flash", approvePlan: true });
    for (const [request] of agentRun.mock.calls) {
      expect(request.fixedModel).toBeUndefined();
      expect(request.framework).toBeUndefined();
    }
  });

  it("新会话可默认 Auto，旧会话按各自偏好恢复，定时任务仍保留具体框架", async () => {
    const chat = useChatStore();
    setDefaultFramework("common", "auto");
    expect(defaultFramework("common")).toBe("vela");
    await chat.newTask("common");
    expect(chat.autoAgent).toBe(true);
    const session = { id: chat.sessionId, title: "T", workspaceId: "common", draft: "",
      pinned: false, archived: false, createdAt: 1, updatedAt: 1 };
    setDefaultFramework("common", "vela");
    await chat.newTask("common");
    expect(chat.autoAgent).toBe(false);
    vi.mocked(window.vela!.session.open).mockResolvedValue({ session, messages: [] });
    await chat.loadSession(session);
    expect(chat.autoAgent).toBe(true);
    expect(window.vela!.session.setRuntimeCli).not.toHaveBeenCalled();
  });
});

describe("框架分派与上下文", () => {
  it.each([
    ["deep-agents", "openai-agents"],
    ["deepseek-superagent-local", "deepseek-superagent"],
  ] as const)("%s 排队前冻结框架和模型，切换到 %s 后不能插入或串入历史", async (framework, next) => {
    const chat = useChatStore();
    const models = useModelsStore();
    models.providers = [{
      id: "p1", name: "test", protocol: "openai-chat", baseUrl: "", enabled: true,
      hasApiKey: true, apiKeyMask: "", createdAt: 1, updatedAt: 1,
      models: ["m1", "m2"].map(id => ({ id, name: id, enabled: true, capabilities: { toolCall: true } })),
    }];
    agentRun.mockResolvedValue({ ok: true });
    chat.input = "原生内容";
    await chat.send();
    await chat.setSessionFramework(framework);
    expect(window.vela!.session.setRuntimeCli).toHaveBeenCalledWith(chat.sessionId, null, framework);
    chat.input = "隔离执行";
    await chat.send();
    const id = chat.queuedMessages[0]!.id;
    await chat.insertQueued(id);
    expect(agentInsert).not.toHaveBeenCalled();
    await chat.setSessionFramework(next);
    await chat.setSessionModel("p1", "m2");
    chat.handleStreamEvent({ type: "done", sessionId: chat.sessionId, reason: "cancelled" });
    await chat.insertQueued(id);
    expect(agentRun.mock.calls.at(-1)?.[0]).toMatchObject({
      framework, model: "m1", providerId: "p1", history: [], collaborationEnabled: false,
    });
    expect(window.vela!.agent.superConnection).not.toHaveBeenCalled();
    expect(chat.allowInsert).toBe(false);
    expect(chat.framework).toBe(next);
    chat.handleStreamEvent({ type: "delta", sessionId: chat.sessionId, text: "独立的结果" });
    chat.handleStreamEvent({ type: "done", sessionId: chat.sessionId, reason: "stop" });
    await chat.setSessionFramework("vela");
    chat.input = "继续";
    await chat.send();
    const history = JSON.stringify(agentRun.mock.calls.at(-1)?.[0].history);
    expect(history).toContain("原生内容");
    expect(history).not.toContain("隔离执行");
    expect(history).not.toContain("独立的结果");
  });

  it.each(["openai-agents", "deepseek-superagent-local"] as const)("%s 缺少兼容模型不吞草稿也不自动切换", async (framework) => {
    const chat = useChatStore();
    await chat.setSessionFramework(framework);
    chat.input = "等我选好模型";
    await chat.send();
    expect(chat.input).toBe("等我选好模型");
    expect(chat.framework).toBe(framework);
    expect(chat.lastError).toContain("工具调用");
    expect(agentRun).not.toHaveBeenCalled();
  });

  it("本地 Super-agent 只接受纯文本，阻止发送时保留附件和原稿", async () => {
    const chat = useChatStore();
    await chat.setSessionFramework("deepseek-superagent-local");
    chat.input = "处理这个文件";
    chat.attachments = [{ id: "a", path: "a", name: "a", size: 2, isImage: false }];
    await chat.send();
    expect(chat.input).toBe("处理这个文件");
    expect(chat.attachments).toHaveLength(1);
    expect(chat.lastError).toContain("纯文本");
    expect(agentRun).not.toHaveBeenCalled();
    expect(window.vela!.agent.superConnection).not.toHaveBeenCalled();
  });

  it("远端拒绝时恢复原稿，移除未发送气泡，不触发本地标题生成", async () => {
    const chat = useChatStore();
    await chat.setSessionFramework("deepseek-superagent");
    agentRun.mockResolvedValueOnce({ ok: false, code: "remote_not_sent", error: "未发送" });
    chat.input = "请检查工单";
    await chat.send();
    expect(agentRun.mock.calls[0]![0]).toMatchObject({ framework: "deepseek-superagent", history: [], model: undefined });
    expect(chat.messages).toHaveLength(0);
    expect(chat.input).toBe("请检查工单");
    expect(window.vela!.session.rename).not.toHaveBeenCalled();
  });
});

describe("新会话 P/A 默认", () => {
  it("启动草稿与正常新建默认开启，用户关闭后首发补建保持关闭", async () => {
    const chat = useChatStore();
    expect(chat.pairMode).toBe(true);

    await chat.newTask();
    expect(chat.pairMode).toBe(true);
    expect(window.vela?.session.setPairMode).not.toHaveBeenCalled();

    await chat.newTask(undefined, false);
    expect(chat.pairMode).toBe(true);
    await chat.setPairMode(false);
    agentRun.mockResolvedValueOnce({ ok: true });
    chat.input = "单模型执行";
    await chat.send();
    expect(window.vela?.session.setPairMode).toHaveBeenCalledWith(chat.sessionId, false);
  });
});

describe("运行中发送 = 排队编排", () => {
  it("多条浏览器标注单独发送，保留草稿，按序匹配同名元素，运行中排队并在插队时展开", async () => {
    const chat = useChatStore();
    const notes = ["#first", "#second"].map((selector, id) => ({
      id, note: "备注" + id,
      ref: {
        selector, selectorCandidates: [selector], tag: "button", id: "", className: "",
        text: "/skill:test $el:[note-2]", type: "", name: "", ariaLabel: "", placeholder: "",
        href: "", role: "", pageUrl: "https://example.test/", pageTitle: "",
        rect: { x: 0, y: 0, width: 10, height: 10 },
      },
    }));
    chat.input = "草稿";
    chat.attachments = [{ id: "a", path: "a", name: "a", size: 2, isImage: false }];
    expect(chat.sendBrowserAnnotations(notes, "other")).toBe(false);
    agentRun.mockResolvedValueOnce({ ok: true });
    expect(chat.sendBrowserAnnotations(notes, chat.sessionWorkspaceId)).toBe(true);
    expect(chat.sendBrowserAnnotations(notes, chat.sessionWorkspaceId)).toBe(false);
    await vi.waitFor(() => expect(agentRun).toHaveBeenCalledTimes(1));
    const sent = agentRun.mock.calls[0]![0].userMessage;
    expect(sent).toMatch(/#first.*备注0\n.*#second.*备注1/);
    expect(sent.match(/#second/g)).toHaveLength(1);
    expect(chat.input).toBe("草稿");
    expect(chat.attachments).toHaveLength(1);
    expect(chat.messages.find(m => m.role === "user")?.meta?.elementMarks).toHaveLength(2);
    expect(chat.sendBrowserAnnotations(notes, chat.sessionWorkspaceId)).toBe(true);
    expect(chat.queuedMessages).toHaveLength(1);
    agentInsert.mockResolvedValueOnce({ ok: true });
    await chat.insertQueued(chat.queuedMessages[0]!.id);
    expect(agentInsert).toHaveBeenCalledWith(chat.sessionId, sent);
  });

  it("运行中文本消息入队：不打断当前 run，输入清空并提示已排队", async () => {
    const chat = useChatStore();

    // 先造一个运行中的会话
    agentRun.mockResolvedValueOnce({ ok: true });
    chat.input = "长任务";
    await chat.send();
    expect(chat.isRunning).toBe(true);

    chat.input = "补充一条指示";
    await chat.send();

    // 不再转向：不打断当前 run，消息进队列等自动续发
    expect(agentSteer).not.toHaveBeenCalled();
    expect(agentRun).toHaveBeenCalledTimes(1);
    expect(chat.queuedMessages.map((item) => item.text)).toEqual(["补充一条指示"]);
    expect(chat.input).toBe("");
    expect(chat.statusText).toContain("队列");
    // 队列消息尚未发出：不提前落本地气泡
    expect(chat.messages.some((message) => message.content === "补充一条指示")).toBe(false);
  });

  it("运行中带附件的消息随队列快照保存，composer 附件清空", async () => {
    const chat = useChatStore();

    agentRun.mockResolvedValueOnce({ ok: true });
    chat.input = "长任务";
    await chat.send();

    chat.addAttachment(
      { name: "截图.png", type: "image/png", size: 10 } as unknown as File,
      "/tmp/截图.png",
    );
    chat.input = "看这张图";
    await chat.send();

    expect(agentSteer).not.toHaveBeenCalled();
    expect(chat.queuedMessages).toHaveLength(1);
    expect(chat.queuedMessages[0]?.text).toBe("看这张图");
    expect(chat.queuedMessages[0]?.attachments?.map((item) => item.name)).toEqual(["截图.png"]);
    expect(chat.attachments).toEqual([]);
  });

  it("run 正常结束后队列自动续发：队列正文与附件走 agent.run", async () => {
    vi.useFakeTimers();
    const chat = useChatStore();

    agentRun.mockResolvedValue({ ok: true });
    chat.input = "长任务";
    await chat.send();

    chat.addAttachment(
      { name: "截图.png", type: "image/png", size: 10 } as unknown as File,
      "/tmp/截图.png",
    );
    chat.input = "看这张图";
    await chat.send();
    expect(chat.queuedMessages).toHaveLength(1);

    // run 正常结束（非取消/出错）→ 稍候自动续发队首
    chat.handleStreamEvent({ type: "done", sessionId: chat.sessionId, reason: "stop" });
    await vi.advanceTimersByTimeAsync(400);

    expect(agentSteer).not.toHaveBeenCalled();
    expect(agentRun).toHaveBeenCalledTimes(2);
    const request = agentRun.mock.calls[1]?.[0] as {
      userMessage: string;
      attachments?: Array<{ name: string; path: string }>;
    };
    expect(request.userMessage).toBe("看这张图");
    expect(request.attachments?.map((item) => item.name)).toEqual(["截图.png"]);
    expect(chat.queuedMessages).toHaveLength(0);
  });

  it.each(["自动续发", "空闲点发送"])("%s 只发送队列内容，不截断历史或覆盖编辑草稿", async (action) => {
    vi.useFakeTimers();
    const chat = useChatStore();
    const trimMessages = window.vela?.session.trimMessages;
    agentRun.mockResolvedValue({ ok: true });

    chat.input = "历史消息";
    await chat.send();
    const original = chat.messages[0]!;
    chat.handleStreamEvent({ type: "done", sessionId: chat.sessionId, reason: "stop" });
    chat.input = "长任务";
    await chat.send();
    chat.addAttachment(
      { name: "队列.png", type: "image/png", size: 10 } as File,
      "/tmp/queued.png",
    );
    chat.input = "排队的跟进";
    await chat.send();
    const queued = chat.queuedMessages[0]!;

    chat.startEditFrom(original);
    chat.input = "还没提交的改动";
    chat.addAttachment(
      { name: "草稿.png", type: "image/png", size: 10 } as File,
      "/tmp/draft.png",
    );
    const history = chat.messages.map((message) => message.id);

    if (action === "自动续发") {
      chat.handleStreamEvent({ type: "done", sessionId: chat.sessionId, reason: "stop" });
      await vi.advanceTimersByTimeAsync(400);
    } else {
      chat.handleStreamEvent({ type: "done", sessionId: chat.sessionId, reason: "cancelled" });
      await chat.insertQueued(queued.id);
    }

    expect(trimMessages).not.toHaveBeenCalled();
    expect(chat.messages.slice(0, history.length).map((message) => message.id)).toEqual(history);
    expect(agentRun).toHaveBeenLastCalledWith(expect.objectContaining({
      userMessage: "排队的跟进",
      attachments: [{ name: "队列.png", path: "/tmp/queued.png" }],
      display: expect.objectContaining({ content: "排队的跟进" }),
    }));
    expect(chat.queuedMessages).toHaveLength(0);
    expect(chat.editAnchorId).toBe(original.id);
    expect(chat.input).toBe("还没提交的改动");
    expect(chat.attachments.map((item) => item.name)).toEqual(["草稿.png"]);

    // 只有用户提交编辑时，才从原锚点分叉。
    chat.handleStreamEvent({ type: "done", sessionId: chat.sessionId, reason: "stop" });
    await chat.send();
    expect(trimMessages).toHaveBeenCalledExactlyOnceWith(chat.sessionId, original.createdAt);
    expect(agentRun).toHaveBeenLastCalledWith(expect.objectContaining({
      userMessage: "还没提交的改动",
      attachments: [{ name: "草稿.png", path: "/tmp/draft.png" }],
    }));
  });

  it("运行中提交历史编辑不会变成普通队列消息；编辑队列条目不会沿用历史锚点", async () => {
    const chat = useChatStore();
    agentRun.mockResolvedValue({ ok: true });

    chat.input = "原消息";
    await chat.send();
    const original = chat.messages[0]!;

    chat.input = "排队的跟进";
    await chat.send();
    const queued = chat.queuedMessages[0]!;

    chat.startEditFrom(original);
    chat.input = "改过的历史";
    await chat.send();
    expect(chat.input).toBe("改过的历史");
    expect(chat.editAnchorId).toBe(original.id);
    expect(chat.queuedMessages.map((item) => item.id)).toEqual([queued.id]);

    chat.editQueued(queued.id);
    expect(chat.editAnchorId).toBe("");
    expect(chat.input).toBe("排队的跟进");

    chat.handleStreamEvent({ type: "done", sessionId: chat.sessionId, reason: "cancelled" });
    await chat.send();
    expect(window.vela?.session.trimMessages).not.toHaveBeenCalled();
    expect(chat.messages[0]?.id).toBe(original.id);
    expect(agentRun).toHaveBeenLastCalledWith(expect.objectContaining({ userMessage: "排队的跟进" }));
  });

  it("续发使用队列保存的元素标注，不读取同名的草稿标注", async () => {
    vi.useFakeTimers();
    const chat = useChatStore();
    agentRun.mockResolvedValue({ ok: true });

    chat.input = "长任务";
    await chat.send();
    const mark = {
      id: "queued",
      label: "按钮",
      token: "$el:按钮",
      ref: {
        selector: "#queued",
        selectorCandidates: [],
        tag: "button",
        id: "queued",
        className: "",
        text: "",
        name: "",
        type: "",
        placeholder: "",
        ariaLabel: "",
        role: "",
        href: "",
        pageUrl: "https://example.com/",
        pageTitle: "",
        rect: { x: 0, y: 0, width: 8, height: 8 },
      },
    };
    chat.elementMarks = [mark];
    chat.input = "点击 $el:按钮";
    await chat.send();
    const draftMark = { ...mark, id: "draft", ref: { ...mark.ref, selector: "#draft" } };
    chat.elementMarks = [draftMark];
    chat.input = "另一个 $el:按钮";

    chat.handleStreamEvent({ type: "done", sessionId: chat.sessionId, reason: "stop" });
    await vi.advanceTimersByTimeAsync(400);
    const userMessage = agentRun.mock.calls.at(-1)?.[0].userMessage;
    expect(userMessage).toContain("#queued");
    expect(userMessage).not.toContain("#draft");
    expect(chat.input).toBe("另一个 $el:按钮");
    expect(chat.elementMarks).toEqual([draftMark]);
  });

  it("「立即插入」仍走 agent.insert：打断当前任务，先跑这条", async () => {
    const chat = useChatStore();

    agentRun.mockResolvedValueOnce({ ok: true });
    chat.input = "长任务";
    await chat.send();

    chat.input = "插队的消息";
    await chat.send();
    const queued = chat.queuedMessages[0];
    if (!queued) {
      throw new Error("队列应有一条插入消息");
    }

    agentInsert.mockResolvedValueOnce({ ok: true });
    await chat.insertQueued(queued.id);

    expect(agentInsert).toHaveBeenCalledWith(chat.sessionId, "插队的消息");
    expect(chat.insertActive).toBe(true);
    expect(chat.queuedMessages).toHaveLength(0);
  });

  it("后台正常结束的会话切回后：暂存的队列消息补续发", async () => {
    vi.useFakeTimers();
    const chat = useChatStore();
    const firstId = chat.sessionId;

    agentRun.mockResolvedValue({ ok: true });
    chat.input = "长任务";
    await chat.send();

    chat.input = "补充指示";
    await chat.send();
    expect(chat.queuedMessages).toHaveLength(1);

    // 切到新会话：原 run 后台继续跑，队列随会话暂存
    await chat.newTask();
    expect(chat.sessionId).not.toBe(firstId);
    expect(chat.queuedMessages).toHaveLength(0);

    // 原会话在后台正常结束：done 走后台分支（非当前会话）
    chat.handleStreamEvent({ type: "done", sessionId: firstId, reason: "stop" });

    // 切回原会话：队列从暂存恢复，会话已不在运行
    const zen = window.vela;
    (zen?.session.open as ReturnType<typeof vi.fn>).mockResolvedValue({
      session: { id: firstId, title: "T", workspaceId: null, draft: "", mode: "interactive" },
      messages: [],
    });
    await chat.loadSession({
      id: firstId,
      title: "T",
      workspaceId: null,
      draft: "",
      pinned: false,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    });
    expect(chat.queuedMessages.map((item) => item.text)).toEqual(["补充指示"]);
    expect(chat.isRunning).toBe(false);

    // 切回后应补一次队列续发：恢复的消息自动发出，不用再手动发送/插入
    await vi.advanceTimersByTimeAsync(400);
    const request = agentRun.mock.calls.at(-1)?.[0] as {
      sessionId?: string;
      userMessage?: string;
    };
    expect(request?.sessionId).toBe(firstId);
    expect(request?.userMessage).toBe("补充指示");
    expect(chat.queuedMessages).toHaveLength(0);
  });

  it("带附件的排队消息不支持「立即插入」：不打断，等队列轮到自动发送", async () => {
    const chat = useChatStore();

    agentRun.mockResolvedValueOnce({ ok: true });
    chat.input = "长任务";
    await chat.send();

    chat.addAttachment(
      { name: "截图.png", type: "image/png", size: 10 } as unknown as File,
      "/tmp/截图.png",
    );
    chat.input = "看这张图";
    await chat.send();
    const queued = chat.queuedMessages[0];
    if (!queued) {
      throw new Error("队列应有一条插入消息");
    }

    await chat.insertQueued(queued.id);

    expect(agentInsert).not.toHaveBeenCalled();
    expect(chat.queuedMessages).toHaveLength(1);
    expect(chat.isRunning).toBe(true);
  });

  it("已有插入在执行时，第二条插入留在队列、不再进入主进程", async () => {
    const chat = useChatStore();
    agentRun.mockResolvedValueOnce({ ok: true });
    chat.input = "长任务";
    await chat.send();

    // 第一条插入：主进程接受，insertActive 置位（插入 run 还在跑）
    agentInsert.mockResolvedValueOnce({ ok: true });
    chat.input = "第一条插队";
    await chat.send();
    const first = chat.queuedMessages[0]!;
    await chat.insertQueued(first.id);
    expect(chat.insertActive).toBe(true);
    agentInsert.mockClear();

    // 第二条插入：必须被拦在 UI 层，不打断正在执行的插入与原任务
    chat.input = "第二条插队";
    await chat.send();
    const second = chat.queuedMessages[0]!;
    await chat.insertQueued(second.id);

    expect(agentInsert).not.toHaveBeenCalled();
    expect(chat.queuedMessages).toHaveLength(1);
    expect(chat.isRunning).toBe(true);
  });

  it("主进程回报「已有插入任务」时，不清 insertActive、消息退回队列", async () => {
    const chat = useChatStore();
    agentRun.mockResolvedValueOnce({ ok: true });
    chat.input = "长任务";
    await chat.send();

    chat.input = "竞争插入";
    await chat.send();
    const queued = chat.queuedMessages[0]!;
    agentInsert.mockResolvedValueOnce({ ok: false, error: "已有插入任务在执行，请等它完成后再插入" });
    await chat.insertQueued(queued.id);

    // 关键：运行态没被清掉，否则队列会立刻续发新 run，把正在跑的插入和原任务一起打断
    expect(chat.insertActive).toBe(true);
    expect(chat.isRunning).toBe(true);
    expect(chat.queuedMessages).toHaveLength(1);
  });
});

describe("空闲时队列主按钮 = 立即发送", () => {
  it("空闲（任务已在 cancelled 终态）点主按钮：走 agent.run 发出该条、清空队列，不调 agent.insert", async () => {
    const chat = useChatStore();

    agentRun.mockResolvedValue({ ok: true });
    chat.input = "长任务";
    await chat.send();

    chat.input = "排队消息";
    await chat.send();
    expect(chat.queuedMessages).toHaveLength(1);
    expect(chat.isRunning).toBe(true);

    // 任务被取消：会话落 idle，队列按现状保留（这条路径没有续发调度）
    chat.handleStreamEvent({ type: "done", sessionId: chat.sessionId, reason: "cancelled" });
    expect(chat.isRunning).toBe(false);
    expect(chat.queuedMessages).toHaveLength(1);

    const queued = chat.queuedMessages[0]!;
    await chat.insertQueued(queued.id);

    expect(agentInsert).not.toHaveBeenCalled();
    const request = agentRun.mock.calls.at(-1)?.[0] as { userMessage: string };
    expect(request.userMessage).toBe("排队消息");
    expect(chat.queuedMessages).toHaveLength(0);
    // 走正常发送通道：本地落下用户气泡
    expect(chat.messages.some((message) => message.content === "排队消息")).toBe(true);
  });

  it("空闲 + 带附件：点主按钮允许发送（agentRun 带附件），不被静默丢弃", async () => {
    const chat = useChatStore();

    agentRun.mockResolvedValue({ ok: true });
    chat.input = "长任务";
    await chat.send();

    chat.addAttachment(
      { name: "截图.png", type: "image/png", size: 10 } as unknown as File,
      "/tmp/截图.png",
    );
    chat.input = "看这张图";
    await chat.send();
    expect(chat.queuedMessages[0]?.attachments?.map((item) => item.name)).toEqual(["截图.png"]);

    chat.handleStreamEvent({ type: "done", sessionId: chat.sessionId, reason: "cancelled" });
    const queued = chat.queuedMessages[0]!;
    await chat.insertQueued(queued.id);

    expect(agentInsert).not.toHaveBeenCalled();
    const request = agentRun.mock.calls.at(-1)?.[0] as {
      userMessage: string;
      attachments?: Array<{ name: string }>;
    };
    expect(request.userMessage).toBe("看这张图");
    expect(request.attachments?.map((item) => item.name)).toEqual(["截图.png"]);
    expect(chat.queuedMessages).toHaveLength(0);
    // 附件随消息发出，composer 不残留
    expect(chat.attachments).toEqual([]);
  });
});

describe("计划模式批准编排", () => {
  it("approvePlan 以「批准执行」消息 + approvePlan 标记发起 run", async () => {
    const chat = useChatStore();
    await chat.setSessionMode("plan");
    expect(chat.sessionMode).toBe("plan");

    agentRun.mockResolvedValueOnce({ ok: true });
    await chat.approvePlan();

    expect(agentRun).toHaveBeenCalledTimes(1);
    const request = agentRun.mock.calls[0]?.[0] as { userMessage: string; approvePlan?: boolean };
    expect(request.userMessage).toBe("批准执行");
    expect(request.approvePlan).toBe(true);
    // 本地落一条普通用户消息
    const approval = chat.messages.find((message) => message.content === "批准执行");
    expect(approval?.role).toBe("user");
  });

  it("批准执行后切回 interactive：请求与上下文窗口按 Act 阶段模型计算", async () => {
    const chat = useChatStore();
    const models = useModelsStore();
    models.providers = [
      {
        id: "p1",
        name: "Test",
        protocol: "openai-chat",
        baseUrl: "",
        enabled: true,
        hasApiKey: false,
        apiKeyMask: "",
        createdAt: 1,
        updatedAt: 1,
        models: [
          { id: "m1", name: "Act", enabled: true, capabilities: { contextWindow: 1_000_000 } },
          { id: "m-plan", name: "Plan", enabled: true, capabilities: { contextWindow: 128_000 } },
        ],
      },
    ];
    // 阶段模型只在 P/A 双模型开启时参与选模
    await chat.setPairMode(true);
    await chat.setPhaseModel("plan", "p1", "m-plan");
    await chat.setPhaseModel("act", "p1", "m1");
    await chat.setSessionMode("plan");
    // Plan 模式：上下文额度按 Plan 模型窗口
    expect(chat.contextWindowTokens).toBe(128_000);

    agentRun.mockResolvedValueOnce({ ok: true });
    await chat.approvePlan();

    // 批准即切回交互模式：请求与窗口都改用 Act 阶段模型
    expect(chat.sessionMode).toBe("interactive");
    expect(chat.contextWindowTokens).toBe(1_000_000);
    const request = agentRun.mock.calls[0]?.[0] as { model?: string };
    expect(request.model).toBe("m1");
  });

  it("非 plan 模式下 approvePlan 不发送", async () => {
    const chat = useChatStore();

    await chat.approvePlan();
    expect(agentRun).not.toHaveBeenCalled();
  });

  it("setSessionMode 持久化到 session.setMode", async () => {
    const chat = useChatStore();
    // 先落库（ensurePersistedSession 已在 send 时补建过；这里直接补一次 create）
    await chat.newTask();

    await chat.setSessionMode("autopilot");
    expect(chat.sessionMode).toBe("autopilot");

    const zen = window.vela;
    expect(zen?.session.setMode).toHaveBeenCalledWith(chat.sessionId, "autopilot");
  });
});

// 回归：发送前置有多次 await（补建会话/刷新模型/分叉截断），这段窗口里运行态还是 idle，
// 双击发送按钮或 Enter 连按会让两次调用都通过校验，各追加一条相同用户气泡 + 各起一次 run。
describe("重复触发发送不重入", () => {
  it("连点两次发送：只落一条用户气泡、只起一次 run", async () => {
    const chat = useChatStore();
    agentRun.mockResolvedValue({ ok: true });
    chat.input = "server 端代码改动到哪里了？";

    // 不 await 第一次：模拟第二次点击落在第一次的 await 窗口内
    const first = chat.send();
    const second = chat.send();
    await Promise.all([first, second]);

    expect(agentRun).toHaveBeenCalledTimes(1);
    expect(
      chat.messages.filter((message) => message.content === "server 端代码改动到哪里了？"),
    ).toHaveLength(1);
    expect(chat.input).toBe("");
  });

  it("本轮结束后重入保护复位，下一轮照常发送", async () => {
    const chat = useChatStore();
    agentRun.mockResolvedValue({ ok: true });

    chat.input = "第一条";
    await chat.send();
    // run 正常结束：运行态回 idle
    chat.handleStreamEvent({ type: "done", sessionId: chat.sessionId, reason: "stop" });

    chat.input = "第二条";
    await chat.send();

    expect(agentRun).toHaveBeenCalledTimes(2);
    expect(
      chat.messages.filter((message) => message.role === "user").map((message) => message.content),
    ).toEqual(["第一条", "第二条"]);
  });
});

// 回归：agent:run 的 IPC 要到整个 run 结束才 resolve，重入守卫不能跟着它一直持有，
// 否则「运行中发送入队」与「其它会话并行发送」都会被静默拦掉。
describe("run 进行中不影响后续发送", () => {
  it("同会话再发进队列，其它会话照常起新 run", async () => {
    const chat = useChatStore();
    let finishRun: (value: { ok: boolean }) => void = () => undefined;
    agentRun.mockImplementationOnce(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          finishRun = resolve;
        }),
    );

    chat.input = "长任务";
    const running = chat.send(); // 故意不 await：模拟 run 仍在跑
    await vi.waitFor(() => expect(chat.isRunning).toBe(true));

    // 同会话：进队列，不被重入守卫吞掉
    chat.input = "补充一条指示";
    await chat.send();
    expect(chat.queuedMessages.map((item) => item.text)).toEqual(["补充一条指示"]);
    expect(chat.input).toBe("");

    // 其它会话：切过去后照常起 run（与上一个会话并行）
    const firstSessionId = chat.sessionId;
    await chat.newTask();
    agentRun.mockResolvedValueOnce({ ok: true });
    chat.input = "另一个会话的任务";
    await chat.send();

    expect(agentRun).toHaveBeenCalledTimes(2);
    const second = agentRun.mock.calls[1]?.[0] as { sessionId?: string; userMessage?: string };
    expect(second.sessionId).not.toBe(firstSessionId);
    expect(second.userMessage).toBe("另一个会话的任务");
    expect(
      chat.messages.some((message) => message.content === "另一个会话的任务"),
    ).toBe(true);

    finishRun({ ok: true });
    await running;
  });
});
