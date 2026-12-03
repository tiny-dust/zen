import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed, ref } from "vue";

import type {
  AgentRunStatus,
  AskUserQuestionEvent,
  ChatMessage,
  ChatRunSummary,
} from "@zen/shared";

import { BackgroundTranscripts } from "@/stores/chat-background";
import { createChatEventGateway } from "@/stores/chat-events";
import type { ChatEventContext } from "@/stores/chat-events";
import type { PendingApproval, QueuedMessage, RunPhase } from "@/stores/chat-types";
import { useAgentProcessesStore } from "@/stores/agent-processes";
import { useAgentsStore } from "@/stores/agents";
import { useSessionInfoStore } from "@/stores/session-info";
import { useSessionStatusStore } from "@/stores/session-status";

function contextOf(): ChatEventContext {
  return {
    sessionId: ref("s1"),
    messages: ref<ChatMessage[]>([]),
    status: ref<AgentRunStatus>("idle"),
    phase: ref<RunPhase>("answering"),
    statusText: ref(""),
    lastError: ref(""),
    isRunning: computed(() => false),
    isPaused: ref(false),
    insertActive: ref(false),
    runSummary: ref<ChatRunSummary | null>(null),
    lastDoneReason: ref(null),
    currentStep: ref<number | null>(null),
    lastInputTokens: ref<number | null>(null),
    lastOutputTokens: ref<number | null>(null),
    lastCachedInputTokens: ref<number | null>(null),
    sessionTotalTokens: ref(0),
    pendingApproval: ref<PendingApproval | null>(null),
    pendingAsks: ref<AskUserQuestionEvent[]>([]),
    askAnswers: ref<Record<string, string>>({}),
    stashedAsks: new Map<string, AskUserQuestionEvent[]>(),
    stashedApprovals: new Map(),
    pendingToolArgs: new Map<string, { toolName: string; args: unknown }>(),
    filesRevision: ref(0),
    usedUpdateTasks: ref(false),
    replySuggestion: () => {},
    queuedMessages: ref<QueuedMessage[]>([]),
    backgroundTranscripts: new BackgroundTranscripts(),
    scheduleQueuedDispatch: () => {},
    refreshGit: () => {},
    onRunFinished: () => {},
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
});

describe("createChatEventGateway usage", () => {
  it("辅助请求的用量只进会话累计，不覆盖上次请求的上下文占用与气泡用量", () => {
    const ctx = contextOf();
    const gateway = createChatEventGateway(ctx);
    gateway.handleStreamEvent({
      type: "usage",
      sessionId: "s1",
      inputTokens: 300,
      outputTokens: 20,
      cachedInputTokens: 100,
    });
    gateway.handleStreamEvent({
      type: "usage",
      sessionId: "s1",
      source: "summary",
      inputTokens: 9000,
      outputTokens: 500,
    });

    expect(ctx.lastInputTokens.value).toBe(300);
    expect(ctx.lastOutputTokens.value).toBe(20);
    expect(ctx.lastCachedInputTokens.value).toBe(100);
    expect(ctx.sessionTotalTokens.value).toBe(9820);
    expect(ctx.messages.value.at(-1)?.meta).toMatchObject({
      run: { usage: { inputTokens: 300, outputTokens: 20 } },
    });
  });
});

describe("createChatEventGateway plan_draft", () => {
  it("预生成计划独立成气泡，同 id 不重复插入", () => {
    const ctx = contextOf();
    const gateway = createChatEventGateway(ctx);
    const event = {
      type: "plan_draft" as const,
      sessionId: "s1",
      messageId: "plan-1",
      text: "1. 读组件\n2. 改样式",
      modelId: "m-plan",
    };

    gateway.handleStreamEvent(event);
    gateway.handleStreamEvent(event);

    expect(ctx.messages.value).toHaveLength(1);
    expect(ctx.messages.value[0].content).toContain("1. 读组件");
    expect(ctx.messages.value[0].meta).toMatchObject({ planDraft: true, model: "m-plan" });
  });

  it("执行段工具事件另起气泡，不并进计划消息", () => {
    const ctx = contextOf();
    const gateway = createChatEventGateway(ctx);
    gateway.handleStreamEvent({
      type: "plan_draft",
      sessionId: "s1",
      messageId: "plan-1",
      text: "计划正文",
      modelId: "m-plan",
    });
    gateway.handleStreamEvent({
      type: "tool_start",
      sessionId: "s1",
      toolCallId: "t1",
      toolName: "readFile",
      args: { path: "a.vue" },
    });

    expect(ctx.messages.value).toHaveLength(2);
    expect(ctx.messages.value[1].parts?.[0]).toMatchObject({ type: "tool", toolName: "readFile" });
  });
});

describe("createChatEventGateway phase_start", () => {
  it("进入执行段时断开气泡，工具事件另起消息", () => {
    const ctx = contextOf();
    const gateway = createChatEventGateway(ctx);
    gateway.handleStreamEvent({
      type: "tool_start",
      sessionId: "s1",
      toolCallId: "t1",
      toolName: "readFile",
      args: { path: "a.vue" },
    });
    gateway.handleStreamEvent({ type: "phase_start", sessionId: "s1", phase: "act" });
    gateway.handleStreamEvent({
      type: "tool_start",
      sessionId: "s1",
      toolCallId: "t2",
      toolName: "editFile",
      args: { path: "a.vue" },
    });

    expect(ctx.messages.value).toHaveLength(2);
    expect(ctx.messages.value[0].parts?.[0]).toMatchObject({ toolName: "readFile" });
    expect(ctx.messages.value[1].parts?.[0]).toMatchObject({ toolName: "editFile" });
  });

  it("把该段实际模型写进新气泡 meta（旧事件没带模型时不标）", () => {
    const ctx = contextOf();
    const gateway = createChatEventGateway(ctx);
    gateway.handleStreamEvent({
      type: "phase_start",
      sessionId: "s1",
      phase: "plan",
      model: { providerId: "p-plan", modelId: "m-plan", label: "Planner", source: "override" },
    });
    gateway.handleStreamEvent({
      type: "tool_start",
      sessionId: "s1",
      toolCallId: "t1",
      toolName: "readFile",
      args: { path: "a.vue" },
    });
    gateway.handleStreamEvent({ type: "phase_start", sessionId: "s1", phase: "act" });
    gateway.handleStreamEvent({
      type: "tool_start",
      sessionId: "s1",
      toolCallId: "t2",
      toolName: "editFile",
      args: { path: "a.vue" },
    });

    expect(ctx.messages.value[0].meta).toMatchObject({ phase: "plan", model: "Planner" });
    // 旧事件（或没有模型信息）只标阶段，不臆测模型名
    expect(ctx.messages.value[1].meta).toMatchObject({ phase: "act" });
    expect((ctx.messages.value[1].meta as { model?: string }).model).toBeUndefined();
  });
});

describe("createChatEventGateway context_overflow", () => {
  it("phase=retrying 只更新 statusText，不置 lastError、不改运行态", () => {
    const ctx = contextOf();
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({
      type: "context_overflow",
      sessionId: "s1",
      phase: "retrying",
      droppedMessages: 4,
      detail: "trimmed 4 messages",
    });
    expect(ctx.statusText.value).toBe("上下文超出模型窗口，已自动裁剪早期对话并重试");
    expect(ctx.lastError.value).toBe("");
    expect(ctx.status.value).toBe("idle");
    expect(ctx.isPaused.value).toBe(false);
  });

  it("phase=failed 提示恢复失败，lastError 留给紧随的 error 事件", () => {
    const ctx = contextOf();
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({
      type: "context_overflow",
      sessionId: "s1",
      phase: "failed",
      droppedMessages: 0,
      detail: "single oversized prompt",
    });
    expect(ctx.statusText.value).toBe("上下文超限自动恢复失败，请缩短会话或新建会话后重试");
    expect(ctx.lastError.value).toBe("");
  });
});

describe("createChatEventGateway context_compacted", () => {
  it("statusText 提示折叠条数，不置 lastError、不改运行态", () => {
    const ctx = contextOf();
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({
      type: "context_compacted",
      sessionId: "s1",
      mode: "llm",
      droppedMessages: 6,
      summaryChars: 1200,
    });
    expect(ctx.statusText.value).toBe("上下文已自动压缩：6 条早期消息已折叠为结构化摘要");
    expect(ctx.lastError.value).toBe("");
    expect(ctx.status.value).toBe("idle");
    expect(ctx.isPaused.value).toBe(false);
  });

  it("tool-results 模式提示清理的工具输出条数，而不是「折叠为摘要」", () => {
    const ctx = contextOf();
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({
      type: "context_compacted",
      sessionId: "s1",
      mode: "tool-results",
      droppedMessages: 3,
      summaryChars: 0,
    });
    expect(ctx.statusText.value).toBe("上下文已瘦身：3 条较早的工具输出已清理，需要时会重新获取");
    expect(ctx.lastError.value).toBe("");
  });
});

describe("createChatEventGateway reply_suggestion", () => {
  it("把建议交给 store 按会话保存：不改消息、不改运行态、不写 statusText", () => {
    const ctx = contextOf();
    const apply = vi.fn();
    ctx.replySuggestion = apply;
    const { handleStreamEvent } = createChatEventGateway(ctx);

    handleStreamEvent({
      type: "reply_suggestion",
      sessionId: "s1",
      roundId: "r1",
      text: "先补一个回归测试",
    });

    expect(apply).toHaveBeenCalledWith("s1", "r1", "先补一个回归测试");
    expect(ctx.messages.value).toHaveLength(0);
    expect(ctx.status.value).toBe("idle");
    expect(ctx.statusText.value).toBe("");
  });

  it("后台会话的建议事件不回调（不落到当前会话）", () => {
    const ctx = contextOf();
    const apply = vi.fn();
    ctx.replySuggestion = apply;
    const { handleStreamEvent } = createChatEventGateway(ctx);

    handleStreamEvent({
      type: "reply_suggestion",
      sessionId: "s2",
      roundId: "r1",
      text: "不该出现",
    });

    expect(apply).not.toHaveBeenCalled();
  });
});

describe("createChatEventGateway 后台会话面板事件落桶", () => {
  function nodeOf(id: string) {
    return {
      id,
      sessionId: "s2",
      parentId: null,
      name: id,
      task: "任务",
      status: "running" as const,
      dependsOn: [],
      attempts: 1,
      maxAttempts: 1,
      log: [],
    };
  }

  it("后台会话的 agent_tree 落桶，不劫持当前视图；切回恢复", () => {
    const ctx = contextOf();
    const agents = useAgentsStore();
    agents.ensureSession("s1");
    const { handleStreamEvent } = createChatEventGateway(ctx);

    handleStreamEvent({
      type: "agent_tree",
      sessionId: "s2",
      agents: [nodeOf("a1")],
      concurrency: { limit: 2, running: 1 },
    });
    // 当前会话 s1 的 Agent 面板仍为空
    expect(agents.nodes).toHaveLength(0);
    // 切到 s2：后台落桶的树恢复
    agents.ensureSession("s2");
    expect(agents.nodes.map((item) => item.id)).toEqual(["a1"]);
  });

  it("后台会话的 runTerminal 进程事件落桶", () => {
    const ctx = contextOf();
    const processes = useAgentProcessesStore();
    processes.ensureSession("s1");
    const { handleStreamEvent } = createChatEventGateway(ctx);

    handleStreamEvent({
      type: "tool_start",
      sessionId: "s2",
      toolCallId: "tc1",
      toolName: "runTerminal",
      args: { command: "npm run dev" },
    });
    expect(processes.items).toHaveLength(0);
    processes.ensureSession("s2");
    expect(processes.items.map((item) => item.command)).toEqual(["npm run dev"]);
  });

  it("其它后台会话的子 Agent runTerminal 事件改挂到其父会话桶", () => {
    const ctx = contextOf();
    const processes = useAgentProcessesStore();
    processes.ensureSession("s1");
    const { handleStreamEvent } = createChatEventGateway(ctx);

    handleStreamEvent({
      type: "tool_start",
      sessionId: "s2::agent-1",
      toolCallId: "tc2",
      toolName: "runTerminal",
      args: { command: "vite" },
    });
    expect(processes.items).toHaveLength(0);
    processes.ensureSession("s2");
    expect(processes.items.map((item) => item.command)).toEqual(["vite"]);
  });

  it("后台会话的 tasks_updated / reference_found 落桶", () => {
    const ctx = contextOf();
    const info = useSessionInfoStore();
    info.ensureSession("s1");
    const { handleStreamEvent } = createChatEventGateway(ctx);

    handleStreamEvent({
      type: "tasks_updated",
      sessionId: "s2",
      version: 1,
      items: [{ id: "t1", label: "后台任务", done: false }],
    });
    handleStreamEvent({
      type: "reference_found",
      sessionId: "s2",
      reference: { id: "", title: "文档", url: "https://doc", source: "web" },
    });
    expect(info.versions).toHaveLength(0);
    expect(info.references).toHaveLength(0);
    info.ensureSession("s2");
    expect(info.activeTasks.map((item) => item.label)).toEqual(["后台任务"]);
    expect(info.references.map((item) => item.url)).toEqual(["https://doc"]);
  });
});

describe("createChatEventGateway delta 合批", () => {
  it("相邻同类 delta 合并为一次应用，phase 即时更新", async () => {
    vi.useFakeTimers();
    const ctx = contextOf();
    ctx.isRunning = computed(() => true);
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "Hel" });
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "lo " });
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "world" });
    // phase 不等冲刷即时反映
    expect(ctx.phase.value).toBe("answering");
    // 尚未冲刷：消息还没建
    expect(ctx.messages.value.length).toBe(0);
    await vi.advanceTimersByTimeAsync(130);
    // 一次冲刷、一条助手消息、三段文本合并成同一 part 的完整内容
    const last = ctx.messages.value.at(-1);
    expect(last?.role).toBe("assistant");
    expect(last?.content).toBe("Hello world");
    expect(last?.parts?.filter((p) => p.type === "text")).toHaveLength(1);
    vi.useRealTimers();
  });

  it("非 delta 事件先冲刷挂起内容，保持时间线顺序", async () => {
    vi.useFakeTimers();
    const ctx = contextOf();
    ctx.isRunning = computed(() => true);
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "part1 " });
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "part2" });
    // 工具事件到达：先冲刷 delta 再应用工具
    handleStreamEvent({
      type: "tool_start",
      sessionId: "s1",
      toolCallId: "t1",
      toolName: "readFile",
      args: {},
    });
    const last = ctx.messages.value.at(-1);
    expect(last?.content).toBe("part1 part2");
    const toolPart = last?.parts?.find((p) => p.type === "tool");
    expect(toolPart?.type === "tool" && toolPart.toolCallId).toBe("t1");
    // 文本 part 在工具 part 之前（顺序保持）
    const types = last?.parts?.map((p) => p.type);
    expect(types?.indexOf("text")).toBeLessThan(types?.indexOf("tool") ?? Infinity);
    vi.useRealTimers();
  });

  it("reasoning 与 text 交错时不跨类型合并", async () => {
    vi.useFakeTimers();
    const ctx = contextOf();
    ctx.isRunning = computed(() => true);
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "reasoning_delta", sessionId: "s1", text: "think " });
    handleStreamEvent({ type: "reasoning_delta", sessionId: "s1", text: "hard" });
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "answer" });
    await vi.advanceTimersByTimeAsync(130);
    const last = ctx.messages.value.at(-1);
    expect(last?.reasoning).toBe("think hard");
    expect(last?.content).toBe("answer");
    const types = last?.parts?.map((p) => p.type);
    expect(types).toEqual(["reasoning", "text"]);
    vi.useRealTimers();
  });

  it("切换会话后旧会话挂起的 delta 被丢弃，不写入新会话", async () => {
    vi.useFakeTimers();
    const ctx = contextOf();
    ctx.isRunning = computed(() => true);
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "old " });
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "session" });
    // 用户切到 s2
    ctx.sessionId.value = "s2";
    await vi.advanceTimersByTimeAsync(130);
    expect(ctx.messages.value.length).toBe(0);
    // s2 的 delta 正常工作
    handleStreamEvent({ type: "delta", sessionId: "s2", text: "new" });
    await vi.advanceTimersByTimeAsync(130);
    expect(ctx.messages.value.at(-1)?.content).toBe("new");
    vi.useRealTimers();
  });

  it("done 前冲刷全部挂起 delta，终态内容完整", async () => {
    vi.useFakeTimers();
    const ctx = contextOf();
    ctx.isRunning = computed(() => true);
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "final " });
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "words" });
    handleStreamEvent({ type: "done", sessionId: "s1", reason: "stop" });
    const last = ctx.messages.value.at(-1);
    expect(last?.content).toBe("final words");
    vi.useRealTimers();
  });
});

describe("createChatEventGateway 后台运行态与缓冲生命周期", () => {
  it("从未打开过的后台会话收到运行证据即置 running（计划任务侧栏可见）", () => {
    const ctx = contextOf();
    const status = useSessionStatusStore();
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "delta", sessionId: "s2", text: "后台输出" });
    expect(status.get("s2")).toBe("running");
  });

  it("后台消息级事件懒建缓冲，done 终态丢弃（内容已落库）", () => {
    const ctx = contextOf();
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "delta", sessionId: "s2", text: "部分输出" });
    // 从未打开过的后台会话也有缓冲：中途打开可补看已流出的内容
    expect(ctx.backgroundTranscripts.has("s2")).toBe(true);
    handleStreamEvent({ type: "done", sessionId: "s2", reason: "stop" });
    // run 结束内容已落库：缓冲丢弃防泄漏，之后再打开走数据库恢复
    expect(ctx.backgroundTranscripts.has("s2")).toBe(false);
    const status = useSessionStatusStore();
    expect(status.get("s2")).toBe("done");
  });

  it("本 UI 未发起的运行：当前会话首个运行证据恢复运行态（渲染层重载/后台启动后立即打开）", () => {
    const ctx = contextOf();
    const { handleStreamEvent } = createChatEventGateway(ctx);
    // send() 未执行过（status=idle），事件直接流入：说明 run 来自外部
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "外部运行的输出" });
    expect(ctx.status.value).toBe("thinking");
    expect(ctx.isPaused.value).toBe(false);
    const status = useSessionStatusStore();
    expect(status.get("s1")).toBe("running");
  });

  it("已有运行态时事件不改状态（本 UI 自己发起的 run 不走恢复分支）", () => {
    const ctx = contextOf();
    ctx.status.value = "answering";
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "正常流式" });
    expect(ctx.status.value).toBe("answering");
  });
});

describe("createChatEventGateway askUser 暂存回答与统一提交", () => {
  function askOf(askId: string): AskUserQuestionEvent {
    return {
      askId,
      toolCallId: `tc-${askId}`,
      question: `问题 ${askId}`,
      options: [
        { label: "A", priority: "strong" },
        { label: "B", priority: "avoid" },
      ],
      allowFreeText: true,
    };
  }

  function setup() {
    const ctx = contextOf();
    const resolveAsk = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("zen", { agent: { resolveAsk } });
    const gateway = createChatEventGateway(ctx);
    return { ctx, resolveAsk, ...gateway };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("单问询：answerAsk 立即提交，不进暂存表", async () => {
    const { ctx, resolveAsk, answerAsk } = setup();
    ctx.pendingAsks.value = [askOf("a1")];
    await answerAsk("a1", "A");
    expect(resolveAsk).toHaveBeenCalledWith("s1", { askId: "a1", answer: "A" });
    expect(ctx.pendingAsks.value).toHaveLength(0);
    expect(ctx.askAnswers.value).toEqual({});
  });

  it("多问询：answerAsk 只暂存，等统一提交才写回", async () => {
    const { ctx, resolveAsk, answerAsk } = setup();
    ctx.pendingAsks.value = [askOf("a1"), askOf("a2")];
    await answerAsk("a1", "A");
    expect(resolveAsk).not.toHaveBeenCalled();
    expect(ctx.askAnswers.value).toEqual({ a1: "A" });
    expect(ctx.pendingAsks.value.map((item) => item.askId)).toEqual(["a1", "a2"]);
  });

  it("答错的题可覆盖暂存答案", async () => {
    const { ctx, resolveAsk, answerAsk } = setup();
    ctx.pendingAsks.value = [askOf("a1"), askOf("a2")];
    await answerAsk("a1", "A");
    await answerAsk("a1", "B");
    expect(ctx.askAnswers.value.a1).toBe("B");
    expect(resolveAsk).not.toHaveBeenCalled();
  });

  it("submitAskAnswers 逐题写回并清空队列与暂存", async () => {
    const { ctx, resolveAsk, answerAsk, submitAskAnswers } = setup();
    ctx.pendingAsks.value = [askOf("a1"), askOf("a2")];
    await answerAsk("a1", "A");
    await answerAsk("a2", "B");
    await submitAskAnswers();
    expect(resolveAsk).toHaveBeenCalledTimes(2);
    expect(resolveAsk).toHaveBeenNthCalledWith(1, "s1", { askId: "a1", answer: "A" });
    expect(resolveAsk).toHaveBeenNthCalledWith(2, "s1", { askId: "a2", answer: "B" });
    expect(ctx.pendingAsks.value).toHaveLength(0);
    expect(ctx.askAnswers.value).toEqual({});
  });

  it("ask_resolved 事件清理该题暂存（在 Zen 内或飞书已回答）", async () => {
    const { ctx, handleStreamEvent, answerAsk } = setup();
    ctx.pendingAsks.value = [askOf("a1"), askOf("a2")];
    await answerAsk("a1", "A");
    handleStreamEvent({
      type: "ask_resolved",
      sessionId: "s1",
      askId: "a1",
      toolCallId: "tc-a1",
      answer: "A",
    });
    expect(ctx.askAnswers.value).toEqual({});
    expect(ctx.pendingAsks.value.map((item) => item.askId)).toEqual(["a2"]);
  });
});
