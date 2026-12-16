import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed, ref } from "vue";

import type {
  AgentRunStatus,
  AskUserQuestionEvent,
  ChatMessage,
  ChatRunSummary,
} from "@vela/shared";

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
    runStartedAt: ref<number | null>(null),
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
    stashedAnswers: new Map(),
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

describe("createChatEventGateway 终态后的问询", () => {
  it("已取消的会话：迟到的 ask_user 不再弹出可交互问询卡", () => {
    const ctx = contextOf();
    const gateway = createChatEventGateway(ctx);
    gateway.handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" } as never);
    gateway.handleStreamEvent({
      type: "ask_user",
      sessionId: "s1",
      question: { askId: "a1", question: "怎么插入？", options: [] },
      runId: "run-1",
    } as never);
    expect(ctx.pendingAsks.value).toHaveLength(1);

    // 用户取消：整轮结束，问询一并作废
    gateway.handleStreamEvent({ type: "done", sessionId: "s1", reason: "cancelled", runId: "run-1" } as never);
    expect(ctx.pendingAsks.value).toHaveLength(0);

    // 迟到的同一轮问询：不能再把卡片补回来
    gateway.handleStreamEvent({
      type: "ask_user",
      sessionId: "s1",
      question: { askId: "a2", question: "还在吗？", options: [] },
      runId: "run-1",
    } as never);
    expect(ctx.pendingAsks.value).toHaveLength(0);
  });

  it("下一轮开始后问询恢复正常", () => {
    const ctx = contextOf();
    const gateway = createChatEventGateway(ctx);
    gateway.handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" } as never);
    gateway.handleStreamEvent({ type: "done", sessionId: "s1", reason: "stop", runId: "run-1" } as never);
    gateway.handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-2" } as never);
    gateway.handleStreamEvent({
      type: "ask_user",
      sessionId: "s1",
      question: { askId: "a3", question: "选哪个？", options: [] },
      runId: "run-2",
    } as never);
    expect(ctx.pendingAsks.value).toHaveLength(1);
  });
});

describe("createChatEventGateway run 归属", () => {
  it("上一轮迟到的输出不会追加到新问询的回复里", async () => {
    const ctx = contextOf();
    const gateway = createChatEventGateway(ctx);

    // 上一轮：用户问 + 助手在跑
    ctx.messages.value.push(
      { id: "u1", role: "user", content: "上一轮的问题", createdAt: 1 } as ChatMessage,
      { id: "a1", role: "assistant", content: "上一轮的回复", createdAt: 2 } as ChatMessage,
    );
    gateway.handleStreamEvent({ type: "done", sessionId: "s1", reason: "stop", runId: "run-old" } as never);

    // 新一轮：用户发新问询，新 run 先出第一段
    ctx.messages.value.push({ id: "u2", role: "user", content: "新问题", createdAt: 3 } as ChatMessage);
    gateway.handleStreamEvent({ type: "delta", sessionId: "s1", text: "新回答", runId: "run-new" } as never);

    // 旧 run 的迟到输出：必须被丢弃，不能变成新问询的回答
    gateway.handleStreamEvent({ type: "delta", sessionId: "s1", text: "旧回答", runId: "run-old" } as never);
    // delta 合批后由定时器冲刷
    await new Promise((resolve) => setTimeout(resolve, 200));

    const reply = ctx.messages.value.at(-1);
    expect(reply?.role).toBe("assistant");
    expect(reply?.content).toBe("新回答");
    expect(ctx.messages.value.some((item) => item.content.includes("旧回答"))).toBe(false);
  });

  it("新 run 声明后，旧 run 的输出先到也不会被收下", async () => {
    const ctx = contextOf();
    const gateway = createChatEventGateway(ctx);
    ctx.messages.value.push({ id: "u2", role: "user", content: "换图标改名", createdAt: 5 } as ChatMessage);

    // 新 run 先声明身份，旧 run 的残留输出随后到达
    gateway.handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-new" } as never);
    gateway.handleStreamEvent({ type: "delta", sessionId: "s1", text: "上一轮的计划正文", runId: "run-old" } as never);
    gateway.handleStreamEvent({ type: "done", sessionId: "s1", reason: "stop", runId: "run-old" } as never);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(ctx.messages.value.some((item) => item.content.includes("上一轮的计划正文"))).toBe(false);
    // 旧 run 的 done 也不能把运行态标成空闲
    expect(ctx.messages.value.filter((item) => item.role === "assistant")).toHaveLength(0);
  });

  it("18:31 场景：上一轮计划不会挂到带图的新问题下", async () => {
    const ctx = contextOf();
    const gateway = createChatEventGateway(ctx);
    // 上一轮：手机/浏览器计划的提问与回复
    ctx.messages.value.push(
      { id: "u-old", role: "user", content: "手机只读、浏览器空白怎么修", createdAt: 100 } as ChatMessage,
      { id: "a-old", role: "assistant", content: "这批优先修两处功能回归…", createdAt: 101 } as ChatMessage,
    );
    // 新一轮：带图换图标改名（附件随这条用户消息）
    ctx.messages.value.push({
      id: "u-new",
      role: "user",
      content: "apk 和本机软件 icon 换成这张图，并改成英文名",
      createdAt: 200,
      meta: { attachments: [{ name: "logo.png", path: "/tmp/logo.png" }] },
    } as ChatMessage);

    // 上一轮迟到的收尾 + 新一轮起跑
    gateway.handleStreamEvent({ type: "done", sessionId: "s1", reason: "stop", runId: "run-old" } as never);
    gateway.handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-new" } as never);
    gateway.handleStreamEvent({ type: "delta", sessionId: "s1", text: "上一轮计划迟到的一段", runId: "run-old" } as never);
    gateway.handleStreamEvent({ type: "delta", sessionId: "s1", text: "改名为 Vela 并替换图标", runId: "run-new" } as never);
    await new Promise((resolve) => setTimeout(resolve, 200));

    const index = (id: string) => ctx.messages.value.findIndex((item) => item.id === id);
    expect(index("u-new")).toBeGreaterThan(index("a-old"));
    const last = ctx.messages.value.at(-1);
    expect(last?.role).toBe("assistant");
    expect(last?.content).toContain("Vela");
    expect(last?.content).not.toContain("上一轮计划迟到");
    // 附件仍属于新一轮的用户消息，没有被旧内容顶走
    expect((ctx.messages.value[index("u-new")]?.meta as { attachments?: unknown[] })?.attachments).toHaveLength(1);
  });

  it("同一 run 内 P→A 切段的事件都保留", async () => {
    const ctx = contextOf();
    const gateway = createChatEventGateway(ctx);
    ctx.messages.value.push({ id: "u1", role: "user", content: "规划后执行", createdAt: 1 } as ChatMessage);
    gateway.handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" } as never);
    gateway.handleStreamEvent({ type: "delta", sessionId: "s1", text: "计划：", runId: "run-1" } as never);
    gateway.handleStreamEvent({ type: "phase_start", sessionId: "s1", phase: "act" } as never);
    gateway.handleStreamEvent({ type: "delta", sessionId: "s1", text: "执行：", runId: "run-1" } as never);
    await new Promise((resolve) => setTimeout(resolve, 200));

    const texts = ctx.messages.value.map((item) => item.content).join("|");
    expect(texts).toContain("计划：");
    expect(texts).toContain("执行：");
  });

  it("不带 runId 的事件（旧主进程）照常消费", async () => {
    const ctx = contextOf();
    const gateway = createChatEventGateway(ctx);
    ctx.messages.value.push({ id: "u1", role: "user", content: "问", createdAt: 1 } as ChatMessage);
    gateway.handleStreamEvent({ type: "delta", sessionId: "s1", text: "答" } as never);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ctx.messages.value.at(-1)?.content).toBe("答");
  });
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
  it("按阶段记录规划用时，不提前结束整轮或复用规划的开始时间", () => {
    const ctx = contextOf();
    ctx.onRunFinished = vi.fn();
    const gateway = createChatEventGateway(ctx);
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      gateway.handleStreamEvent({ type: "phase_start", sessionId: "s1", phase: "plan" });
      gateway.handleStreamEvent({ type: "step_start", sessionId: "s1", step: 1 });
      gateway.handleStreamEvent({ type: "delta", sessionId: "s1", text: "计划" });
      now.mockReturnValue(4000);
      gateway.handleStreamEvent({ type: "phase_start", sessionId: "s1", phase: "act" });
      now.mockReturnValue(4500);
      gateway.handleStreamEvent({ type: "step_start", sessionId: "s1", step: 1 });
      expect(ctx.messages.value[0]!.meta?.run).toMatchObject({ startedAt: 1000, endedAt: 4000, reason: "stop" });
      expect(ctx.messages.value[1]!.meta?.run).toMatchObject({ startedAt: 4500 });
      expect(ctx.messages.value[1]!.meta?.run).not.toHaveProperty("endedAt");
      expect(ctx.onRunFinished).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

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
    vi.stubGlobal("vela", { agent: { resolveAsk } });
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

  it("问询答完后运行仍在继续：侧栏从「待确认」回到「进行中」", () => {
    const { ctx, handleStreamEvent } = setup();
    const status = useSessionStatusStore();
    handleStreamEvent({ type: "ask_user", sessionId: "s1", question: askOf("a1") });
    expect(status.get("s1")).toBe("needs_action");

    // 答完这一刻运行态还没回到 running（暂停 / 状态事件晚到），旧逻辑会残留「待确认」
    handleStreamEvent({ type: "ask_resolved", sessionId: "s1", askId: "a1", toolCallId: "tc-a1", answer: "A" });
    expect(ctx.pendingAsks.value).toHaveLength(0);

    // run 继续产出 → 侧栏必须归位
    handleStreamEvent({ type: "status", sessionId: "s1", status: "thinking" });
    expect(status.get("s1")).toBe("running");
  });

  it("还有第二条问询没答：运行继续也保持「待确认」", () => {
    const { ctx, handleStreamEvent } = setup();
    const status = useSessionStatusStore();
    handleStreamEvent({ type: "ask_user", sessionId: "s1", question: askOf("a1") });
    handleStreamEvent({ type: "ask_user", sessionId: "s1", question: askOf("a2") });
    handleStreamEvent({ type: "ask_resolved", sessionId: "s1", askId: "a1", toolCallId: "tc-a1", answer: "A" });
    expect(ctx.pendingAsks.value.map((item) => item.askId)).toEqual(["a2"]);

    handleStreamEvent({ type: "status", sessionId: "s1", status: "thinking" });
    expect(status.get("s1")).toBe("needs_action");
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

  it("不同来源：答一问立即投递，别的来源的题不被扣住", async () => {
    const { ctx, resolveAsk, answerAsk } = setup();
    ctx.pendingAsks.value = [
      { ...askOf("a1"), sourceSessionId: "s1::ui", agentName: "UI/UX 专家" },
      { ...askOf("a2"), sourceSessionId: "s1::be", agentName: "后端专家" },
    ];
    await answerAsk("a1", "A");
    expect(resolveAsk).toHaveBeenCalledTimes(1);
    expect(resolveAsk).toHaveBeenCalledWith("s1", { askId: "a1", answer: "A" });
    expect(ctx.pendingAsks.value.map((item) => item.askId)).toEqual(["a2"]);
  });

  it("submitAskAnswers 传来源键只提交该来源的暂存", async () => {
    const { ctx, resolveAsk, answerAsk, submitAskAnswers } = setup();
    ctx.pendingAsks.value = [
      { ...askOf("a1"), sourceSessionId: "s1::ui" },
      { ...askOf("a2"), sourceSessionId: "s1::ui" },
      { ...askOf("b1"), sourceSessionId: "s1::be" },
    ];
    await answerAsk("a1", "A");
    await answerAsk("b1", "B");
    // 后端只有一题：答完即投递；UI 还有一题未答，暂存不动
    expect(resolveAsk).toHaveBeenCalledTimes(1);
    expect(ctx.askAnswers.value).toEqual({ a1: "A" });

    await answerAsk("a2", "C");
    await submitAskAnswers("s1::ui");
    expect(resolveAsk).toHaveBeenNthCalledWith(1, "s1", { askId: "b1", answer: "B" });
    expect(resolveAsk).toHaveBeenNthCalledWith(2, "s1", { askId: "a1", answer: "A" });
    expect(resolveAsk).toHaveBeenNthCalledWith(3, "s1", { askId: "a2", answer: "C" });
    expect(ctx.pendingAsks.value).toHaveLength(0);
    expect(ctx.askAnswers.value).toEqual({});
  });

  it("投递失败：题目与答案回填，允许重试", async () => {
    const { ctx, resolveAsk, answerAsk } = setup();
    ctx.pendingAsks.value = [{ ...askOf("a1"), sourceSessionId: "s1::ui" }];
    resolveAsk.mockRejectedValueOnce(new Error("IPC 断了"));
    await expect(answerAsk("a1", "A")).rejects.toThrow("IPC 断了");
    expect(ctx.pendingAsks.value.map((item) => item.askId)).toEqual(["a1"]);
    expect(ctx.askAnswers.value).toEqual({ a1: "A" });

    await answerAsk("a1", "A");
    expect(ctx.pendingAsks.value).toHaveLength(0);
    expect(ctx.askAnswers.value).toEqual({});
  });

  it("提交中切换会话，迟到的失败不写入新会话且不会重复提交", async () => {
    const { ctx, resolveAsk, answerAsk } = setup();
    ctx.pendingAsks.value = [askOf("a1")];
    resolveAsk.mockRejectedValueOnce(new Error("未送达"));
    const sent = answerAsk("a1", "第一份回答");
    const duplicate = answerAsk("a1", "重复点击");
    expect(ctx.pendingAsks.value).toHaveLength(1);
    expect(ctx.askAnswers.value).toEqual({ a1: "第一份回答" });
    ctx.sessionId.value = "s2";
    ctx.pendingAsks.value = [askOf("a2")];
    ctx.askAnswers.value = {};
    await expect(sent).rejects.toThrow("未送达");
    await duplicate;
    expect(resolveAsk).toHaveBeenCalledTimes(1);
    expect(ctx.pendingAsks.value.map(item => item.askId)).toEqual(["a2"]);
    expect(ctx.askAnswers.value).toEqual({});
    expect(ctx.statusText.value).toBe("");
  });

  it("主进程按 askId 拒绝回答时保留问题和答案", async () => {
    const { ctx, resolveAsk, answerAsk } = setup();
    ctx.pendingAsks.value = [{ ...askOf("a1"), sourceSessionId: "s1::ui" }];
    resolveAsk.mockResolvedValueOnce({ ok: false, error: "ask not found" });
    await expect(answerAsk("a1", "A")).rejects.toThrow("ask not found");
    expect(ctx.pendingAsks.value.map((item) => item.askId)).toEqual(["a1"]);
    expect(ctx.askAnswers.value).toEqual({ a1: "A" });
  });
});

describe("createChatEventGateway 后台问询状态", () => {
  const question = (askId: string): AskUserQuestionEvent => ({
    askId,
    toolCallId: `tc-${askId}`,
    question: `问题 ${askId}`,
    options: [],
    allowFreeText: true,
  });

  it("后台会话答完一题但仍有未答：保持「待确认」，最后一条答完才回「进行中」", () => {
    const ctx = contextOf();
    const status = useSessionStatusStore();
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "ask_user", sessionId: "s2", question: question("a1") });
    handleStreamEvent({ type: "ask_user", sessionId: "s2", question: question("a2") });
    expect(status.get("s2")).toBe("needs_action");

    handleStreamEvent({ type: "ask_resolved", sessionId: "s2", askId: "a1", toolCallId: "tc-a1", answer: "A" });
    expect(status.get("s2")).toBe("needs_action");

    handleStreamEvent({ type: "ask_resolved", sessionId: "s2", askId: "a2", toolCallId: "tc-a2", answer: "B" });
    expect(status.get("s2")).toBe("running");
  });
});

describe("createChatEventGateway 终态收尾与迟到证据", () => {
  /** 与 chat store 一致的运行态推导：insertActive 参与 isRunning */
  function liveContextOf(): ChatEventContext {
    const ctx = contextOf();
    ctx.isRunning = computed(
      () =>
        ctx.insertActive.value ||
        ["thinking", "answering", "tool-running", "awaiting-approval"].includes(ctx.status.value),
    );
    return ctx;
  }

  const agentNode = {
    id: "agent-1",
    sessionId: "s1",
    parentId: null,
    name: "helper",
    task: "改样式",
    status: "running" as const,
    dependsOn: [],
    attempts: 1,
    maxAttempts: 1,
    log: [],
  };

  it("普通 done 兜底解除插入锁定并停表：isRunning=false、insertActive=false、时长清空", () => {
    const ctx = liveContextOf();
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" });
    // 插入入口先乐观置位 insertActive，主进程随后整轮结束（没有 insert_ended）
    ctx.insertActive.value = true;
    ctx.status.value = "thinking";
    ctx.runStartedAt.value = 1_000;

    handleStreamEvent({ type: "done", sessionId: "s1", reason: "stop", runId: "run-1" });

    expect(ctx.insertActive.value).toBe(false);
    expect(ctx.status.value).toBe("idle");
    expect(ctx.isRunning.value).toBe(false);
    expect(ctx.runStartedAt.value).toBeNull();
  });

  it("done 之后同一 run 的迟到 agent_status / tool_end / status 不会把会话重新点亮", () => {
    const ctx = liveContextOf();
    const agents = useAgentsStore();
    agents.ensureSession("s1");
    const sessionStatus = useSessionStatusStore();
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" });
    ctx.status.value = "answering";
    handleStreamEvent({ type: "done", sessionId: "s1", reason: "stop", runId: "run-1" });
    const statusText = ctx.statusText.value;

    handleStreamEvent({
      type: "agent_status",
      sessionId: "s1",
      agent: agentNode,
      concurrency: { limit: 2, running: 1 },
      runId: "run-1",
    } as never);
    handleStreamEvent({
      type: "tool_end",
      sessionId: "s1",
      toolCallId: "t1",
      toolName: "readFile",
      ok: true,
      summary: "迟到结果",
      runId: "run-1",
    } as never);
    handleStreamEvent({ type: "status", sessionId: "s1", status: "thinking", runId: "run-1" } as never);
    handleStreamEvent({ type: "insert_ended", sessionId: "s1", resumed: false, runId: "run-1" } as never);

    expect(ctx.status.value).toBe("idle");
    expect(ctx.isRunning.value).toBe(false);
    expect(ctx.insertActive.value).toBe(false);
    expect(ctx.statusText.value).toBe(statusText);
    expect(ctx.runStartedAt.value).toBeNull();
    expect(sessionStatus.get("s1")).toBe("done");
    expect(agents.nodes).toHaveLength(0);
  });

  it("插入段的 done 不影响父 run：不清锁定、不停表、后续输出照常", async () => {
    vi.useFakeTimers();
    const ctx = liveContextOf();
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" });
    handleStreamEvent({
      type: "insert_started",
      sessionId: "s1",
      text: "先插一句",
    } as never);
    ctx.runStartedAt.value = 2_000;
    expect(ctx.insertActive.value).toBe(true);

    handleStreamEvent({
      type: "done",
      sessionId: "s1",
      reason: "stop",
      phase: "insert",
      runId: "run-1",
    } as never);

    expect(ctx.insertActive.value).toBe(true);
    expect(ctx.isRunning.value).toBe(true);
    expect(ctx.runStartedAt.value).toBe(2_000);
    expect(ctx.status.value).toBe("thinking");

    // 原 run 继续产出：插入段的 done 不能把父 run 关掉
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "父任务继续", runId: "run-1" } as never);
    await vi.advanceTimersByTimeAsync(130);
    expect(ctx.messages.value.at(-1)?.content).toBe("父任务继续");
    vi.useRealTimers();
  });

  it("下一轮 run_start 之后照常运行（关闭标记只针对已收尾的旧 run）", async () => {
    vi.useFakeTimers();
    const ctx = liveContextOf();
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" });
    ctx.status.value = "thinking";
    handleStreamEvent({ type: "done", sessionId: "s1", reason: "stop", runId: "run-1" });

    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-2" });
    ctx.status.value = "thinking";
    handleStreamEvent({ type: "delta", sessionId: "s1", text: "新回答", runId: "run-2" } as never);
    await vi.advanceTimersByTimeAsync(130);

    expect(ctx.status.value).toBe("thinking");
    expect(ctx.isRunning.value).toBe(true);
    expect(ctx.messages.value.at(-1)?.content).toBe("新回答");
    vi.useRealTimers();
  });

  it("子 Agent 手动重试复用同一 runId：解除关闭标记，重试输出照常", async () => {
    const ctx = liveContextOf();
    const sessionStatus = useSessionStatusStore();
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" });
    handleStreamEvent({ type: "done", sessionId: "s1", reason: "stop", runId: "run-1" });

    handleStreamEvent({ type: "sub_agent_retry_started", sessionId: "s1", runId: "run-1" } as never);
    expect(ctx.status.value).toBe("thinking");
    expect(sessionStatus.get("s1")).toBe("running");

    handleStreamEvent({ type: "status", sessionId: "s1", status: "tool-running", runId: "run-1" } as never);
    expect(ctx.status.value).toBe("tool-running");
  });

  it("error 后迟到的证据事件被丢弃，紧随的 done(error) 仍按终态收尾", () => {
    const ctx = liveContextOf();
    const agents = useAgentsStore();
    agents.ensureSession("s1");
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" });
    ctx.status.value = "thinking";

    handleStreamEvent({ type: "error", sessionId: "s1", message: "模型超时", runId: "run-1" } as never);
    handleStreamEvent({
      type: "agent_status",
      sessionId: "s1",
      agent: agentNode,
      concurrency: { limit: 2, running: 1 },
      runId: "run-1",
    } as never);
    expect(agents.nodes).toHaveLength(0);

    // done 放行：即使 runId 已标记关闭，终态收尾必须照常完成
    handleStreamEvent({ type: "done", sessionId: "s1", reason: "error", runId: "run-1" } as never);
    expect(ctx.status.value).toBe("error");
    expect(ctx.isRunning.value).toBe(false);
    expect(ctx.runStartedAt.value).toBeNull();
  });
});

describe("createChatEventGateway 会话终态收口子 Agent 面板", () => {
  function liveContextOf(): ChatEventContext {
    const ctx = contextOf();
    ctx.isRunning = computed(
      () =>
        ctx.insertActive.value ||
        ["thinking", "answering", "tool-running", "awaiting-approval"].includes(ctx.status.value),
    );
    return ctx;
  }

  function runningAgent(id = "a1", sessionId = "s1") {
    return {
      id,
      sessionId,
      parentId: null,
      name: id,
      task: "干活",
      status: "running" as const,
      dependsOn: [],
      attempts: 1,
      maxAttempts: 1,
      log: [],
    };
  }

  it("done(stop)：仍在 running 的子任务收敛为 ended，面板不再显示运行中", () => {
    const ctx = liveContextOf();
    const agents = useAgentsStore();
    agents.ensureSession("s1");
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" });
    handleStreamEvent({
      type: "agent_tree",
      sessionId: "s1",
      agents: [runningAgent()],
      concurrency: { limit: 2, running: 1 },
      runId: "run-1",
    } as never);
    expect(agents.nodes[0]?.status).toBe("running");

    handleStreamEvent({ type: "done", sessionId: "s1", reason: "stop", runId: "run-1" });

    expect(agents.nodes[0]?.status).toBe("ended");
    expect(agents.running).toBe(0);
  });

  it("done(reason: error) 同样收敛", () => {
    const ctx = liveContextOf();
    const agents = useAgentsStore();
    agents.ensureSession("s1");
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" });
    handleStreamEvent({
      type: "agent_tree",
      sessionId: "s1",
      agents: [runningAgent()],
      concurrency: { limit: 2, running: 1 },
      runId: "run-1",
    } as never);

    handleStreamEvent({ type: "done", sessionId: "s1", reason: "error", runId: "run-1" });

    expect(ctx.status.value).toBe("error");
    expect(agents.nodes[0]?.status).toBe("ended");
  });

  it("error 事件（非插入段）即收敛，随后 done(error) 幂等", () => {
    const ctx = liveContextOf();
    const agents = useAgentsStore();
    agents.ensureSession("s1");
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" });
    handleStreamEvent({
      type: "agent_tree",
      sessionId: "s1",
      agents: [runningAgent()],
      concurrency: { limit: 2, running: 1 },
      runId: "run-1",
    } as never);

    handleStreamEvent({ type: "error", sessionId: "s1", message: "模型超时", runId: "run-1" } as never);
    const logCount = agents.nodes[0]?.log.length ?? 0;
    expect(agents.nodes[0]?.status).toBe("ended");

    handleStreamEvent({ type: "done", sessionId: "s1", reason: "error", runId: "run-1" } as never);
    expect(agents.nodes[0]?.status).toBe("ended");
    expect(agents.nodes[0]?.log.length).toBe(logCount);
  });

  it("子任务真实终态不被收口覆盖", () => {
    const ctx = liveContextOf();
    const agents = useAgentsStore();
    agents.ensureSession("s1");
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" });
    handleStreamEvent({
      type: "agent_tree",
      sessionId: "s1",
      agents: [runningAgent()],
      concurrency: { limit: 2, running: 1 },
      runId: "run-1",
    } as never);
    handleStreamEvent({
      type: "agent_status",
      sessionId: "s1",
      agent: { ...runningAgent(), status: "done", result: "完成" },
      concurrency: { limit: 2, running: 0 },
      runId: "run-1",
    } as never);

    handleStreamEvent({ type: "done", sessionId: "s1", reason: "stop", runId: "run-1" });

    expect(agents.nodes[0]?.status).toBe("done");
    expect(agents.nodes[0]?.result).toBe("完成");
  });

  it.each(["cancelled", "error"] as const)("父运行报错前收到子任务 %s：保留原因，旧运行迟到状态不能覆盖下一轮", (status) => {
    const ctx = liveContextOf();
    const agents = useAgentsStore();
    agents.ensureSession("s1");
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "failed-run" });
    handleStreamEvent({ type: "agent_status", sessionId: "s1", runId: "failed-run",
      agent: { ...runningAgent(), status, error: "父会话失败，已中断子任务" },
      concurrency: { limit: 2, running: 0 } });
    handleStreamEvent({ type: "error", sessionId: "s1", runId: "failed-run", message: "供应商过载" });
    handleStreamEvent({ type: "done", sessionId: "s1", runId: "failed-run", reason: "error" });
    expect(agents.nodes[0]).toMatchObject({ status, error: "父会话失败，已中断子任务" });
    expect(agents.running).toBe(0);

    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "next-run" });
    handleStreamEvent({ type: "agent_status", sessionId: "s1", runId: "next-run",
      agent: { ...runningAgent(), attempts: 2 }, concurrency: { limit: 2, running: 1 } });
    handleStreamEvent({ type: "agent_status", sessionId: "s1", runId: "failed-run",
      agent: { ...runningAgent(), status: "done", result: "旧运行迟到结果" },
      concurrency: { limit: 2, running: 0 } });
    expect(agents.nodes[0]).toMatchObject({ status: "running", attempts: 2 });
    expect(agents.nodes[0]?.result).toBeUndefined();
  });

  it("插入段的 done 只是阶段收尾：不收口子任务", () => {
    const ctx = liveContextOf();
    const agents = useAgentsStore();
    agents.ensureSession("s1");
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({ type: "run_start", sessionId: "s1", runId: "run-1" });
    handleStreamEvent({
      type: "agent_tree",
      sessionId: "s1",
      agents: [runningAgent()],
      concurrency: { limit: 2, running: 1 },
      runId: "run-1",
    } as never);

    handleStreamEvent({
      type: "done",
      sessionId: "s1",
      reason: "stop",
      phase: "insert",
      runId: "run-1",
    } as never);

    expect(agents.nodes[0]?.status).toBe("running");
  });

  it("后台会话 done 收口落桶：切回不残留运行中", () => {
    const ctx = liveContextOf();
    const agents = useAgentsStore();
    agents.ensureSession("s1");
    const { handleStreamEvent } = createChatEventGateway(ctx);
    handleStreamEvent({
      type: "agent_tree",
      sessionId: "s2",
      agents: [runningAgent("a2", "s2")],
      concurrency: { limit: 2, running: 1 },
      runId: "run-2",
    } as never);

    handleStreamEvent({ type: "done", sessionId: "s2", reason: "stop", runId: "run-2" });

    agents.ensureSession("s2");
    expect(agents.nodes[0]?.status).toBe("ended");
  });
});
