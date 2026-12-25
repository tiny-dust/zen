import type { AgentFrameworkId } from "./agent-framework";
import type { TaskToolClass } from "./task";
import type { CliRuntimeId } from "./cli-runtime";
import type { ReasoningEffort } from "./model";
import type {
  AgentDoneReason,
  AgentRunStatus,
  AgentStreamEvent,
  ExclusiveLockLabel,
  ToolCallState,
} from "./agent-events";

export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface ChatRunSummary {
  reason?: AgentDoneReason;
  status?: AgentRunStatus;
  error?: string;
  step?: number;
  usage?: {
    inputTokens: number;
    outputTokens: number;
  };
  startedAt?: number;
  endedAt?: number;
}

export interface ChatMessage {
  id: string;
  role: MessageRole;
  content: string;
  createdAt: number;
  reasoning?: string;
  reasoningMs?: number;
  toolCallId?: string;
  meta?: Record<string, unknown>;
  /** 按时间顺序的消息分段（思考 / 正文 / 工具调用），持久化在 meta_json.parts */
  parts?: ChatMessagePart[];
}

/** 子 Agent 的问询没有对应的主会话工具分段。只将展示所需的问答随本轮保存。 */
export interface ChatQuestion {
  askId: string;
  toolCallId: string;
  question: string;
  agentName?: string;
  answer?: string;
  partIndex: number;
}

export function getMessageQuestions(message: ChatMessage): ChatQuestion[] {
  const records = message.meta?.askHistory;
  if (!Array.isArray(records)) return [];
  return records.filter((item): item is ChatQuestion => item != null &&
    typeof item.askId === "string" && typeof item.toolCallId === "string" &&
    typeof item.question === "string" && Number.isInteger(item.partIndex) && item.partIndex >= 0 &&
    (item.agentName === undefined || typeof item.agentName === "string") &&
    (item.answer === undefined || typeof item.answer === "string"));
}

/** 消息分段：思考块与正文按流式到达顺序交错，工具调用以行为呈现 */
export type ChatMessagePart =
  | { type: "reasoning"; text: string; ms?: number; done?: boolean }
  | { type: "text"; text: string; done?: boolean }
  | {
      type: "tool";
      toolCallId: string;
      toolName: string;
      state: ToolCallState;
      /** 工具入参（供文件名/命令提取与展示） */
      args?: unknown;
      /** 进行中的动作描述（tool_progress 更新） */
      message?: string;
      /** 进度事件提供的百分比（0–100） */
      percent?: number;
      /** 正在等这类独占资源锁（排队中）；拿到锁或结束时清除 */
      waitingLock?: ExclusiveLockLabel;
      /** 结束后的结果摘要 */
      summary?: string;
      /** 错误或拒绝原因 */
      error?: string;
      output?: unknown;
    };

/** 把流式事件按顺序累积为消息分段（main 落库与 UI 渲染共用）。 */
function findLastPart(
  parts: ChatMessagePart[],
  predicate: (part: ChatMessagePart) => boolean,
): ChatMessagePart | undefined {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part && predicate(part)) {
      return part;
    }
  }
  return undefined;
}

export function applyStreamToParts(
  parts: ChatMessagePart[],
  event: Extract<AgentStreamEvent, { type: "delta" | "reasoning_delta" | "reasoning_end" | "tool_input_start" | "tool_start" | "tool_progress" | "tool_end" }>,
): void {
  const tail = parts[parts.length - 1];
  if (event.type === "delta" || event.type === "reasoning_delta") {
    const type = event.type === "delta" ? "text" : "reasoning";
    if (tail?.type === type && tail.done !== true) {
      tail.text += event.text;
      tail.done = false;
    } else {
      parts.push({ type, text: event.text, done: false });
    }
    return;
  }
  if (event.type === "reasoning_end") {
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const part = parts[i];
      if (part?.type === "reasoning" && part.done !== true) {
        part.ms = event.durationMs;
        part.done = true;
        break;
      }
    }
    return;
  }
  if (event.type === "tool_input_start" || event.type === "tool_start") {
    const inputStreaming = event.type === "tool_input_start";
    const existing = findLastPart(parts, (part) => part.type === "tool" && part.toolCallId === event.toolCallId);
    if (existing?.type === "tool") {
      if (existing.state !== "denied") existing.state = inputStreaming ? "input-streaming" : "running";
      existing.message = inputStreaming ? "准备工具参数" : "正在调用工具";
      if (!inputStreaming) existing.args = event.args;
    } else {
      parts.push({
        type: "tool",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        state: inputStreaming ? "input-streaming" : "running",
        ...(inputStreaming ? {} : { args: event.args }),
        message: inputStreaming ? "准备工具参数" : "正在调用工具",
      });
    }
    return;
  }
  if (event.type === "tool_progress") {
    const part = findLastPart(parts, (item) => item.type === "tool" && item.toolCallId === event.event.toolCallId);
    if (part?.type === "tool" && !["denied", "cancelled", "interrupted", "ok", "error"].includes(part.state)) {
      part.state = "running";
      part.message = event.event.message;
      part.percent = Number.isFinite(event.event.percent) ? Math.max(0, Math.min(100, event.event.percent as number)) : undefined;
      // 等锁标记随进度事件整体覆盖：拿到锁后事件不带该字段，标记随之消失
      part.waitingLock = event.event.waitingLock;
    }
    return;
  }
  const part = findLastPart(parts, (item) => item.type === "tool" && item.toolCallId === event.toolCallId);
  if (part?.type === "tool") {
    if (part.state === "denied" && event.state !== "denied") return;
    part.state = event.state ?? (event.ok ? "ok" : "error");
    part.summary = event.summary;
    part.error = part.state === "denied" || !event.ok ? event.summary : undefined;
    part.output = event.output;
    // 结束就是结束了：等锁标记不应留在终态上（超时/取消也会走到这里）
    part.waitingLock = undefined;
  } else {
    parts.push({ type: "tool", toolCallId: event.toolCallId, toolName: event.toolName, state: event.state ?? (event.ok ? "ok" : "error"), summary: event.summary, output: event.output, error: !event.ok ? event.summary : undefined });
  }
}

function isChatRunSummary(value: unknown): value is ChatRunSummary {
  return typeof value === "object" && value !== null && ("reason" in value || "status" in value || "error" in value || "step" in value || "usage" in value || "startedAt" in value || "endedAt" in value);
}

export function getMessageRun(message: ChatMessage): ChatRunSummary | undefined {
  return isChatRunSummary(message.meta?.run) ? (message.meta?.run as ChatRunSummary) : undefined;
}

/** 落库：parts 并入 meta_json，避免改表结构 */
export function encodeChatMessageMeta(
  message: Pick<ChatMessage, "meta" | "parts">,
): Record<string, unknown> | undefined {
  const parts = message.parts?.length ? message.parts : undefined;
  if (!parts) {
    return message.meta;
  }
  return { ...message.meta, parts };
}

/** 读库：meta_json.parts 提升回顶层；run 等留在 meta */
export function decodeChatMessageMeta(metaJson: string | null | undefined): Pick<ChatMessage, "meta" | "parts"> {
  if (!metaJson) {
    return {};
  }
  let meta = JSON.parse(metaJson) as Record<string, unknown>;
  let parts: ChatMessagePart[] | undefined;
  if (meta && Array.isArray(meta.parts)) {
    parts = meta.parts as ChatMessagePart[];
    const { parts: _parts, ...rest } = meta;
    meta = rest;
  }
  return {
    ...(parts?.length ? { parts } : {}),
    ...(meta && Object.keys(meta).length ? { meta } : {}),
  };
}

/** 历史快照跨 IPC 时保留原始 JSON，避免主进程、preload 与页面重复复制工具对象树。 */
export type HistoryMessage = Omit<ChatMessage, "parts" | "meta"> & { metaJson: string | null };

export function unpackHistoryMessage({ metaJson, ...message }: HistoryMessage): ChatMessage {
  return { ...message, ...decodeChatMessageMeta(metaJson) };
}

/** 空正文但有 run summary 时也要落库 */
export function shouldPersistAssistantMessage(message: ChatMessage): boolean {
  return Boolean(message.content || message.reasoning || message.parts?.length || getMessageRun(message) || getMessageQuestions(message).length);
}

/** 从历史消息恢复最后一条 assistant 的 run summary */
export function restoreRunSummaryFromMessages(messages: ChatMessage[]): ChatRunSummary | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "assistant") {
      return getMessageRun(message) ?? null;
    }
  }
  return null;
}

export function applyStreamToMessage(message: ChatMessage, event: AgentStreamEvent, now = Date.now()): void {
  const run = { ...(getMessageRun(message) ?? {}) };
  if (
    event.type === "delta" ||
    event.type === "reasoning_delta" ||
    event.type === "reasoning_end" ||
    event.type === "tool_input_start" ||
    event.type === "tool_start" ||
    event.type === "tool_progress" ||
    event.type === "tool_end"
  ) {
    applyStreamToParts((message.parts ??= []), event);
    if (event.type === "delta") message.content += event.text;
    if (event.type === "reasoning_delta") message.reasoning = `${message.reasoning ?? ""}${event.text}`;
    if (event.type === "reasoning_end") message.reasoningMs = event.durationMs;
  } else if (event.type === "ask_user") {
    const history = getMessageQuestions(message);
    const { askId, toolCallId, question, agentName } = event.question;
    if (history.some(item => item.askId === askId)) return;
    const tail = message.parts?.at(-1);
    // 问询到达时切开正在输出的正文，让后续增量留在问答之后。
    if (tail?.type === "text") tail.done = true;
    history.push({ askId, toolCallId, question, agentName, partIndex: message.parts?.length ?? 0 });
    message.meta = { ...message.meta, askHistory: history };
  } else if (event.type === "ask_resolved") {
    const history = getMessageQuestions(message);
    const index = history.findIndex(item => item.askId === event.askId && item.toolCallId === event.toolCallId);
    const record = history[index];
    if (!record || record.answer !== undefined) return;
    history[index] = { ...record, answer: event.answer };
    message.meta = { ...message.meta, askHistory: history };
  } else if (event.type === "status") {
    run.status = event.status;
  } else if (event.type === "approval_request") {
    const part = message.parts
      ? findLastPart(message.parts, (item) => item.type === "tool" && item.toolCallId === event.request.toolCallId)
      : undefined;
    if (part?.type === "tool" && !["ok", "error", "denied", "cancelled", "interrupted"].includes(part.state)) {
      part.state = "awaiting-approval";
      part.message = "等待审批";
    }
    run.status = "awaiting-approval";
  } else if (event.type === "approval_resolved") {
    const part = message.parts
      ? findLastPart(message.parts, (item) => item.type === "tool" && item.toolCallId === event.toolCallId)
      : undefined;
    if (part?.type === "tool") {
      if (event.approved) {
        // 批准不是完成：等真实 tool_end
        if (part.state === "awaiting-approval" || part.state === "input-streaming") {
          part.state = "running";
          part.message = "已批准，等待执行";
        }
      } else {
        part.state = "denied";
        part.summary = "已拒绝执行";
        part.error = part.error || "用户拒绝了这次工具调用";
      }
    }
  } else if (event.type === "step_start") {
    run.step = event.step;
    run.startedAt ??= now;
  } else if (event.type === "usage") {
    // 辅助请求（摘要/修复）的用量不是本条回复的用量，不覆盖
    if (!event.source && !event.agentId) {
      run.usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens };
    }
  } else if (event.type === "error") {
    // 错误优先：后续 done 不得降级为 stop
    run.reason = "error";
    run.error = event.message;
    run.status = "error";
  } else if (event.type === "done") {
    if (run.reason !== "error") run.reason = event.reason;
    run.endedAt = now;
    run.status = run.reason === "error" ? "error" : "idle";
    if (run.reason === "error" && !run.error) {
      run.error = run.error || undefined;
    }
  }
  if (event.type === "done" || event.type === "error") {
    const cancelled = event.type === "done" && event.reason === "cancelled";
    for (const part of message.parts ?? []) {
      if (part.type !== "tool") {
        part.done = true;
        continue;
      }
      if (["input-streaming", "running", "awaiting-approval"].includes(part.state)) {
        part.state = cancelled ? "cancelled" : "interrupted";
        part.message = cancelled ? "已取消" : "已中断";
        part.error = part.error || (cancelled ? "运行已取消，工具未完成" : "运行中断，工具未完成");
      }
    }
  }
  if (Object.keys(run).length) {
    // delta 等高频事件里 run 往往只是原样拷贝；值没变就不重写 meta，
    // 避免渲染层按 meta 追踪的派发计算（分组/汇总）每次都全量重跑
    const current = getMessageRun(message);
    const unchanged =
      current != null &&
      current.reason === run.reason &&
      current.status === run.status &&
      current.error === run.error &&
      current.step === run.step &&
      current.usage?.inputTokens === run.usage?.inputTokens &&
      current.usage?.outputTokens === run.usage?.outputTokens &&
      current.startedAt === run.startedAt &&
      current.endedAt === run.endedAt;
    if (!unchanged) {
      message.meta = { ...(message.meta ?? {}), run };
    }
  }
}

/** 消息流中工具调用卡片的 meta 形状（role=tool） */
export interface ToolCallMessageMeta {
  toolName: string;
  ok: boolean;
  summary?: string;
  output?: unknown;
  args?: unknown;
  state?: ToolCallState;
  message?: string;
  percent?: number;
}

export interface ChatTurn {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface AttachmentRef {
  name: string;
  path: string;
}

export interface AgentRunRequest {
  framework?: AgentFrameworkId;
  /** 已排队的单次请求不可重新解析为后来选择的模型。 */
  fixedModel?: boolean;
  /** Only trusted task dispatch may populate this, never the renderer. */
  taskScope?: { tools: TaskToolClass[]; paths: string[] };
  sessionId: string;
  userMessage: string;
  workspaceRoot: string;
  /** 后台自动目标续跑：主进程禁用可触及当前桌面的能力。 */
  background?: boolean;
  /** 会话归属的工作区；main 据此落库并解析 agent 的工作目录（不信任 renderer 传路径） */
  workspaceId?: string;
  model?: string;
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
  /** 显式请求 Codex Fast；其他账号协议不适用。 */
  fastMode?: boolean;
  attachments?: AttachmentRef[];
  history?: ChatTurn[];
  /**
   * 气泡展示版消息（原始正文 + meta）：main 落库用它，userMessage 仍是展开后给 Agent 的文本。
   * id 由渲染层生成并回传，落库后与本地乐观气泡同 id——切回运行中会话时
   * 数据库前缀与后台缓冲按 id 合并去重，不会出现同一条发送显示两次。
   */
  display?: { id?: string; content: string; meta?: Record<string, unknown> };
  /** 计划模式批准：main 侧识别后把会话切回 interactive 再继续执行 */
  approvePlan?: boolean;
  /**
   * 自动两阶段开关（缺省开启）：配置了独立计划模型时，主进程先用计划模型
   * 产出一份计划再交给执行模型落地。显式 false 关闭。
   */
  autoPlan?: boolean;
  /** Opt-in chat Auto. These constraints can narrow but never widen the host's choices. */
  planRouting?: { nativeOnly?: boolean; team?: boolean };
  /** 本轮用外部 CLI 执行；缺省走 API 模型。不支持的能力（审批/工具事件）由 main 明确拒绝或降级 */
  runtimeCli?: CliRuntimeId;
  /**
   * 专家模式（会话级，本轮生效）：主 Agent 负责拆解与验收，按任务领域把开发工作交给
   * 已启用的专家子 Agent；关闭时不注入专家清单，子任务走通用流程。
   */
  expertMode?: boolean;
  /** 本轮允许 Agent 创建会话团队与发起讨论；缺省关闭。 */
  collaborationEnabled?: boolean;
}
