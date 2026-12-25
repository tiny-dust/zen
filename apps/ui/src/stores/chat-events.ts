import { uuid } from "rattail";
import type { ComputedRef, Ref } from "vue";

import type {
  AgentDoneReason,
  AgentRunStatus,
  AgentStreamEvent,
  AskUserQuestionEvent,
  ChatMessage,
  ChatRunSummary,
  TaskItem,
  ToolApprovalDecision,
} from "@vela/shared";
import { applyStreamToMessage, getMessageRun } from "@vela/shared";
import { toolDisplay } from "@/components/chat/tool-part";
import { playNotifySound } from "@/lib/notify-sound";
import { useAgentStore } from "@/stores/agent";
import { useAgentProcessesStore } from "@/stores/agent-processes";
import { useAgentsStore } from "@/stores/agents";
import { useBrowserStore } from "@/stores/browser";
import { pathFromToolArgs } from "@/stores/chat-types";
import type { PendingApproval, QueuedMessage, RunPhase } from "@/stores/chat-types";
import { applyPlanRoute } from "./chat-auto";
import type { BackgroundTranscripts } from "@/stores/chat-background";
import { useGitStore } from "@/stores/git";
import { useSessionInfoStore } from "@/stores/session-info";
import { useSessionStatusStore } from "@/stores/session-status";
import { useSkillUsageStore } from "@/stores/skill-usage";
import { i18n } from "@/locales";

/**
 * 流事件处理的会话状态与回调：由 chat store 注入，事件网关只依赖这个窄接口。
 */
export interface ChatEventContext {
  sessionId: Ref<string>;
  messages: Ref<ChatMessage[]>;
  status: Ref<AgentRunStatus>;
  phase: Ref<RunPhase>;
  statusText: Ref<string>;
  lastError: Ref<string>;
  isRunning: ComputedRef<boolean>;
  /** 本轮运行起点（消息流展示已运行时长）：收到终态必须清空，时长不能继续增长 */
  runStartedAt: Ref<number | null>;
  isPaused: Ref<boolean>;
  /** 暂停请求在途（点一次就有反馈，paused 到达后解除） */
  pausePending?: Ref<boolean>;
  /** 插入执行进行中：原 run 被打断（checkpoint 保留），插入 run 正在跑 */
  insertActive: Ref<boolean>;
  runSummary: Ref<ChatRunSummary | null>;
  lastDoneReason: Ref<AgentDoneReason | null>;
  currentStep: Ref<number | null>;
  lastInputTokens: Ref<number | null>;
  lastOutputTokens: Ref<number | null>;
  /** 最近一次请求的缓存命中输入 tokens（供应商不上报时为 null） */
  lastCachedInputTokens: Ref<number | null>;
  /** 本会话累计消耗 tokens（usage 事件累加，切会话归零） */
  sessionTotalTokens: Ref<number>;
  pendingApproval: Ref<PendingApproval | null>;
  /** askUser 挂起队列（多问询并发，按 askId 独立应答） */
  pendingAsks: Ref<AskUserQuestionEvent[]>;
  /** 已暂存的问询回答（多问询时先暂存、统一提交；askId → answer） */
  askAnswers: Ref<Record<string, string>>;
  /** 非当前会话的挂起问询暂存：后台新到的 ask_user 记入，切回该会话时由 chat store 恢复 */
  stashedAsks: Map<string, AskUserQuestionEvent[]>;
  stashedAnswers: Map<string, Record<string, string>>;
  /**
   * 非当前会话的挂起审批暂存：后台会话新到 approval_request 时记入，
   * 切回该会话时由 chat store 恢复审批卡——否则主进程一直等不到决定，
   * 会话停在 awaiting-approval，后续发送全被静默拦进队列。
   */
  stashedApprovals: Map<string, PendingApproval>;
  /** tool_start 入参暂存：tool_end 成功后据此把读写过的项目文件登记进参考 */
  pendingToolArgs: Map<string, { toolName: string; args: unknown }>;
  /** 工具写文件后递增，驱动右侧文件面板刷新 */
  filesRevision: Ref<number>;
  /** 本 run 是否调用过 updateTasks（done 时决定是否走 checklist 兜底） */
  usedUpdateTasks: Ref<boolean>;
  /**
   * 建议回复：本轮成功后异步生成的一条输入框提示。
   * 后台会话与迟到轮次在 store 内按 (sessionId, roundId) 丢弃。
   */
  replySuggestion: (sessionId: string, roundId: string, text: string) => void;
  /** 运行中插入的排队消息 */
  queuedMessages: Ref<QueuedMessage[]>;
  /** 后台会话消息缓冲：切走的运行中会话，消息级事件持续归约进缓冲，切回时优先恢复 */
  backgroundTranscripts: BackgroundTranscripts;
  /** run 正常结束后调度队列续发队首 */
  scheduleQueuedDispatch: () => void;
  /** done 后刷新参考文件与 git 状态 */
  refreshGit: () => void;
  /** run 结束后触发自动会话标题（首次对话完成时升级占位标题） */
  onRunFinished: (reason: AgentDoneReason) => void;
  /** 后台会话到达终态时，按原 sessionId 判断目标是否可续跑。 */
  onBackgroundRunFinished?: (sessionId: string, reason: AgentDoneReason) => void;
  onActFramework?: (id: string, framework: import("@vela/shared").LocalFrameworkId) => void;
  onBackgroundNeedsAction?: (sessionId: string) => void;
  /** 记录当前与后台会话的 token 用量，供目标自动续跑预算守卫。 */
  onUsage?: (sessionId: string, inputTokens: number, outputTokens: number) => void;
}

function lastAssistantOf(messages: ChatMessage[]): ChatMessage | undefined {
  const last = messages.at(-1);
  if (last?.role !== "assistant") {
    return undefined;
  }
  // 预生成计划是独立消息：执行段的流式内容不能并进计划气泡
  if ((last.meta as { planDraft?: unknown } | undefined)?.planDraft === true) {
    return undefined;
  }
  return last;
}

/**
 * 问询来源键：同一来源（同一个子 Agent / 主 Agent）的题目共享一个键。
 * 不同来源的问询互相独立——答完一个来源的题就投递，不必等另一个来源；
 * 同来源多题仍走「暂存 + 统一提交」。
 */
export function askSourceKey(ask: AskUserQuestionEvent | undefined): string {
  return ask?.sourceSessionId ?? ask?.agentName ?? "";
}

/**
 * 运行证据事件：这些事件到达即证明对应会话有活跃 run。用于给「非本 UI 发起」
 * 的运行（计划任务后台执行、渲染层重载后仍在跑的 run）恢复运行态——
 * 本 UI 自己发起的 run 在 send() 时已置 thinking，不依赖这里。
 */
const RUN_EVIDENCE_EVENTS: ReadonlySet<AgentStreamEvent["type"]> = new Set([
  "delta",
  "reasoning_delta",
  "reasoning_end",
  "tool_input_start",
  "tool_start",
  "tool_progress",
  "tool_end",
  "step_start",
  "usage",
  "plan_draft",
  "phase_start",
  "insert_started",
  "original_resumed",
  "insert_ended",
  "agent_tree",
  "agent_status",
  "status",
  "approval_request",
  "ask_user",
]);

/**
 * 会话事件网关：流事件 → 本地消息归约与运行态流转，
 * 附带审批/askUser 的用户应答入口。
 */
export function createChatEventGateway(ctx: ChatEventContext) {
  const sessionStatusStore = useSessionStatusStore();
  /** 后台会话中处于插入 run 的 sessionId：其 done(phase=insert) 不能当会话结束 */
  const backgroundInserts = new Set<string>();
  const notifiedBackgroundActions = new Set<string>();
  /**
   * 后台正常收尾（stop/max_steps）的 sessionId：其 run 结束时不在前台，done 走
   * 后台分支无法当场调度队列续发——记下，切回该会话时补一次调度
   */
  const backgroundDispatchable = new Set<string>();

  /** 流式助手消息：无助手消息时先建一条空的（模型不输出正文直接调工具时也需要） */
  /** 原 run 恢复后另起新助手气泡：原 run 的续跑输出不并进插入 run 的回复气泡 */
  let breakAssistantBubble = false;
  /**
   * 当前阶段的模型标记：phase_start 只说明「要进入哪一段」，
   * 该段的气泡随后才创建，所以先记下来，建新气泡时写进 meta。
   */
  let pendingPhaseMeta: { phase: "plan" | "act"; model?: string } | null = null;

  function ensureAssistantMessage(): ChatMessage {
    let last = breakAssistantBubble ? undefined : lastAssistantOf(ctx.messages.value);
    breakAssistantBubble = false;
    if (!last) {
      const message: ChatMessage = {
        id: uuid(),
        role: "assistant",
        content: "",
        parts: [],
        createdAt: Date.now(),
        ...(pendingPhaseMeta
          ? { meta: { phase: pendingPhaseMeta.phase, ...(pendingPhaseMeta.model ? { model: pendingPhaseMeta.model } : {}) } }
          : {}),
      };
      pendingPhaseMeta = null;
      ctx.messages.value.push(message);
      last = message;
    }
    last.parts ??= [];
    return last;
  }

  function applyToLiveAssistant(event: AgentStreamEvent): void {
    applyStreamToMessage(ensureAssistantMessage(), event);
  }

  function syncRunRefsFromMessage(message: ChatMessage): void {
    const summary = getMessageRun(message);
    if (!summary) {
      return;
    }
    ctx.runSummary.value = summary;
    if (summary.reason) ctx.lastDoneReason.value = summary.reason;
    if (summary.step != null) ctx.currentStep.value = summary.step;
    if (summary.usage) {
      if (summary.usage.inputTokens > 0) {
        ctx.lastInputTokens.value = summary.usage.inputTokens;
      }
      if (summary.usage.outputTokens > 0) {
        ctx.lastOutputTokens.value = summary.usage.outputTokens;
      }
    }
    if (summary.error) ctx.lastError.value = summary.error;
  }

  /**
   * 兜底：模型没调 updateTasks、却在正文里写了 markdown 任务清单时，
   * 从最后一条助手消息提取 `- [ ]` / `- [x]` 列表，灌入会话信息卡。
   */
  function applyChecklistFallback(): void {
    const last = lastAssistantOf(ctx.messages.value);
    if (!last?.content) {
      return;
    }
    const items: TaskItem[] = [];
    for (const line of last.content.split("\n")) {
      const match = /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/.exec(line);
      if (match) {
        items.push({
          id: `auto-${items.length + 1}`,
          label: (match[2] ?? "").trim(),
          done: (match[1] ?? " ") !== " ",
        });
      }
    }
    if (items.length < 2) {
      return;
    }
    const version = (useSessionInfoStore().versions.at(-1)?.version ?? 0) + 1;
    useSessionInfoStore().applyTasksUpdated(ctx.sessionId.value, version, items);
  }

  /** 审批/提问等待结束后，若无其它挂起则恢复 running 态 */
  function resumeStatusIfIdle(): void {
    if (ctx.isRunning.value && !ctx.pendingApproval.value && !ctx.pendingAsks.value.length) {
      sessionStatusStore.set(ctx.sessionId.value, "running");
    }
  }

  /**
   * 「待确认」自愈：答完的那一刻运行态可能还没回到 running（暂停、状态事件晚到），
   * resumeStatusIfIdle 会静默跳过，侧栏就一直挂着「待确认」。run 继续产出时按
   * 手头真实待答项重算一次：还有别的问询/审批就保持，没有就归位到「进行中」。
   */
  function settleNeedsAction(id: string, status: AgentRunStatus): void {
    if (sessionStatusStore.get(id) !== "needs_action") {
      return;
    }
    if (status !== "thinking" && status !== "answering" && status !== "tool-running") {
      return;
    }
    const pending =
      id === ctx.sessionId.value
        ? !!ctx.pendingApproval.value || ctx.pendingAsks.value.length > 0
        : ctx.stashedApprovals.has(id) || (ctx.stashedAsks.get(id)?.length ?? 0) > 0;
    if (!pending) {
      sessionStatusStore.set(id, "running");
    }
  }

  /**
   * 非当前会话的后台事件：面板数据（Agent 树 / 进程 / 任务清单 / 参考）按会话
   * 写进对应 store 的桶（store 内按 activeKey 分流，不会劫持当前视图），
   * 运行态由 sessionStatusStore 维护并播提示音。子 Agent 会话（sessionId 带 ::）
   * 不上侧栏；其 runTerminal 进程事件改挂到父会话的桶。
   */
  function handleBackgroundEvent(event: AgentStreamEvent): void {
    const id = event.sessionId;
    // 当前会话的子 Agent（sessionId 形如 `父::agentId`）：只把 runTerminal 进程
    // 事件改挂到父会话喂「进程」面板，其余子事件不上任何面板
    if (id.startsWith(`${ctx.sessionId.value}::`)) {
      if (
        event.type === "tool_start" ||
        event.type === "tool_progress" ||
        event.type === "tool_end"
      ) {
        useAgentProcessesStore().handleStreamEvent({
          ...event,
          sessionId: ctx.sessionId.value,
        } as AgentStreamEvent);
      }
      return;
    }
    if (id.includes("::")) {
      // 其它后台会话的子 Agent：runTerminal 进程事件同样改挂到其父会话的桶
      if (
        event.type === "tool_start" ||
        event.type === "tool_progress" ||
        event.type === "tool_end"
      ) {
        const parentId = id.split("::")[0] ?? "";
        useAgentProcessesStore().handleStreamEvent({
          ...event,
          sessionId: parentId,
        } as AgentStreamEvent);
      }
      return;
    }
    // 运行证据且该会话尚无运行态：置 running（侧栏「进行中」）。
    // 计划任务等从未在前台打开过的会话由此获得运行态：中途打开时才能判为
    // 「运行中恢复」（bgResumable）并采用后台缓冲补看已流出的内容
    if (sessionStatusStore.get(id) === "idle" && RUN_EVIDENCE_EVENTS.has(event.type)) {
      sessionStatusStore.set(id, "running");
    }
    // 后台会话的面板事件落桶：store 按 activeKey 分流写进该会话的桶（不劫持当前视图）
    if (event.type === "agent_tree" || event.type === "agent_status") {
      useAgentsStore().handleStreamEvent(event);
    }
    useAgentProcessesStore().handleStreamEvent(event);
    if (event.type === "tasks_updated") {
      useSessionInfoStore().applyTasksUpdated(
        event.sessionId,
        event.version,
        event.items,
        event.agentName,
      );
    } else if (event.type === "reference_found") {
      useSessionInfoStore().addReference(event.sessionId, event.reference);
    }
    // 消息级事件持续归约进后台缓冲（无缓冲的会话 apply 内部忽略），
    // 切回运行中会话时优先用缓冲恢复，运行中未落库的流式内容不丢
    ctx.backgroundTranscripts.apply(id, event);
    if (event.type === "phase_start" && event.autoRoute) ctx.onActFramework?.(id, event.autoRoute.framework);
    switch (event.type) {
      case "sub_agent_retry_started":
        backgroundDispatchable.delete(id);
        sessionStatusStore.set(id, "running");
        break;
      case "insert_started":
        // 后台会话进入插入 run：其 done（phase=insert）不能当会话结束
        backgroundInserts.add(id);
        break;
      case "original_resumed":
      case "insert_ended":
        backgroundInserts.delete(id);
        break;
      case "status":
        settleNeedsAction(id, event.status);
        break;
      case "approval_request":
      case "ask_user":
        if (event.type === "approval_request") {
          // 后台会话的审批记入暂存：切回该会话时恢复审批卡（主进程仍在等决定）
          const request = event.request;
          ctx.stashedApprovals.set(id, {
            approvalId: request.approvalId,
            toolCallId: request.toolCallId,
            toolName: request.toolName,
            prompt:
              request.reason ??
              i18n.global.t("app.chat.approvalNeeded", {
                label: toolDisplay(request.toolName, request.input).label,
              }),
            input: request.input,
          });
        } else if (event.type === "ask_user") {
          // 后台会话的问询记入暂存：切回该会话时恢复出问询卡（主进程仍在等应答）
          const question = event.question;
          const stashed = ctx.stashedAsks.get(id) ?? [];
          if (!stashed.some((item) => item.askId === question.askId)) {
            ctx.stashedAsks.set(id, [...stashed, question]);
          }
        }
        sessionStatusStore.set(id, "needs_action");
        playNotifySound("needsAction");
        if (!notifiedBackgroundActions.has(id)) {
          notifiedBackgroundActions.add(id);
          ctx.onBackgroundNeedsAction?.(id);
        }
        break;
      case "approval_resolved":
      case "ask_resolved":
        if (event.type === "ask_resolved") {
          clearQuestion(id, event.askId);
        } else {
          ctx.stashedApprovals.delete(id);
        }
        // 还有别的挂起问询/审批：仍是「待确认」，否则会把还在等答案的会话标成进行中
        sessionStatusStore.set(
          id,
          ctx.stashedApprovals.has(id) || ctx.stashedAsks.get(id)?.length
            ? "needs_action"
            : "running",
        );
        if (!ctx.stashedApprovals.has(id) && !ctx.stashedAsks.get(id)?.length) {
          notifiedBackgroundActions.delete(id);
        }
        break;
      case "error":
        // 插入段报错后主 run 还会恢复（original_resumed 沿用同一 runId），不算会话终态
        if (!backgroundInserts.has(id)) {
          closeRun(event.runId);
          // 后台会话同样收口：切回时不残留「运行中」的子任务节点
          useAgentsStore().settleRun(id);
        }
        break;
      case "done": {
        // 插入 run 的终态不是会话结束：保持 running，等 original_resumed
        if (backgroundInserts.has(id) && event.phase === "insert") {
          break;
        }
        backgroundInserts.delete(id);
        notifiedBackgroundActions.delete(id);
        closeRun(event.runId);
        // 会话已结束：挂起问询不再有效（主进程侧已随 run 终止）
        ctx.stashedAsks.delete(id);
        ctx.stashedAnswers.delete(id);
        // run 终态内容在 done 广播前已落库（main 侧先 persist 再 send）：
        // 丢弃后台缓冲防泄漏，之后再打开走数据库恢复
        ctx.backgroundTranscripts.drop(id);
        // 后台正常收尾（stop/max_steps）时该会话的插入队列无法当场续发（不在前台），
        // 记下来等切回时补调度；取消/出错与前台的「保留队列待用户处理」语义一致
        if (event.reason === "stop" || event.reason === "max_steps") {
          backgroundDispatchable.add(id);
        } else {
          backgroundDispatchable.delete(id);
        }
        const isError = event.reason === "error";
        sessionStatusStore.set(id, isError ? "error" : "done");
        // 后台会话收口同样落桶：切回该会话时不会看到卡在「运行中」的子任务
        useAgentsStore().settleRun(id);
        playNotifySound(isError ? "error" : "done");
        ctx.onBackgroundRunFinished?.(id, event.reason);
        break;
      }
      default:
        break;
    }
  }

  /**
   * delta 合批：流式 token 逐个到达，逐个应用会让整条消息 markdown 全量重解析、
   * 代码块全量重高亮（成本随消息长度线性放大，长回复直接烧满一核 CPU）。
   * 相邻同类 delta 合并成一个事件，120ms 窗口冲刷；任何非 delta 事件到达先
   * 冲刷，保证与工具调用 / 终态事件的先后顺序不变。
   */
  const DELTA_FLUSH_MS = 120;
  let deltaQueue: Array<{ type: "delta" | "reasoning_delta"; text: string }> = [];
  let deltaOwner = "";
  let deltaTimer: ReturnType<typeof setTimeout> | undefined;

  function flushDeltas(): void {
    if (deltaTimer !== undefined) {
      clearTimeout(deltaTimer);
      deltaTimer = undefined;
    }
    if (!deltaQueue.length) {
      return;
    }
    const queue = deltaQueue;
    deltaQueue = [];
    // 会话已切换：挂起 delta 属于旧会话，直接丢弃（切走的会话由后台缓冲接管）
    if (deltaOwner !== ctx.sessionId.value) {
      return;
    }
    for (const item of queue) {
      applyToLiveAssistant(
        item.type === "delta"
          ? { type: "delta", sessionId: deltaOwner, text: item.text }
          : { type: "reasoning_delta", sessionId: deltaOwner, text: item.text },
      );
    }
  }

  /**
   * 本会话当前 run 标识。第一件带 runId 的事件确立归属；此后只有同一 run 的事件
   * 会被消费，上一轮迟到的输出（旧 run）直接丢弃——否则它会作为「本轮回复」显示。
   * 不带 runId 的事件（旧主进程、子会话透传）照旧放行。
   */
  let activeRunId: string | null = null;
  /**
   * 本轮已收尾：done/error 之后、下一轮 run_start 之前，迟到到达的 ask_user /
   * approval_request 一律丢弃。否则「已取消」的会话会被补回一张仍可点击的问询卡，
   * 用户以为还能回答，实际上主进程早已不再等待。
   */
  let runClosed = false;
  /**
   * 已收尾的 runId：终态之后同一 run 的迟到证据（agent_status / tool_end / status /
   * insert_ended …）不再消费，避免把已结束的会话重新点亮、时长继续增长。
   * 只保留最近几个，长时间使用不会无限增长。
   */
  const closedRunIds = new Set<string>();
  const CLOSED_RUN_LIMIT = 8;
  /**
   * 重新开始一段工作的边界事件：同一个 runId 进入插入段 / 原 run 恢复 /
   * 子 Agent 手动重试——这些流程必须照常，先把关闭标记解除。
   */
  const REOPEN_RUN_EVENTS: ReadonlySet<AgentStreamEvent["type"]> = new Set([
    "insert_started",
    "original_resumed",
    "sub_agent_retry_started",
  ]);

  function closeRun(runId: string | undefined): void {
    if (!runId) {
      return;
    }
    closedRunIds.add(runId);
    while (closedRunIds.size > CLOSED_RUN_LIMIT) {
      const oldest = closedRunIds.values().next().value;
      if (oldest === undefined) {
        break;
      }
      closedRunIds.delete(oldest);
    }
  }

  function belongsToActiveRun(event: AgentStreamEvent): boolean {
    const runId = event.runId;
    if (runId) {
      if (activeRunId === null) {
        activeRunId = runId;
      } else if (runId !== activeRunId) {
        return false;
      }
    }
    // 本 run 收尾后才允许下一轮接管；先判归属再清空，避免把收尾事件算到下一位
    if (event.type === "done" || event.type === "error") {
      if (!runId || runId === activeRunId) {
        activeRunId = null;
      }
    }
    return true;
  }

  function handleStreamEvent(event: AgentStreamEvent): void {
    // run 起跑声明：直接锁定本轮身份，之后其它 run（上一轮迟到）的事件全部丢弃
    if (event.type === "run_start") {
      if (event.sessionId === ctx.sessionId.value) {
        activeRunId = event.runId ?? null;
        runClosed = false;
      }
      return;
    }
    if (event.type === "usage" && !event.sessionId.includes("::")) {
      ctx.onUsage?.(event.sessionId, event.inputTokens, event.outputTokens);
    }
    // 已收尾 run 的迟到事件：直接丢弃，避免把会话重新点亮、回复内容被继续追加。
    // 终态事件本身放行（error 之后紧跟的 done 必须照常收尾），
    // 「重新开始一段工作」的事件先解除关闭标记（插入段 / 原 run 恢复 / 子 Agent 重试）。
    if (event.runId) {
      if (REOPEN_RUN_EVENTS.has(event.type)) {
        closedRunIds.delete(event.runId);
      } else if (
        closedRunIds.has(event.runId) &&
        event.type !== "done" &&
        event.type !== "error"
      ) {
        return;
      }
    }
    if (event.sessionId !== ctx.sessionId.value) {
      handleBackgroundEvent(event);
      return;
    }
    if (!belongsToActiveRun(event)) {
      return;
    }
    // 本轮已结束：迟到的问询/审批不再展示成可交互卡片
    if (runClosed && (event.type === "ask_user" || event.type === "approval_request")) {
      return;
    }
    // 插入段的 done 只是阶段收尾（原 run 还要继续），不能把会话标成已结束
    if (event.type === "error" || (event.type === "done" && event.phase !== "insert")) {
      runClosed = true;
    }

    // 本会话收到运行证据但本地无运行态：run 不是本 UI 发起（计划任务后台启动后
    // 立即打开、渲染层重载后 run 仍在跑）——恢复运行态：输入禁用、停止按钮可用
    if (ctx.status.value === "idle" && RUN_EVIDENCE_EVENTS.has(event.type)) {
      ctx.status.value = "thinking";
      ctx.phase.value = "thinking";
      ctx.isPaused.value = false;
      sessionStatusStore.set(ctx.sessionId.value, "running");
    }

    // 子 Agent 树 / runTerminal 进程：悬浮信息卡数据源
    if (event.type === "agent_tree" || event.type === "agent_status") {
      useAgentsStore().handleStreamEvent(event);
    }
    useAgentProcessesStore().handleStreamEvent(event);

    // delta 高频：进合批缓冲（见 flushDeltas），phase 即时更新不等待冲刷
    if (event.type === "delta" || event.type === "reasoning_delta") {
      if (deltaOwner !== event.sessionId) {
        flushDeltas();
        deltaOwner = event.sessionId;
      }
      const tail = deltaQueue[deltaQueue.length - 1];
      if (tail && tail.type === event.type) {
        tail.text += event.text;
      } else {
        deltaQueue.push({ type: event.type, text: event.text });
      }
      if (deltaTimer === undefined) {
        deltaTimer = setTimeout(flushDeltas, DELTA_FLUSH_MS);
      }
      ctx.phase.value = event.type === "delta" ? "answering" : "thinking";
      return;
    }

    // 其余事件先冲刷挂起的 delta，保持时间线顺序
    flushDeltas();

    // 与 main 共用消息级 reducer：parts / content / run summary / 未完成工具终态
    if (
      event.type === "reasoning_end" ||
      event.type === "tool_input_start" ||
      event.type === "tool_start" ||
      event.type === "tool_progress" ||
      event.type === "tool_end" ||
      event.type === "ask_user" ||
      event.type === "ask_resolved" ||
      event.type === "approval_request" ||
      event.type === "approval_resolved" ||
      event.type === "step_start" ||
      event.type === "usage" ||
      event.type === "error" ||
      event.type === "done"
    ) {
      applyToLiveAssistant(event);
    }

    switch (event.type) {
      case "reasoning_end":
        break;
      case "tool_input_start":
        break;
      case "tool_start":
        ctx.pendingToolArgs.set(event.toolCallId, { toolName: event.toolName, args: event.args });
        // Agent 需要用浏览器时：自动打开右栏浏览器面板并导航
        if (typeof event.toolName === "string" && event.toolName.startsWith("browser")) {
          useBrowserStore().onAgentBrowserTool(event.toolName, event.args);
        }
        // 技能/MCP 调用感知：输入框上方弹出 tag
        useSkillUsageStore().noteToolStart(event.sessionId, event.toolName, event.args);
        break;
      case "tool_end": {
        // 读写文件成功 → 收进悬浮面板「参考 · 项目」（按路径去重）
        const pending = ctx.pendingToolArgs.get(event.toolCallId);
        ctx.pendingToolArgs.delete(event.toolCallId);
        const touchedPath = pending ? pathFromToolArgs(pending.toolName, pending.args) : "";
        if (touchedPath && event.ok) {
          useSessionInfoStore().addReference(event.sessionId, {
            id: "",
            title: touchedPath.split("/").pop() || touchedPath,
            url: touchedPath,
            source: "project",
          });
        }
        if (event.toolName === "writeFile" || event.toolName === "editFile") {
          ctx.filesRevision.value += 1;
        }
        useSkillUsageStore().noteToolEnd(
          event.sessionId,
          event.toolName,
          event.ok,
          pending?.args,
        );
        ctx.statusText.value = event.summary;
        break;
      }
      case "agent_tree":
      case "agent_status":
        break;
      case "approval_request":
        ctx.pendingApproval.value = {
          approvalId: event.request.approvalId,
          toolCallId: event.request.toolCallId,
          toolName: event.request.toolName,
          prompt:
            event.request.reason ??
            i18n.global.t("app.chat.approvalNeeded", {
              label: toolDisplay(event.request.toolName, event.request.input).label,
            }),
          input: event.request.input,
        };
        ctx.statusText.value = i18n.global.t("app.chat.waitingApproval");
        sessionStatusStore.set(ctx.sessionId.value, "needs_action");
        playNotifySound("needsAction");
        break;
      case "approval_resolved":
        if (ctx.pendingApproval.value?.approvalId === event.approvalId) {
          ctx.pendingApproval.value = null;
        }
        ctx.statusText.value = event.approved
          ? i18n.global.t("app.chat.approvedWaiting")
          : i18n.global.t("app.chat.rejected");
        resumeStatusIfIdle();
        break;
      case "ask_user": {
        // 多问询：按 askId 入队，禁止覆盖丢卡；子 Agent 提问带 agentName
        const question = event.question;
        if (!ctx.pendingAsks.value.some((item) => item.askId === question.askId)) {
          ctx.pendingAsks.value = [...ctx.pendingAsks.value, question];
        }
        ctx.statusText.value = question.agentName
          ? i18n.global.t("app.chat.waitingAnswerWithAgent", { name: question.agentName })
          : i18n.global.t("app.chat.waitingAnswer");
        sessionStatusStore.set(ctx.sessionId.value, "needs_action");
        playNotifySound("needsAction");
        break;
      }
      case "ask_resolved": {
        clearQuestion(event.sessionId, event.askId);
        resumeStatusIfIdle();
        break;
      }
      case "status":
        ctx.status.value = event.status;
        if (event.status === "paused") {
          ctx.isPaused.value = true;
          if (ctx.pausePending) {
            ctx.pausePending.value = false;
          }
          ctx.statusText.value = i18n.global.t("app.chat.paused");
        } else if (event.status === "awaiting-approval") {
          ctx.isPaused.value = false;
          ctx.statusText.value = i18n.global.t("app.chat.waitingApproval");
        } else {
          ctx.isPaused.value = false;
        }
        settleNeedsAction(ctx.sessionId.value, event.status);
        break;
      case "error":
        ctx.lastError.value = event.message;
        ctx.statusText.value = event.message;
        // 插入段里报错后主 run 还会恢复（original_resumed 沿用同一 runId），
        // 这时不算会话终态，不能标记关闭，否则恢复流程的事件会被当成迟到事件丢掉
        if (!ctx.insertActive.value) {
          closeRun(event.runId);
          // 会话级终态：收口仍挂在 running/queued 的子 Agent 节点，否则面板一直显示「运行中」
          useAgentsStore().settleRun(ctx.sessionId.value);
        }
        syncRunRefsFromMessage(ensureAssistantMessage());
        break;
      case "context_overflow":
        // 上下文超限自动恢复只是提示而非错误：lastError 留给紧随的 error 事件
        ctx.statusText.value =
          event.phase === "retrying"
            ? i18n.global.t("app.chat.contextOverflowRetrying")
            : i18n.global.t("app.chat.contextOverflowFailed");
        break;
      case "context_compacted":
        // 步间主动压缩只是过程提示而非错误：不置 lastError、不改运行态
        ctx.statusText.value = i18n.global.t(
          event.mode === "tool-results"
            ? "app.chat.contextToolResultsCleared"
            : "app.chat.contextCompacted",
          { count: event.droppedMessages },
        );
        break;
      case "step_start":
        ctx.currentStep.value = event.step;
        break;
      case "phase_start": {
        if (event.autoRoute) {
          applyPlanRoute(ctx.messages.value, event.autoRoute);
          ctx.onActFramework?.(event.sessionId, event.autoRoute.framework);
        }
        // 主进程仅在规划正常结束并有正文时进入执行段，不会转发中间的 done。
        // 用实际切换时刻收尾规划消息，保留整轮运行状态和队列，执行段独立计时。
        const planning = event.phase === "act" && !breakAssistantBubble ? lastAssistantOf(ctx.messages.value) : undefined;
        if (planning?.meta?.phase === "plan" && planning.content.trim()) {
          const run = getMessageRun(planning);
          if (run?.startedAt != null && run.endedAt == null && !run.reason) {
            applyStreamToMessage(planning, { type: "done", sessionId: event.sessionId, reason: "stop" });
          }
        }
        // 两阶段管线进入下一段：断开回复气泡，执行段不并进规划段的回复。
        // 该段实际模型随事件下发（主进程选模结果），标到这一段的助手气泡上
        breakAssistantBubble = true;
        pendingPhaseMeta = { phase: event.phase, model: event.model?.label };
        ctx.phase.value = "thinking";
        break;
      }
      case "plan_draft": {
        // 预生成计划：独立气泡展示（主进程已落库，同 id 去重）
        if (!ctx.messages.value.some((message) => message.id === event.messageId)) {
          ctx.messages.value.push({
            id: event.messageId,
            role: "assistant",
            content: event.text,
            createdAt: Date.now(),
            meta: { planDraft: true, model: event.modelId },
          });
        }
        ctx.phase.value = "thinking";
        break;
      }
      case "usage": {
        // 个别供应商只报输出 token：输入为 0/null 时保留旧值，避免上下文统计被抹成 0%
        // 兼容 camelCase / snake_case 字段名（协议层与 AI SDK 命名不一致时）
        const raw = event as unknown as {
          inputTokens?: number | null;
          outputTokens?: number | null;
          input_tokens?: number | null;
          output_tokens?: number | null;
          prompt_tokens?: number | null;
          completion_tokens?: number | null;
        };
        const inputTokens = raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens ?? null;
        const outputTokens = raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens ?? null;
        if (event.source || event.agentId) {
          // 辅助请求（摘要/修复）：只计入会话累计。它的输入量不是当前上下文占用，
          // 覆盖「上次请求」会让刚压缩完的会话反而显示占用很高
          ctx.sessionTotalTokens.value += Math.max(0, inputTokens ?? 0) + Math.max(0, outputTokens ?? 0);
          break;
        }
        if (inputTokens != null && inputTokens > 0) {
          ctx.lastInputTokens.value = inputTokens;
        }
        if (outputTokens != null && outputTokens > 0) {
          ctx.lastOutputTokens.value = outputTokens;
        }
        // 会话累计消耗：每次上报的 input+output 都计入（含工具循环的每步请求）
        ctx.sessionTotalTokens.value += Math.max(0, inputTokens ?? 0) + Math.max(0, outputTokens ?? 0);
        // 缓存命中：协议新字段（cachedInputTokens）；未上报时清空，不残留上一请求的值
        ctx.lastCachedInputTokens.value =
          "cachedInputTokens" in event ? (event.cachedInputTokens ?? null) : null;
        break;
      }
      case "insert_started":
        // 插入 run 开始：原 run 已暂停，后续流事件属于插入 run。
        // insertQueued 已乐观置位 insertActive；这里同步状态与提示文案
        ctx.insertActive.value = true;
        ctx.isPaused.value = false;
        ctx.status.value = "thinking";
        ctx.phase.value = "thinking";
        ctx.statusText.value = i18n.global.t("app.chat.insertRunning");
        settleNeedsAction(ctx.sessionId.value, "thinking");
        break;
      case "insert_ended":
        // 插入阶段结束但原 run 没恢复（取消/失败）：解除锁定，否则之后再也不能插入
        ctx.insertActive.value = false;
        ctx.phase.value = "answering";
        ctx.statusText.value = "";
        break;
      case "original_resumed":
        // 插入 run 完成，原 run 从 checkpoint 恢复：回到正常 running 语义。
        // 之后的流式输出要另起新助手气泡，不并进插入 run 的回复
        ctx.insertActive.value = false;
        breakAssistantBubble = true;
        ctx.isPaused.value = false;
        ctx.status.value = "thinking";
        ctx.statusText.value = i18n.global.t("app.chat.originalResumed");
        settleNeedsAction(ctx.sessionId.value, "thinking");
        break;
      case "sub_agent_retry_started":
        // 上一次 done 已结束（也可能是 error）：新回复与旧气泡及 run summary 隔离
        breakAssistantBubble = true;
        ctx.runSummary.value = null;
        ctx.lastDoneReason.value = null;
        ctx.lastError.value = "";
        ctx.currentStep.value = null;
        ctx.statusText.value = "";
        ctx.isPaused.value = false;
        ctx.status.value = "thinking";
        ctx.phase.value = "thinking";
        sessionStatusStore.set(ctx.sessionId.value, "running");
        break;
      case "done": {
        // 插入 run 的终态：不是会话结束——不置 idle、不播音、不触发队列续发，
        // 等 original_resumed 后原 run 继续跑，其 done 才走完整收尾
        if (event.phase === "insert") {
          ctx.isPaused.value = false;
          ctx.pendingApproval.value = null;
          ctx.statusText.value = i18n.global.t("app.chat.insertDone");
          break;
        }
        // 到这里是整个 run 的终态：插入段不可能还在跑（插入 run 自己的 done 带
        // phase=insert，在上面已单独处理，不会走到这里）。兜底解除插入锁定并停表——
        // 否则 insertQueued 乐观置位的 insertActive、或取消插入时没有 insert_ended 的
        // 情况会让 isRunning 永久为 true：回复已完成却一直显示运行中、时长一直涨
        ctx.insertActive.value = false;
        ctx.runStartedAt.value = null;
        closeRun(event.runId);
        const message = ensureAssistantMessage();
        syncRunRefsFromMessage(message);
        const reason = ctx.runSummary.value?.reason ?? event.reason;
        ctx.lastDoneReason.value = reason;
        ctx.status.value = reason === "error" ? "error" : "idle";
        ctx.isPaused.value = false;
        ctx.pendingApproval.value = null;
        ctx.pendingAsks.value = [];
        ctx.askAnswers.value = {};
        // 切走时暂存的问询/审批也一并作废：否则切回该会话又被恢复成可交互卡片
        ctx.stashedAsks.delete(ctx.sessionId.value);
        ctx.stashedAnswers.delete(ctx.sessionId.value);
        ctx.stashedApprovals.delete(ctx.sessionId.value);
        ctx.statusText.value =
          reason === "cancelled"
            ? i18n.global.t("app.chat.cancelled")
            : reason === "max_steps"
              ? i18n.global.t("app.chat.stepLimitReached")
              : reason === "error"
                ? (ctx.lastError.value || i18n.global.t("app.chat.runFailed"))
                : i18n.global.t("app.chat.completed");
        sessionStatusStore.set(ctx.sessionId.value, reason === "error" ? "error" : "done");
        // 会话级终态：run 已结束，仍挂在 running/queued 的子 Agent 节点收敛为「已结束·未收到终态」，
        // 否则右侧面板会一直显示「运行中」（主进程不保证收尾时给每个子任务补发终态）
        useAgentsStore().settleRun(ctx.sessionId.value);
        playNotifySound(reason === "error" ? "error" : "done");
        if (!ctx.usedUpdateTasks.value && reason === "stop") {
          applyChecklistFallback();
        }
        ctx.onRunFinished(reason);
        ctx.usedUpdateTasks.value = false;
        ctx.pendingToolArgs.clear();
        // run 终态：落定所有「进行中」的技能/MCP tag
        useSkillUsageStore().endRun(event.sessionId);
        ctx.refreshGit();
        void useGitStore().refreshStatus();
        // 正常收尾且还有插入消息 → 稍候自动续发队首（取消/出错时保留队列待用户处理）
        if (ctx.queuedMessages.value.length && (reason === "stop" || reason === "max_steps")) {
          ctx.scheduleQueuedDispatch();
        }
        break;
      }
      case "tasks_updated": {
        // 任务清单只更新会话信息卡（悬浮面板）；不再往时间线插快照卡片。
        // 带 agentName 的是子 Agent 侧信道事件，store 内按 upsert 合并而非整表替换
        ctx.usedUpdateTasks.value = true;
        useSessionInfoStore().applyTasksUpdated(
          event.sessionId,
          event.version,
          event.items,
          event.agentName,
        );
        break;
      }
      case "reference_found":
        useSessionInfoStore().addReference(event.sessionId, event.reference);
        break;
      case "reply_suggestion":
        // 建议回复只是输入框占位提示：不改消息、不改运行态、不写 statusText；
        // 后台会话在 handleBackgroundEvent 里已丢弃
        ctx.replySuggestion(event.sessionId, event.roundId, event.text);
        break;
    }
  }

  /** 审批当前挂起的工具调用（拒绝 = approve(false)） */
  async function approve(approved: boolean, always = false): Promise<void> {
    const zen = window.vela;
    const approval = ctx.pendingApproval.value;
    if (!zen || !approval) {
      return;
    }
    const decision: ToolApprovalDecision = {
      approvalId: approval.approvalId,
      approved,
      ...(always ? { always } : {}),
    };
    await zen.agent.resolveApproval(ctx.sessionId.value, decision);
  }

  /**
   * 暂存一个回答：同一来源还有其它待答题时先记在本地（可返回修改），
   * 等该来源全部答完再统一提交；该来源只剩这一题时立即提交。
   * 来源彼此独立——不能因为别的子 Agent 还有题没答，就把这一题也扣住。
   */
  async function answerAsk(askId: string, answer: string): Promise<void> {
    const trimmed = answer.trim();
    if (!askId || !trimmed) {
      return;
    }
    const current = ctx.pendingAsks.value.find((item) => item.askId === askId);
    if (!current || sending.has(askId)) return;
    ctx.askAnswers.value = { ...ctx.askAnswers.value, [askId]: trimmed };
    const sourceKey = askSourceKey(current);
    const siblings = ctx.pendingAsks.value.filter(
      (item) => item.askId !== askId && askSourceKey(item) === sourceKey,
    );
    if (siblings.length === 0) {
      await submitAsk(askId, trimmed);
    }
  }

  /**
   * 提交已暂存的回答。传 sourceKey 时只提交该来源（「提交全部回答」按来源分批），
   * 不传则提交全部已暂存回答。
   */
  async function submitAskAnswers(sourceKey?: string): Promise<void> {
    const sessionId = ctx.sessionId.value;
    const pending = ctx.pendingAsks.value.filter(
      (ask) => sourceKey === undefined || askSourceKey(ask) === sourceKey,
    );
    for (const ask of pending) {
      if (ctx.sessionId.value !== sessionId) return;
      const answer = ctx.askAnswers.value[ask.askId];
      if (answer) {
        await submitAsk(ask.askId, answer);
      }
    }
  }

  function clearQuestion(id: string, askId: string) {
    const active = id === ctx.sessionId.value;
    const questions = active ? ctx.pendingAsks.value : ctx.stashedAsks.get(id);
    const answers = active ? ctx.askAnswers.value : ctx.stashedAnswers.get(id);
    const remaining = questions?.filter(item => item.askId !== askId);
    if (remaining) {
      if (active) ctx.pendingAsks.value = remaining;
      else ctx.stashedAsks.set(id, remaining);
    }
    if (answers) delete answers[askId];
  }

  const sending = new Set<string>();
  /** 确认送达后再收起，失败保留原题和输入。切换会话后只更新原会话。 */
  async function submitAsk(askId: string, answer: string): Promise<void> {
    const zen = window.vela;
    const trimmed = answer.trim();
    if (!askId || !trimmed) {
      return;
    }
    if (sending.has(askId) || !ctx.pendingAsks.value.some(item => item.askId === askId)) return;
    const sessionId = ctx.sessionId.value;
    sending.add(askId);
    try {
      if (!zen?.agent?.resolveAsk) throw new Error(i18n.global.t("chat.ask.deliveryFailed"));
      const result = await zen.agent.resolveAsk(sessionId, { askId, answer: trimmed });
      if (!result.ok) throw new Error(result.error ?? i18n.global.t("chat.ask.deliveryFailed"));
      clearQuestion(sessionId, askId);
    } catch (error) {
      if (ctx.sessionId.value === sessionId) {
        ctx.statusText.value = error instanceof Error ? error.message : String(error);
      }
      throw error;
    } finally {
      sending.delete(askId);
    }
  }

  function dismissApproval(): void {
    ctx.pendingApproval.value = null;
    ctx.statusText.value = i18n.global.t("app.chat.approvalDismissed");
  }

  /**
   * 切回后台已正常收尾的会话时消费该标记：true 表示该会话的 run 是在后台
   * 正常结束（stop/max_steps）的，其插入队列还没续发，需要补一次调度。
   * 无论是否派发都清掉标记，避免残留到下一次打开。
   */
  function consumeBackgroundDispatch(id: string): boolean {
    const dispatch = backgroundDispatchable.has(id);
    backgroundDispatchable.delete(id);
    return dispatch;
  }

  return {
    handleStreamEvent,
    approve,
    answerAsk,
    submitAsk,
    submitAskAnswers,
    dismissApproval,
    consumeBackgroundDispatch,
  };
}
