import type {
  AgentNodeState,
  AgentStreamEvent,
  AgentTranscriptEntry,
  AgentTreeSnapshot,
  ExpertProfile,
  SubAgentStatus,
} from "@zen/shared";
import { tool } from "ai";
import type { ToolSet } from "ai";
import { z } from "zod";

import { ResourceLock } from "./resource-lock";
import { multiAgentInstructions, subAgentInstructions } from "./multi-agent-instructions";

/**
 * DESIGN — 多 Agent 调度 / 保活 / 超时 / 多问询
 *
 * ## 超时策略（仅心跳 / 空闲超时，无墙钟上限）
 * - 空闲超时 `subAgentIdleTimeoutMs`（默认 4 分钟）：仅在「无进展且不在合法等待」时计时。
 *   进展 = onProgress（onLog / delta / tool_start / tool_end / usage / ask 等）。
 *   合法等待 = 工具执行中（onToolRunning）/ 等待用户回答（onWaitingUser）/ 等审批。
 *   空闲到点 abort 本轮；确认旧尝试结束后才允许重试，清理未确认则失败并禁用重试。
 * - 不设按运行时长判断的墙钟上限：只要持续产出或处于合法等待，允许一直跑下去；
 *   只有真正空闲（无心跳）才超时取消。
 * - 保活：任何 onProgress 重置空闲计时；工具执行中 / waiting_user 暂停空闲计时。
 *
 * ## 多问询模型（多个 ask 并存，按 askId 独立 resolve）
 * - AgentSession.pendingAsks 为 Map<askId, PendingAsk>，支持同会话/多子 Agent 并发 ask。
 * - 子 Agent 的 ask_user 改写 sessionId 为父会话并附 agentName 上抛，UI 并行渲染多张 AskUserCard。
 * - 父会话 resolveAsk(askId) 先查自身，再递归子会话；回答一个推进一个，禁止覆盖丢卡。
 * - UI 侧 pendingAsks 数组，ask_resolved 按 askId 摘除。
 *
 * ## 状态机（SubAgentStatus）
 * waiting_deps → queued → running ⇄ waiting_user → done | error | cancelled
 * running / waiting_user 占用并发槽；waiting_user 不得显示成假「运行中」。
 *
 * ## 单个子任务取消（cancelAgent）
 * - queued / waiting_deps：直接标记 cancelled，不启动、不占并发槽；依赖它的节点按依赖失败收尾。
 * - running / waiting_user：abort 该次 attempt 的 controller（子会话据此取消并清理 ask/未完成工具），
 *   然后等 attempt 真正 settle；宽限后未停止则收敛 error「清理未完成」，解除主 Agent 等待并禁用重试。
 * - 每次尝试都有 attempt 标识：旧 attempt 的迟到回调（日志/时间线/waiting_user）不得改写新尝试。
 * - 取消期间与清理未完成前禁止 retry。
 */

/** 默认允许完整专家团同时工作；仍可按运行环境配置资源上限。 */
export const MAX_CONCURRENT_SUBAGENTS = 8;

/** 子 Agent 空闲超时：无进展且不在等用户/跑工具时超过该时长取消本轮 */
export const SUB_AGENT_IDLE_TIMEOUT_MS = 4 * 60_000;

/** @deprecated 旧固定硬超时；请用 SUB_AGENT_IDLE_TIMEOUT_MS */
export const SUB_AGENT_TIMEOUT_MS = SUB_AGENT_IDLE_TIMEOUT_MS;

const MAX_LOG_LINES = 40;
const MAX_LOG_CHARS = 2_000;
/** 终态结果（collectAgentResults 聚合用）完整保留的保险丝上限 */
const MAX_RESULT_CHARS = 50_000;
const MAX_RETRY = 2;

const TERMINAL_STATUSES = new Set<SubAgentStatus>(["done", "error", "cancelled"]);

export { ResourceLock, multiAgentInstructions, subAgentInstructions };

export interface MultiAgentDeps {
  parentSessionId: string;
  /** 父会话当前 run 的 abort signal：暂停/取消时级联中断子 Agent（可选） */
  getParentSignal?: () => AbortSignal | null;
  /** 创建并运行一个子 Agent 会话；返回最终 assistant 文本 */
  runChild: (spec: {
    agentId: string;
    name: string;
    task: string;
    signal: AbortSignal;
    onLog: (text: string) => void;
    /** 进展保活：日志 / 工具 / usage / ask 等都应调用，重置空闲计时 */
    onProgress: () => void;
    /** 工具执行中 true（期间暂停空闲计时，长命令/等锁不被误杀）；成对 start/end 用计数收敛 */
    onToolRunning: (running: boolean) => void;
    /** askUser 等待用户回答；true 时标记 waiting_user 并暂停空闲计时 */
    onWaitingUser: (waiting: boolean) => void;
    /** 人工审批与 askUser 独立；审批等待暂停空闲计时，但不伪装成用户问询。 */
    onWaitingApproval?: (waiting: boolean) => void;
    /** 子 Agent 消息流时间线（正文 / 工具 / 提问 / 错误）；调用方负责节流 */
    onTranscript?: (entries: AgentTranscriptEntry[]) => void;
    /** 派发时选中的专家（完整配置，角色指令注入子 Agent 系统提示） */
    expert?: ExpertProfile;
  }) => Promise<{ ok: boolean; text: string; error?: string }>;
  emit: (event: AgentStreamEvent) => void;
  resourceLock: ResourceLock;
  concurrencyLimit?: number;
  /** 当前会话可用专家（含停用项，spawn 时按 id/名称解析并校验 enabled） */
  experts?: () => ExpertProfile[];
  /** Team mode needs a discussion or a user-approved reason to skip it. */
  requireTeamDecision?: boolean;
  requestTeamSkipDecision?: (reason: string, toolCallId: string) => Promise<"direct" | "discuss">;
  /** 空闲超时（毫秒），缺省 SUB_AGENT_IDLE_TIMEOUT_MS */
  subAgentIdleTimeoutMs?: number;
  /** @deprecated 兼容旧字段：等价于 subAgentIdleTimeoutMs */
  subAgentTimeoutMs?: number;
  /** 单个子任务取消后等待 attempt 真正 settle 的时限（毫秒），缺省 SUB_AGENT_CANCEL_SETTLE_MS */
  cancelSettleTimeoutMs?: number;
}

/** 取消 running 子 Agent 时，等其 attempt 收尾的默认时限（超时即如实回报清理未完成） */
export const SUB_AGENT_CANCEL_SETTLE_MS = 3_000;

/** 单个子任务取消结果（上层 IPC 直接透传：ok=false 时 error 说明为什么没停住） */
export interface AgentCancelResult {
  agentId: string;
  ok: boolean;
  /** 取消请求处理后的真实状态；未找到节点时为 "unknown" */
  status: SubAgentStatus | "unknown";
  /** ok=false 时的原因（未找到 / 已结束 / 清理未确认） */
  error?: string;
}

function now(): number {
  return Date.now();
}

function truncate(text: string, limit = 400): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

const INTERRUPTED = Symbol("interrupted");

/** 与 abort 竞速：signal 中止时立即返回 INTERRUPTED，不取消被等的任务 */
async function raceAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T | typeof INTERRUPTED> {
  if (!signal) {
    return await promise;
  }
  if (signal.aborted) {
    return INTERRUPTED;
  }
  let onAbort!: () => void;
  const aborted = new Promise<typeof INTERRUPTED>((resolve) => {
    onAbort = () => resolve(INTERRUPTED);
  });
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** 在时限内等 promise settle；超时返回 false（如实回报，不假定已停止） */
async function settleWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    if (timer != null) {
      clearTimeout(timer);
    }
  }
}

/**
 * 多 Agent 协作编排器：
 * - 任务拆分（spawn）→ 依赖等待 → 有限并发执行 → 失败重试 → 结果汇总
 * - 独占资源（写/终端/浏览器）经 ResourceLock 串行化
 * - 仅心跳（空闲）超时，无墙钟上限；等待用户 / 跑工具时保活
 */
export class MultiAgentOrchestrator {
  private readonly deps: MultiAgentDeps;
  private readonly nodes = new Map<string, AgentNodeState>();
  private readonly runs = new Map<string, Promise<void>>();
  private readonly aborts = new Map<string, AbortController>();
  /** 节点 id → 派发时选中的专家（重试沿用，轨迹快照只在 node.expert） */
  private readonly expertProfiles = new Map<string, ExpertProfile>();
  /** 节点 id → 当前 attempt 标识：旧 attempt 的迟到回调据此丢弃 */
  private readonly attemptIds = new Map<string, number>();
  /** 取消中（已 abort，但 attempt 尚未确认 settle）：期间禁止重试 */
  private readonly cancelling = new Set<string>();
  private attemptSeq = 0;
  private readonly limit: number;
  private readonly idleTimeoutMs: number;
  private readonly cancelSettleTimeoutMs: number;
  private pumping = false;
  private disposed = false;
  private discussionState: "idle" | "running" | "awaiting_answers" | "completed" | "failed" = "idle";
  private readonly discussionQuestions = new Set<string>();
  private teamDecision: "undecided" | "skip-approved" | "discuss-required" = "undecided";
  private pendingTeamDecision: Promise<"direct" | "discuss"> | null = null;

  constructor(deps: MultiAgentDeps) {
    this.deps = deps;
    this.limit = Number.isSafeInteger(deps.concurrencyLimit) && deps.concurrencyLimit! > 0
      ? deps.concurrencyLimit!
      : MAX_CONCURRENT_SUBAGENTS;
    this.idleTimeoutMs =
      deps.subAgentIdleTimeoutMs ?? deps.subAgentTimeoutMs ?? SUB_AGENT_IDLE_TIMEOUT_MS;
    this.cancelSettleTimeoutMs = deps.cancelSettleTimeoutMs ?? SUB_AGENT_CANCEL_SETTLE_MS;
    deps.resourceLock.onHold = (ownerId, label) => {
      for (const agent of this.nodes.values()) {
        if (agent.status === "running" || agent.status === "waiting_user") {
          agent.busyResource = agent.id === ownerId ? (label ?? null) : null;
        } else if (agent.busyResource) {
          agent.busyResource = null;
        }
      }
      this.emitTree();
    };
  }

  /** discuss 工具的运行态闸门：已发起讨论时，实施任务须等有效结论。 */
  setDiscussionState(
    state: "idle" | "running" | "awaiting_answers" | "completed" | "failed",
    openQuestions: string[] = [],
  ): void {
    this.discussionState = state;
    this.discussionQuestions.clear();
    for (const question of openQuestions) this.discussionQuestions.add(question.trim());
  }

  /** A new user request must make its own team decision; existing agent nodes remain available for review. */
  beginUserTurn(): void {
    if (this.pendingTeamDecision) throw new Error("上一轮团队讨论决策仍在等待用户回答");
    this.discussionState = "idle";
    this.discussionQuestions.clear();
    this.teamDecision = "undecided";
  }

  answerDiscussionQuestion(question: string, fallbackQuestion?: string): { matched: boolean; pending: string[] } {
    if (this.discussionState !== "awaiting_answers") return { matched: true, pending: [] };
    const normalize = (value: string) => value.replace(/[\s？?。！!，,：:；;]/g, "").trim();
    const candidates = [question, fallbackQuestion ?? ""].map(normalize).filter(Boolean);
    const match = [...this.discussionQuestions].find((item) => candidates.includes(normalize(item)));
    if (match) this.discussionQuestions.delete(match);
    if (this.discussionQuestions.size === 0) this.discussionState = "completed";
    return { matched: Boolean(match), pending: [...this.discussionQuestions] };
  }

  private async decideBeforeDelegation(reason: string | undefined, toolCallId: string): Promise<"direct" | "discuss" | "need-reason" | "blocked"> {
    if (!this.deps.requireTeamDecision || this.discussionState === "completed") return "direct";
    if (this.discussionState !== "idle") return "blocked";
    if (this.teamDecision === "skip-approved") return "direct";
    if (this.teamDecision === "discuss-required") return "discuss";
    if (this.pendingTeamDecision) return this.pendingTeamDecision;
    const explanation = reason?.trim();
    if (!explanation) return "need-reason";
    const request = this.deps.requestTeamSkipDecision;
    if (!request) throw new Error("团队讨论跳过问询不可用，无法派发专家");
    const pending = Promise.resolve().then(() => request(explanation, toolCallId)).then((choice) => {
      this.teamDecision = choice === "direct" ? "skip-approved" : "discuss-required";
      return choice;
    });
    this.pendingTeamDecision = pending;
    try { return await pending; }
    finally { if (this.pendingTeamDecision === pending) this.pendingTeamDecision = null; }
  }

  /** 占用并发槽：running 与 waiting_user 都算 */
  private get runningCount(): number {
    let n = 0;
    for (const node of this.nodes.values()) {
      if (node.status === "running" || node.status === "waiting_user") {
        n += 1;
      }
    }
    return n;
  }

  private concurrency() {
    return { limit: this.limit, running: this.runningCount };
  }

  snapshot(): AgentTreeSnapshot {
    return {
      sessionId: this.deps.parentSessionId,
      agents: [...this.nodes.values()].map((node) => ({
        ...node,
        log: [...node.log],
        transcript: node.transcript?.map((entry) => ({ ...entry })),
        dependsOn: [...node.dependsOn],
      })),
      concurrency: this.concurrency(),
    };
  }

  private emitTree(): void {
    this.deps.emit({
      type: "agent_tree",
      sessionId: this.deps.parentSessionId,
      agents: this.snapshot().agents,
      concurrency: this.concurrency(),
    });
  }

  private emitStatus(agent: AgentNodeState): void {
    this.deps.emit({
      type: "agent_status",
      sessionId: this.deps.parentSessionId,
      agent: {
        ...agent,
        log: [...agent.log],
        transcript: agent.transcript?.map((entry) => ({ ...entry })),
        dependsOn: [...agent.dependsOn],
      },
      concurrency: this.concurrency(),
    });
  }

  private appendLog(agent: AgentNodeState, text: string): void {
    agent.log.push({ t: now(), text: truncate(text, MAX_LOG_CHARS) });
    if (agent.log.length > MAX_LOG_LINES) {
      agent.log.splice(0, agent.log.length - MAX_LOG_LINES);
    }
  }

  spawn(input: {
    name: string;
    task: string;
    dependsOn?: string[];
    stage?: "analysis" | "development" | "testing" | "fix";
    maxAttempts?: number;
    /** 已解析好的专家（工具层校验通过后才传；spawn 本身不再查配置） */
    expert?: ExpertProfile;
  }): AgentNodeState {
    if (this.deps.requireTeamDecision) {
      if (this.discussionState === "idle" && this.teamDecision !== "skip-approved")
        throw new Error("团队模式需要先讨论，或说明跳过原因并取得用户同意");
      if (this.discussionState === "running" || this.discussionState === "awaiting_answers" || this.discussionState === "failed")
        throw new Error("团队讨论尚无可执行结论，不能派发专家");
    }
    // Once a team discussion starts, an omitted phase is implementation by default.
    // This keeps older spawnAgent calls from bypassing the discussion decision gate.
    const stage = input.stage ?? (this.discussionState !== "idle" ? "development" : undefined);
    if ((stage === "development" || stage === "fix") &&
      (this.discussionState === "running" || this.discussionState === "failed" ||
        this.discussionState === "awaiting_answers")) {
      throw new Error(this.discussionState === "running"
        ? "团队讨论仍在进行，得到结论后才能派发开发任务"
        : this.discussionState === "awaiting_answers"
          ? `团队讨论还有 ${this.discussionQuestions.size} 个待确认问题，请逐项用 askUser 提问并设置 discussionQuestion 为原问题全文`
          : "团队讨论未得到有效结论，请先重新讨论或确认待定问题");
    }
    const teamNodes = [...this.nodes.values()];
    if (input.stage === "development" || input.stage === "fix") {
      if (teamNodes.some((node) => node.stage === "testing" &&
        (node.status === "queued" || node.status === "waiting_deps" || node.status === "running" || node.status === "waiting_user"))) {
        throw new Error("测试任务已开始或在等待，请先等测试结束再派发修复任务");
      }
    }
    if (input.stage === "testing") {
      const development = teamNodes.filter((node) => node.stage === "development" || node.stage === "fix");
      if (development.length === 0) throw new Error("测试任务需要先派发开发任务");
      let latestFailure = -1;
      development.forEach((node, index) => {
        if (node.status === "error" || node.status === "cancelled") latestFailure = index;
      });
      const repaired = development.some((node, index) => index > latestFailure &&
        node.stage === "fix" && node.status === "done");
      if (latestFailure >= 0 && !repaired) throw new Error("开发任务失败或已取消，请先修复并成功完成，再派发测试任务");
    }
    const id = `sub-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    // 测试必须等当前开发/修复任务结束。显式依赖仍保留，便于后续复验指定修复任务。
    const developmentIds = stage === "testing"
      ? [...this.nodes.values()].filter((node) =>
        (node.stage === "development" || node.stage === "fix") &&
        (node.status === "queued" || node.status === "waiting_deps" || node.status === "running" || node.status === "waiting_user"),
      ).map((node) => node.id)
      : [];
    const dependsOn = [...new Set([...(input.dependsOn ?? []), ...developmentIds])]
      .filter((dep) => this.nodes.has(dep));
    // 专家指定的模型记入节点展示，不限同供应商（跨供应商实际是否生效看派发日志）
    const expertModelId = input.expert?.model?.modelId;
    const agent: AgentNodeState = {
      id,
      sessionId: this.deps.parentSessionId,
      parentId: null,
      name: input.name.trim() || `子任务 ${this.nodes.size + 1}`,
      task: input.task.trim(),
      ...(stage ? { stage } : {}),
      status: dependsOn.length ? "waiting_deps" : "queued",
      dependsOn,
      attempts: 0,
      maxAttempts: Math.min(Math.max(input.maxAttempts ?? 1, 1), MAX_RETRY + 1),
      log: [],
      busyResource: null,
      waitingUser: false,
      ...(input.expert
        ? {
            expert: {
              id: input.expert.id,
              name: input.expert.name,
              ...(expertModelId ? { model: expertModelId } : {}),
            },
          }
        : {}),
    };
    if (input.expert) {
      this.expertProfiles.set(id, input.expert);
      this.appendLog(agent, `使用专家：${input.expert.name}`);
    }
    this.appendLog(agent, "已创建，等待调度");
    this.nodes.set(id, agent);
    this.emitStatus(agent);
    this.emitTree();
    void this.pump();
    return { ...agent };
  }

  list(): AgentNodeState[] {
    return this.snapshot().agents;
  }

  /**
   * 手动重试：失败/取消的子任务重新排队执行（UI 面板「重试」按钮）。
   * 尝试次数重置（重试预算重新计算），日志保留；依赖未满足时回到等待依赖，
   * 依赖仍失败则拒绝（先重试依赖）。
   */
  retry(agentId: string): boolean {
    const agent = this.nodes.get(agentId);
    if (!agent || this.disposed) {
      return false;
    }
    if (agent.status !== "error" && agent.status !== "cancelled") {
      return false;
    }
    // 取消中 / 清理未确认：旧 attempt 可能仍在跑，重试会与之并发改写同一节点
    if (this.cancelling.has(agentId)) {
      return false;
    }
    if (this.hasFailedDependency(agent)) {
      return false;
    }
    agent.attempts = 0;
    agent.error = undefined;
    agent.result = undefined;
    agent.reason = undefined;
    agent.endedAt = undefined;
    agent.waitingUser = false;
    agent.transcript = [];
    agent.status = this.dependenciesMet(agent) ? "queued" : "waiting_deps";
    this.appendLog(agent, "手动重试");
    this.emitStatus(agent);
    this.emitTree();
    void this.pump();
    return true;
  }

  private dependenciesMet(agent: AgentNodeState): boolean {
    return agent.dependsOn.every((depId) => this.nodes.get(depId)?.status === "done");
  }

  private hasFailedDependency(agent: AgentNodeState): boolean {
    return agent.dependsOn.some((depId) => {
      const dep = this.nodes.get(depId);
      return dep && (dep.status === "error" || dep.status === "cancelled");
    });
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.disposed) {
      return;
    }
    this.pumping = true;
    try {
      for (;;) {
        if (this.disposed) {
          return;
        }
        // 依赖失败 → 自身失败
        for (const agent of this.nodes.values()) {
          if (agent.status === "waiting_deps" && this.hasFailedDependency(agent)) {
            agent.status = "error";
            agent.error = "依赖的子任务失败，未执行";
            agent.endedAt = now();
            this.appendLog(agent, agent.error);
            this.emitStatus(agent);
          } else if (agent.status === "waiting_deps" && this.dependenciesMet(agent)) {
            agent.status = "queued";
            this.appendLog(agent, "依赖已满足，进入队列");
            this.emitStatus(agent);
          }
        }
        if (this.runningCount >= this.limit) {
          return;
        }
        const next = [...this.nodes.values()].find((item) => item.status === "queued");
        if (!next) {
          return;
        }
        void this.runOne(next);
        // 让 runOne 先把状态改为 running，再继续下一轮
        await Promise.resolve();
        if (this.runningCount >= this.limit) {
          // 继续循环以便其它 queued 在空位时启动；此处再 await 一拍避免忙等
          await new Promise((r) => setTimeout(r, 0));
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private async runOne(agent: AgentNodeState): Promise<void> {
    if (agent.status !== "queued" || this.disposed) {
      return;
    }
    // attempt 标识：旧 attempt 的迟到回调（日志 / 时间线 / waiting_user / 终态）一律丢弃，
    // 不允许它改写已经重试过的新尝试
    const attemptId = ++this.attemptSeq;
    this.attemptIds.set(agent.id, attemptId);
    const isCurrent = () => this.attemptIds.get(agent.id) === attemptId;

    agent.status = "running";
    agent.waitingUser = false;
    agent.attempts += 1;
    agent.startedAt = agent.startedAt ?? now();
    agent.endedAt = undefined;
    agent.error = undefined;
    this.appendLog(agent, `开始执行（第 ${agent.attempts}/${agent.maxAttempts} 次）`);
    this.emitStatus(agent);
    this.emitTree();

    const controller = new AbortController();
    this.aborts.set(agent.id, controller);

    // 父会话暂停/取消 → 级联 abort 本轮：spec.signal 传给 runSubAgent，
    // 由其 abort 监听取消子会话（否则父 abort 传不到子 Agent，父 run 会卡在
    // waitForAgents 工具里，暂停失效）
    const parentSignal = this.deps.getParentSignal?.() ?? null;
    const onParentAbort = () => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort();
      } else {
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
    }

    const promise = (async () => {
      // 仅心跳（空闲）超时：合法等待（工具中 / 等用户）暂停空闲计时，无墙钟上限
      type RaceOutcome =
        | { type: "result"; ok: boolean; text: string; error?: string }
        | { type: "timeout"; kind: "idle" }
        | { type: "cancel-timeout" };
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let timedOut: "idle" | null = null;
      let toolBusy = false;
      let waitingUser = false;
      let waitingApproval = false;
      let finished = false;
      let childSettled = false;
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        clearIdle();
        if (cancelTimer !== undefined) return;
        cancelTimer = setTimeout(() => resolveTimeout?.({ type: "cancel-timeout" }), this.cancelSettleTimeoutMs);
      };
      controller.signal.addEventListener("abort", onAbort, { once: true });
      let resolveTimeout: ((value: RaceOutcome) => void) | null = null;

      const timeoutPromise = new Promise<RaceOutcome>((resolve) => {
        resolveTimeout = resolve;
      });
      const clearIdle = () => {
        if (idleTimer != null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };
      const fireTimeout = (kind: "idle") => {
        if (timedOut || finished) {
          return;
        }
        timedOut = kind;
        controller.abort();
        resolveTimeout?.({ type: "timeout", kind });
      };
      /** 重置空闲计时（保活）；合法等待时不武装 */
      const touch = () => {
        clearIdle();
        if (finished || toolBusy || waitingUser || waitingApproval || timedOut) {
          return;
        }
        idleTimer = setTimeout(() => fireTimeout("idle"), this.idleTimeoutMs);
      };

      touch();

      /** 只有当前 attempt 能广播节点状态（旧 attempt 的迟到回调一律丢弃） */
      const publish = () => {
        if (!isCurrent()) {
          return;
        }
        this.emitStatus(agent);
        this.emitTree();
      };
      /** 该节点是否处于「用户要求取消」状态（含 abort 后未 settle 的窗口） */
      const isCancelRequested = () => this.cancelling.has(agent.id);

      const setWaitingUser = (waiting: boolean) => {
        if (finished || waitingUser === waiting || !isCurrent()) {
          return;
        }
        waitingUser = waiting;
        agent.waitingUser = waiting;
        if (waiting) {
          agent.status = "waiting_user";
          this.appendLog(agent, "等待用户回答");
          clearIdle();
        } else if (agent.status === "waiting_user") {
          agent.status = "running";
          this.appendLog(agent, "已收到用户回答");
          touch();
        }
        publish();
      };

      const setToolRunning = (running: boolean) => {
        if (finished || toolBusy === running || !isCurrent()) {
          return;
        }
        toolBusy = running;
        if (running) {
          clearIdle();
        } else {
          touch();
        }
      };

      try {
        const child = this.deps
          .runChild({
            agentId: agent.id,
            name: agent.name,
            task: agent.task,
            signal: controller.signal,
            onLog: (text) => {
              if (finished || !isCurrent()) {
                return;
              }
              this.appendLog(agent, text);
              touch();
              publish();
            },
            onProgress: () => touch(),
            onToolRunning: setToolRunning,
            onWaitingUser: setWaitingUser,
            onWaitingApproval: (waiting) => {
              if (finished || !isCurrent()) return;
              waitingApproval = waiting;
              this.appendLog(agent, waiting ? "等待工具审批" : "工具审批已处理");
              touch();
              publish();
            },
            // 子 Agent 消息流：写入节点并广播（调用方已按 delta 节流）
            onTranscript: (entries) => {
              if (finished || !isCurrent()) {
                return;
              }
              agent.transcript = entries;
              touch();
              publish();
            },
            expert: this.expertProfiles.get(agent.id),
          })
          .then((result): RaceOutcome => ({ type: "result", ...result }))
          .catch(
            (error): RaceOutcome => ({
              type: "result",
              ok: false,
              text: "",
              error: error instanceof Error ? error.message : String(error),
            }),
          ).finally(() => {
            childSettled = true;
            if (isCurrent()) this.cancelling.delete(agent.id);
          });
        if (controller.signal.aborted) onAbort();
        const raced = await Promise.race([
          child,
          timeoutPromise,
        ]);
        finished = true;
        clearIdle();
        if (!isCurrent()) {
          return;
        }
        if (raced.type === "cancel-timeout") {
          this.cancelling.add(agent.id);
          agent.status = "error";
          agent.reason = "error";
          agent.waitingUser = false;
          agent.error = `取消已发出，但子任务未在 ${this.cancelSettleTimeoutMs}ms 内停止（清理未确认，已禁用重试）`;
          agent.endedAt = now();
          this.appendLog(agent, agent.error);
          return;
        }
        if (raced.type === "timeout") {
          const message = `子任务空闲超时（${Math.round(this.idleTimeoutMs / 60_000)} 分钟无进展），已自动取消`;
          this.appendLog(agent, message);
          if (isCancelRequested()) {
            this.markCancelled(agent, "已取消该子任务");
            return;
          }
          agent.error = message;
          agent.waitingUser = false;
          // 不得并发重试仍可能在执行工具的失联 attempt。
          if (!childSettled) {
            childSettled = await settleWithin(child.then(() => undefined), this.cancelSettleTimeoutMs);
          }
          if (!childSettled) {
            this.cancelling.add(agent.id);
            agent.error += "；取消后清理未确认，已禁用重试";
          }
          if (childSettled && agent.attempts < agent.maxAttempts) {
            agent.status = "queued";
            this.appendLog(agent, "将重试");
            return;
          }
          agent.status = "error";
          agent.reason = "error";
          agent.endedAt = now();
          return;
        }
        const result = raced;
        // 取消优先：被取消的 attempt 即便返回失败也不重试、不算 error
        if (!result.ok && (isCancelRequested() || controller.signal.aborted)) {
          this.markCancelled(agent, result.error || "已取消");
          return;
        }
        if (result.ok) {
          agent.status = "done";
          agent.reason = "stop";
          agent.waitingUser = false;
          agent.result = truncate(result.text, MAX_RESULT_CHARS);
          agent.endedAt = now();
          this.appendLog(agent, "执行完成");
          return;
        }
        agent.error = result.error || "子任务失败";
        agent.waitingUser = false;
        this.appendLog(agent, `失败：${agent.error}`);
        if (agent.attempts < agent.maxAttempts && !controller.signal.aborted) {
          agent.status = "queued";
          this.appendLog(agent, "将重试");
          return;
        }
        agent.status = "error";
        agent.reason = "error";
        agent.endedAt = now();
      } catch (error) {
        finished = true;
        clearIdle();
        if (!isCurrent()) {
          return;
        }
        agent.waitingUser = false;
        const message = error instanceof Error ? error.message : String(error);
        if (timedOut) {
          const timeoutMessage = `子任务空闲超时（${Math.round(this.idleTimeoutMs / 60_000)} 分钟无进展），已自动取消`;
          this.appendLog(agent, timeoutMessage);
          if (isCancelRequested()) {
            this.markCancelled(agent, "已取消该子任务");
            return;
          }
          agent.error = timeoutMessage;
          if (agent.attempts < agent.maxAttempts) {
            agent.status = "queued";
            this.appendLog(agent, "将重试");
          } else {
            agent.status = "error";
            agent.reason = "error";
            agent.endedAt = now();
          }
          return;
        }
        this.appendLog(agent, `异常：${message}`);
        if (isCancelRequested() || controller.signal.aborted) {
          this.markCancelled(agent, message || "已取消");
          return;
        }
        agent.error = message;
        agent.status = "error";
        agent.reason = "error";
        agent.endedAt = now();
      } finally {
        finished = true;
        clearIdle();
        clearTimeout(cancelTimer);
        controller.signal.removeEventListener("abort", onAbort);
        // 父 signal 监听只在 run 期间挂，结束后摘除防泄漏
        parentSignal?.removeEventListener("abort", onParentAbort);
        if (isCurrent()) {
          agent.waitingUser = false;
          if (this.aborts.get(agent.id) === controller) {
            this.aborts.delete(agent.id);
          }
          // 仅底层 attempt 确认 settle 才解除「取消中」；不能把上层 race 结束当作停止
          if (childSettled) this.cancelling.delete(agent.id);
          this.emitStatus(agent);
          this.emitTree();
        }
        void this.pump();
      }
    })();
    this.runs.set(agent.id, promise);
    await promise;
    // 只清理自己这一份记录：新 attempt 可能已登记新的 promise / controller
    if (this.runs.get(agent.id) === promise) {
      this.runs.delete(agent.id);
    }
  }

  /** 写终态「已取消」；已是终态的节点不再改（幂等） */
  private markCancelled(agent: AgentNodeState, message: string): void {
    if (TERMINAL_STATUSES.has(agent.status)) {
      return;
    }
    agent.status = "cancelled";
    agent.reason = "cancelled";
    agent.error = message;
    agent.waitingUser = false;
    agent.endedAt = now();
    this.appendLog(agent, message);
  }

  /** 汇总结果：供主 Agent 的 collectAgentResults / waitForAgents 使用 */
  collect(ids?: string[]): AgentNodeState[] {
    const list = ids?.length
      ? ids.map((id) => this.nodes.get(id)).filter((item): item is AgentNodeState => Boolean(item))
      : this.list();
    return list;
  }

  /**
   * 等目标子 Agent 到达终态。传入 signal 只打断「等待」本身，
   * 不会隐式取消任何子任务（取消走 cancelAgent / cancelAll）。
   */
  async waitForAgents(ids?: string[], signal?: AbortSignal): Promise<AgentNodeState[]> {
    const targets = ids?.length
      ? ids.map((id) => this.nodes.get(id)).filter((item): item is AgentNodeState => Boolean(item))
      : [...this.nodes.values()];
    const interrupted = () => this.disposed || signal?.aborted === true;
    // 依赖仍 waiting 的先 pump
    await this.pump();
    for (;;) {
      if (interrupted()) {
        return this.collect(ids);
      }
      const pending = targets.filter((item) => !TERMINAL_STATUSES.has(item.status));
      if (!pending.length) {
        return this.collect(ids);
      }
      await this.pump();
      if (interrupted()) {
        return this.collect(ids);
      }
      const running = pending
        .map((item) => this.runs.get(item.id))
        .filter((item): item is Promise<void> => Boolean(item));
      if (running.length) {
        await raceAbort(Promise.all(running), signal);
      }
      if (interrupted()) {
        return this.collect(ids);
      }
      // 仍有非终态（如仅 waiting_deps 未入队）时短轮询，避免死等
      const still = targets.filter((item) => !TERMINAL_STATUSES.has(item.status));
      if (still.some((item) => this.runs.has(item.id))) {
        continue;
      }
      await raceAbort(new Promise((resolve) => setTimeout(resolve, 50)), signal);
    }
  }

  async cancelAll(message = "主会话已取消"): Promise<void> {
    const running = [...this.runs.values()];
    for (const agent of this.nodes.values()) {
      if (!TERMINAL_STATUSES.has(agent.status)) {
        if (agent.status === "running" || agent.status === "waiting_user") {
          // 未确认停止前禁止重试（settle 时由 runOne 解除）
          this.cancelling.add(agent.id);
        }
        this.markCancelled(agent, message);
        this.emitStatus(agent);
      }
    }
    for (const controller of this.aborts.values()) {
      controller.abort();
    }
    this.aborts.clear();
    this.emitTree();
    // Each attempt has its own bounded cancellation race. Wait for those attempts
    // to publish their confirmed cancellation or cleanup failure before parent completion.
    await Promise.allSettled(running);
  }

  /**
   * 取消单个子任务（UI Agents 面板「取消」）：只影响该节点，不动其他子任务与主会话。
   * 返回真实收尾结果——清理未确认时 ok=false 并给出原因，不假报「已安全停止」。
   */
  async cancelAgent(agentId: string): Promise<AgentCancelResult> {
    const agent = this.nodes.get(agentId);
    if (!agent) {
      return { agentId, ok: false, status: "unknown", error: "未找到该子任务" };
    }
    if (agent.status === "cancelled") {
      // 重复取消幂等
      return { agentId, ok: true, status: "cancelled" };
    }
    if (TERMINAL_STATUSES.has(agent.status)) {
      return {
        agentId,
        ok: false,
        status: agent.status,
        error: `子任务已结束（${agent.status}），无法取消`,
      };
    }
    if (agent.status === "queued" || agent.status === "waiting_deps") {
      // 还没跑：直接终止，不启动、不占并发槽
      this.markCancelled(agent, "已取消该子任务（未执行）");
      this.emitStatus(agent);
      this.emitTree();
      return { agentId, ok: true, status: agent.status };
    }

    // running / waiting_user：abort 该 attempt，等它真正 settle 再回报
    this.cancelling.add(agentId);
    const run = this.runs.get(agentId);
    this.aborts.get(agentId)?.abort();
    if (!run) {
      // 收尾窗口内的极端情况：没有可等的执行体，直接标记
      this.markCancelled(agent, "已取消该子任务");
      this.cancelling.delete(agentId);
      this.emitStatus(agent);
      this.emitTree();
      return { agentId, ok: true, status: agent.status };
    }
    const settled = await settleWithin(run, this.cancelSettleTimeoutMs);
    if (!settled) {
      agent.status = "error";
      agent.reason = "error";
      agent.waitingUser = false;
      agent.error = `取消已发出，但子任务未在 ${this.cancelSettleTimeoutMs}ms 内停止（清理未确认，已禁用重试）`;
      agent.endedAt = now();
      this.emitStatus(agent);
      this.emitTree();
      return {
        agentId,
        ok: false,
        status: agent.status,
        error: `取消已发出，但子任务未在 ${this.cancelSettleTimeoutMs}ms 内停止（工具或子进程可能仍在运行，已禁用重试）`,
      };
    }
    if (this.cancelling.has(agentId)) {
      return { agentId, ok: false, status: agent.status, error: agent.error ?? "取消后清理未确认" };
    }
    if (!TERMINAL_STATUSES.has(agent.status)) {
      this.markCancelled(agent, "已取消该子任务");
      this.emitStatus(agent);
      this.emitTree();
    }
    // 取消流程可能已把状态改成 cancelled，收窄类型只是为了重新读取真实终态
    const finalStatus = agent.status as SubAgentStatus;
    return finalStatus === "cancelled"
      ? { agentId, ok: true, status: finalStatus }
      : { agentId, ok: false, status: finalStatus, error: "子任务在取消生效前已结束" };
  }

  dispose(): void {
    this.disposed = true;
    void this.cancelAll();
  }

  /** 主 Agent 可用的协作工具集 */
  buildTools(): ToolSet {
    const idleMin = Math.max(1, Math.round(this.idleTimeoutMs / 60_000));
    const tools: ToolSet = {
      spawnAgent: tool({
        description:
          "Spawn a sub-agent for a focused subtask. Use dependsOn to sequence work. In team mode, discuss first; if discussion is unnecessary, give skipDiscussionReason so the user can choose to force discussion or proceed. Set stage=development/fix/testing; testing waits for development and fixes. Results appear in the right Agents panel. Concurrent sub-agents are resource-bounded; exclusive resources (write/terminal/browser) are serialized. " +
          `Sub-agents are cancelled after ~${idleMin}m with no progress (no logs, tool calls, or user answers); there is no wall-clock limit — active work or waiting for a user answer keeps them alive indefinitely. ` +
          "If a sub-agent asks the user a question, answer that ask card; it resumes automatically.",
        inputSchema: z.object({
          name: z.string().describe("Short display name for the sub-agent."),
          task: z.string().describe("Self-contained task description for the sub-agent."),
          skipDiscussionReason: z.string().min(8).max(400).optional().describe("In team mode without a completed discussion, explain why this task can skip discussion. The user chooses whether to force discussion before any expert starts."),
          stage: z.enum(["analysis", "development", "testing", "fix"]).optional()
            .describe("Team phase. Testing waits for every active development/fix agent in this session."),
          dependsOn: z
            .array(z.string())
            .optional()
            .describe("Sub-agent ids that must finish successfully before this one runs."),
          maxAttempts: z
            .number()
            .optional()
            .describe("Retry attempts on failure (1-3, default 1)."),
          expert: z
            .string()
            .optional()
            .describe(
              "Expert id or name from the 【专家配置】 list in instructions. Omit for a general sub-agent.",
            ),
        }),
        execute: async (input, { toolCallId }) => {
          const decision = await this.decideBeforeDelegation(input.skipDiscussionReason, toolCallId);
          if (decision === "need-reason") {
            return { started: false, reason: "团队模式尚未讨论；请先用 discuss，或在 spawnAgent.skipDiscussionReason 中说明为何无需讨论，让用户决定是否强制讨论" };
          }
          if (decision === "blocked") {
            return { started: false, reason: "团队讨论尚无可执行结论；请等待讨论完成、回答待定问题，或在失败后重新讨论" };
          }
          if (decision === "discuss") {
            return { started: false, reason: "用户要求先进行团队讨论；请调用 discuss 取得共同结论后再派发专家" };
          }
          const experts = this.deps.experts?.() ?? [];
          let expert: ExpertProfile | undefined;
          const wanted = input.expert?.trim();
          if (wanted) {
            const hit =
              experts.find((item) => item.id === wanted) ??
              experts.find((item) => item.name === wanted);
            if (!hit || !hit.enabled) {
              // 明确报错，不静默改派通用子 Agent
              return `expert unavailable: ${wanted}`;
            }
            expert = hit;
          }
          const node = this.spawn({
            name: input.name,
            task: input.task,
            stage: input.stage,
            dependsOn: input.dependsOn,
            maxAttempts: input.maxAttempts,
            expert,
          });
          return {
            id: node.id,
            name: node.name,
            status: node.status,
            ...(node.stage ? { stage: node.stage } : {}),
            dependsOn: node.dependsOn,
            ...(expert ? { expert: { id: expert.id, name: expert.name } } : {}),
          };
        },
      }),
      listAgents: tool({
        description:
          "List main/sub agents and their statuses for this session. status waiting_user means the agent is blocked on an askUser question.",
        inputSchema: z.object({}),
        execute: async () => {
          return this.list().map((item) => ({
            id: item.id,
            name: item.name,
            status: item.status,
            task: item.task,
            attempts: item.attempts,
            dependsOn: item.dependsOn,
            error: item.error,
            waitingUser: item.waitingUser ?? item.status === "waiting_user",
            hasResult: Boolean(item.result),
          }));
        },
      }),
      waitForAgents: tool({
        description:
          "Wait until the given sub-agents (or all) reach a terminal state, then return their status list. Agents waiting on user answers stay pending until those asks are answered.",
        inputSchema: z.object({
          ids: z.array(z.string()).optional().describe("Sub-agent ids; omit to wait for all."),
        }),
        execute: async ({ ids }) => {
          const nodes = await this.waitForAgents(ids);
          return nodes.map((item) => ({
            id: item.id,
            name: item.name,
            status: item.status,
            error: item.error,
            result: item.result,
          }));
        },
      }),
      collectAgentResults: tool({
        description:
          "Collect sub-agent results for aggregation. Prefer this after waitForAgents.",
        inputSchema: z.object({
          ids: z.array(z.string()).optional().describe("Sub-agent ids; omit for all."),
        }),
        execute: async ({ ids }) => {
          const nodes = this.collect(ids);
          return nodes.map((item) => ({
            id: item.id,
            name: item.name,
            status: item.status,
            task: item.task,
            result: item.result ?? "",
            error: item.error ?? "",
          }));
        },
      }),
    };
    return tools;
  }
}

export type { SubAgentStatus };
