import type { AskUserQuestionEvent } from "./agent-settings";

export type ToolRisk = "read" | "write" | "exec" | "network";

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: ToolRisk;
}

/** 独占资源种类（写 / 终端 / 浏览器互斥），等锁状态透出用 */
export type ExclusiveLockLabel = "write" | "terminal" | "browser";

export interface ToolProgressEvent {
  toolCallId: string;
  toolName: string;
  message: string;
  percent?: number;
  /** 运行中输出尾部（发送侧限量保留），供「进程」节实时刷新 */
  outputTail?: string;
  /**
   * 正在等这类独占资源锁（「排队」而非「在跑」）；缺省表示已拿到锁或无需排队。
   * 等待期间 message 形如 `waiting-lock:terminal`，拿到锁后该字段消失。
   */
  waitingLock?: ExclusiveLockLabel;
}

/** 运行级状态，事件流之外的粗粒度快照（UI 状态机与 main 侧一致）。 */
export type AgentRunStatus =
  | "idle"
  | "thinking"
  | "answering"
  | "tool-running"
  | "awaiting-approval"
  | "paused"
  | "error";

export type AgentDoneReason = "stop" | "cancelled" | "error" | "max_steps";

/** 工具调用生命周期在事件流中的展开状态。 */
export type ToolCallState =
  | "input-streaming"
  | "running"
  | "awaiting-approval"
  | "ok"
  | "error"
  | "denied"
  | "cancelled"
  | "interrupted";

export interface ToolApprovalRequestEvent {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  /** 传给工具的入参（已解析），供审批 UI 展示。 */
  input: unknown;
  reason?: string;
  risk?: ToolRisk;
}

export interface ToolApprovalDecision {
  approvalId: string;
  approved: boolean;
  reason?: string;
  /** 本会话内对该工具全部放行（避免同类调用逐次确认） */
  always?: boolean;
}

/** 任务清单条目 */
export interface TaskItem {
  id: string;
  label: string;
  done: boolean;
  /** 多 Agent：该条目由哪个子 Agent 维护（子会话侧信道事件携带，主 Agent 无） */
  agentName?: string;
}

/** 一次会话中的一版任务清单（v1 / v2 …） */
export interface TaskListVersion {
  id: string;
  version: number;
  items: TaskItem[];
  createdAt: number;
}

/** 会话参考条目来源：用户上传 / Agent 触碰的项目文件 / 网络搜索 */
export type ReferenceSource = "user" | "project" | "web";

/** websearch 命中的参考链接 */
export interface ReferenceItem {
  id: string;
  title: string;
  url: string;
  snippet?: string;
  source?: ReferenceSource;
  /** 多 Agent：产生该参考的子 Agent 名（子会话侧信道事件携带，主 Agent 无） */
  agent?: string;
}

/** 支持配置 API Key 的网络搜索供应商（未配置 Key 时走 DuckDuckGo/Bing 免登录抓取） */
export type WebSearchApiProviderId = "tavily" | "bocha" | "serper";

/** 单个搜索供应商的配置状态（masked 为脱敏预览，仅用于设置页展示） */
export interface WebSearchProviderStatus {
  configured: boolean;
  masked?: string;
}

export type WebSearchStatus = Record<WebSearchApiProviderId, WebSearchProviderStatus>;

/**
 * 某个阶段实际使用的模型：主进程选模后的结果（真正传给请求的那份），
 * 供渲染层标注「这一段由哪个模型跑的」，不由前端按配置推断。
 */
export interface PhaseModelInfo {
  providerId: string;
  modelId: string;
  /** 展示名：模型名，取不到时退回供应商名 */
  label: string;
  /** 来源：会话阶段覆盖 / 全局阶段默认 / 会话或请求模型回落 */
  source?: "override" | "default" | "fallback";
}

type AgentStreamEventBody =
  /** run 开始：渲染层据此锁定本轮 run，之后其它 run 的输出一律忽略 */
  | { type: "run_start"; sessionId: string }
  /** 插入阶段结束：resumed=false 表示原 run 没有恢复（取消/失败），渲染层必须解除插入锁定 */
  | { type: "insert_ended"; sessionId: string; resumed: boolean }
  | { type: "delta"; sessionId: string; text: string }
  | { type: "reasoning_delta"; sessionId: string; text: string }
  | { type: "reasoning_end"; sessionId: string; durationMs: number }
  | {
      type: "tool_input_start";
      sessionId: string;
      toolCallId: string;
      toolName: string;
    }
  | {
      type: "tool_start";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      args: unknown;
    }
  | { type: "tool_progress"; sessionId: string; event: ToolProgressEvent }
  | {
      type: "tool_end";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      ok: boolean;
      /** 与 ToolCallState 对齐：含 cancelled/interrupted，避免事件协议与运行状态不一致 */
      state?: ToolCallState;
      summary: string;
      output?: unknown;
    }
  | { type: "approval_request"; sessionId: string; request: ToolApprovalRequestEvent }
  | {
      type: "approval_resolved";
      sessionId: string;
      approvalId: string;
      toolCallId: string;
      approved: boolean;
    }
  | { type: "ask_user"; sessionId: string; question: AskUserQuestionEvent }
  | {
      type: "ask_resolved";
      sessionId: string;
      askId: string;
      toolCallId: string;
      answer: string;
    }
  | { type: "status"; sessionId: string; status: AgentRunStatus }
  | { type: "step_start"; sessionId: string; step: number }
  | {
      type: "usage";
      sessionId: string;
      agentId?: string;
      providerId?: string;
      modelId?: string;
      inputTokens: number;
      outputTokens: number;
      /** 缓存命中的输入 tokens（Anthropic cacheRead / OpenAI cached）：供应商不支持时缺省 */
      cachedInputTokens?: number;
      /**
       * 辅助请求来源（上下文摘要 / 工具入参修复）；缺省表示主对话的一步。
       * 带来源的用量只计入累计与账本，不代表当前上下文占用，不得覆盖「上次请求」类显示。
       */
      source?: "summary" | "repair";
    }
  /**
   * 两阶段管线：进入某个阶段（plan 规划 / act 执行）。
   * 渲染层据此断开回复气泡，让执行段不并进规划段的回复里。
   */
  | {
      type: "phase_start";
      sessionId: string;
      phase: "plan" | "act";
      autoRoute?: import("./agent-framework").PlanRouteDecision & { messageId: string };
      /** 该阶段实际使用的模型（主进程选模结果，非渲染层推断）；旧事件缺省 */
      model?: PhaseModelInfo;
    }
  /**
   * 自动两阶段：plan 模型预生成的计划（已落库为一条 assistant 消息）。
   * 随后的主 run 由 act 模型带着这份计划执行。
   */
  | {
      type: "plan_draft";
      sessionId: string;
      messageId: string;
      text: string;
      modelId: string;
    }
  | {
      type: "tasks_updated";
      sessionId: string;
      version: number;
      items: TaskItem[];
      /** 多 Agent：子会话侧信道事件挂到父会话时携带，UI 按 upsert 合并而非整表替换 */
      agentName?: string;
    }
  | { type: "reference_found"; sessionId: string; reference: ReferenceItem }
  | {
      type: "agent_tree";
      sessionId: string;
      agents: import("./multi-agent").AgentNodeState[];
      concurrency: { limit: number; running: number };
    }
  | {
      type: "agent_status";
      sessionId: string;
      agent: import("./multi-agent").AgentNodeState;
      concurrency: { limit: number; running: number };
    }
  /**
   * 建议回复：本轮成功结束（done + stop）后异步生成的一条「下一步」提示。
   * 只是输入框的占位提示，不是草稿；roundId 校验由渲染层按会话最近一轮比对，
   * 迟到或跨轮的一律丢弃。飞书网关会收到该事件但不消费。
   */
  | { type: "reply_suggestion"; sessionId: string; roundId: string; text: string }
  | { type: "done"; sessionId: string; reason: AgentDoneReason; phase?: "insert" }
  | { type: "error"; sessionId: string; message: string }
  /**
   * 上下文超限自动恢复：provider 返回超限错误后，agent-core 确定性裁剪历史并重试一次。
   * phase=retrying 表示已裁剪（droppedMessages>0）并重发；phase=failed 表示重试仍失败或
   * 无可裁剪内容（单条超大 prompt），随后紧跟 error + done(error) 终态。
   */
  | {
      type: "context_overflow";
      sessionId: string;
      phase: "retrying" | "failed";
      droppedMessages: number;
      detail: string;
    }
  /**
   * 主动上下文压缩（步间）：run 内真实 usage 逼近窗口阈值时，agent-core 用 LLM
   * 结构化摘要替换早期历史（摘要失败回退确定性裁剪）。与 context_overflow
   * （超限报错后的恢复）互补：一个防患于未然，一个兜底已发生。
   * mode="tool-results" 是更早的廉价一档：只把较早的大块工具输出换成占位，
   * 不丢消息、不调用模型；此时 droppedMessages 表示被清理的工具结果条数。
   */
  | {
      type: "context_compacted";
      sessionId: string;
      mode: "llm" | "deterministic" | "tool-results";
      droppedMessages: number;
      summaryChars: number;
    }
  /**
   * 插入执行开始：原 run 已暂停（checkpoint 保留），随后的事件流属于插入 run。
   * 渲染层据此切到「插入 run 进行中」语义，插入 run 的 done（phase=insert）
   * 不应被当作整个会话结束。
   */
  | { type: "insert_started"; sessionId: string; text: string; steer?: boolean }
  /** 已结束的主会话手动重试子 Agent：后续输出属于新的助手回复 */
  | { type: "sub_agent_retry_started"; sessionId: string }
  /** 插入 run 结束后原 run 从 checkpoint 恢复：渲染层回到正常 running 语义 */
  | { type: "original_resumed"; sessionId: string };

/**
 * 事件携带的 run 标识：渲染层据此丢弃上一轮迟到的输出，
 * 避免旧回复被追加到新问询下。旧主进程不带该字段，保持向后兼容。
 */
export type AgentStreamEvent = AgentStreamEventBody & { runId?: string };
