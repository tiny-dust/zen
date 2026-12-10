import { randomUUID } from "node:crypto";

/** 只约束启动前准备；模型运行、工具、用户审批不占用此预算。每个 P/A 阶段单独计算。 */
export const AGENT_PREPARATION_TIMEOUT_MS = 120_000;

type PreparationCode = "preparation_cancelled" | "preparation_timeout" | "preparation_superseded";

export class AgentPreparationError extends Error {
  constructor(readonly code: PreparationCode) {
    super(code === "preparation_timeout" ? "Agent 准备超时，请重试"
      : code === "preparation_cancelled" ? "已取消 Agent 准备" : "已由新的 Agent 请求替代");
    this.name = "AgentPreparationError";
  }
}

/** 最新代际保留至下一轮，审批恢复和子任务重试仍可使用同一轮的事件归属。 */
const latest = new Map<string, AgentPreparationLease>();

export class AgentPreparationLease {
  readonly runId = randomUUID();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failure: AgentPreparationError | undefined;
  private preparing = false;
  private rejectStop!: (error: AgentPreparationError) => void;
  private readonly stopped = new Promise<never>((_, reject) => { this.rejectStop = reject; });

  constructor(readonly sessionId: string) {
    void this.stopped.catch(() => {});
  }

  isLatest(): boolean { return latest.get(this.sessionId) === this; }
  isActive(): boolean { return this.isLatest() && this.failure === undefined; }
  isPreparing(): boolean { return this.isActive() && this.preparing; }

  assertCurrent(): void {
    if (this.failure) throw this.failure;
    if (!this.isLatest()) throw new AgentPreparationError("preparation_superseded");
  }

  beginPhase(): void {
    this.assertCurrent();
    this.endPreparation();
    this.preparing = true;
    this.timer = setTimeout(() => this.abort("preparation_timeout"), AGENT_PREPARATION_TIMEOUT_MS);
  }

  endPreparation(): void {
    this.preparing = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  abort(code: PreparationCode): void {
    if (this.failure) return;
    this.failure = new AgentPreparationError(code);
    this.endPreparation();
    this.rejectStop(this.failure);
  }

  /** factory 在校验后才调用；迟到结果即使 resolve，也不能越过下一处准备边界。 */
  async wait<T>(factory: () => T | PromiseLike<T>): Promise<T> {
    this.assertCurrent();
    const result = await Promise.race([Promise.resolve(factory()), this.stopped]);
    this.assertCurrent();
    return result;
  }
}

export function beginAgentPreparation(sessionId: string): AgentPreparationLease {
  latest.get(sessionId)?.abort("preparation_superseded");
  const lease = new AgentPreparationLease(sessionId);
  latest.set(sessionId, lease);
  lease.beginPhase();
  return lease;
}

export function isAgentPreparing(sessionId: string): boolean {
  return latest.get(sessionId)?.isPreparing() ?? false;
}

export function cancelAgentPreparation(sessionId: string): boolean {
  const lease = latest.get(sessionId);
  if (!lease?.isPreparing()) return false;
  lease.abort("preparation_cancelled");
  return true;
}

export function cancelAllAgentPreparations(): void {
  for (const lease of latest.values()) {
    if (lease.isPreparing()) lease.abort("preparation_cancelled");
  }
}
