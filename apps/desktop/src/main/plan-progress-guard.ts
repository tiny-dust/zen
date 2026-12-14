import type { AgentStreamEvent } from "@vela/shared";

/**
 * 自动预规划（P）阶段的无进展上限。
 *
 * 计划段的 run 级别不设步数上限（长任务靠人工停止兜底），但自动 P 是「无人盯着」
 * 的预跑：连续多步只是重复同样的只读调用（同一工具 + 同一入参），说明它没有在获取
 * 新证据，只会白烧 token。这里沿用现有 step/tool 事件计数，不新建调度或计时框架：
 * 连续 NO_PROGRESS_STEP_LIMIT 个「全部重复」的步骤即判无进展，由调用方收尾。
 *
 * 判定口径：
 * - 一步之内没有任何成功的工具调用 → 视为在写计划，属于进展，计数清零；
 * - 一步之内至少含一次「此前没出现过的调用」→ 有进展，计数清零；
 * - 一步之内所有成功调用都是重复 → 无进展步 +1。
 */

/** 连续无进展步数上限（计划段步数很贵，4 步足够判出空转） */
export const NO_PROGRESS_STEP_LIMIT = 4;

export type PlanProgressJudgement = "continue" | "give_up";

interface PendingCall {
  signature: string;
}

/** 输入只需事件体，便于直接吃 AgentStreamEvent / 子会话透传事件 */
type PlanObservedEvent =
  | Extract<AgentStreamEvent, { type: "step_start" }>
  | Extract<AgentStreamEvent, { type: "tool_start" }>
  | Extract<AgentStreamEvent, { type: "tool_end" }>;

export class PlanProgressGuard {
  private readonly seenSignatures = new Set<string>();
  private readonly pendingCalls = new Map<string, PendingCall>();
  private stepHadCalls = false;
  private stepHadNewEvidence = false;
  private consecutiveNoProgress = 0;
  private tripped = false;

  /** 连续无进展步数（超限即触发；供日志/测试查看） */
  get noProgressSteps(): number {
    return this.consecutiveNoProgress;
  }

  /** 已判定无进展（调用方据此收尾，不重复取消） */
  get triggered(): boolean {
    return this.tripped;
  }

  /** 喂一个流事件，返回是否应当提前结束计划段 */
  observe(event: PlanObservedEvent): PlanProgressJudgement {
    if (this.tripped) {
      return "give_up";
    }
    switch (event.type) {
      case "step_start":
        this.closeStep();
        break;
      case "tool_start":
        this.pendingCalls.set(event.toolCallId, {
          signature: signatureOf(event.toolName, event.args),
        });
        break;
      case "tool_end": {
        const call = this.pendingCalls.get(event.toolCallId);
        this.pendingCalls.delete(event.toolCallId);
        // 失败/被拒的调用没有拿到证据，既不证明进展也不证明重复
        if (!event.ok || !call) {
          break;
        }
        this.stepHadCalls = true;
        if (!this.seenSignatures.has(call.signature)) {
          this.seenSignatures.add(call.signature);
          this.stepHadNewEvidence = true;
        }
        break;
      }
    }
    if (this.consecutiveNoProgress >= NO_PROGRESS_STEP_LIMIT) {
      this.tripped = true;
      return "give_up";
    }
    return "continue";
  }

  /** 段结束（done/异常/取消）时结算最后一步，避免末步无进展被漏判 */
  settle(): PlanProgressJudgement {
    this.closeStep();
    if (this.consecutiveNoProgress >= NO_PROGRESS_STEP_LIMIT) {
      this.tripped = true;
      return "give_up";
    }
    return "continue";
  }

  private closeStep(): void {
    if (this.stepHadCalls && !this.stepHadNewEvidence) {
      this.consecutiveNoProgress += 1;
    } else {
      this.consecutiveNoProgress = 0;
    }
    this.stepHadCalls = false;
    this.stepHadNewEvidence = false;
  }
}

/** 调用签名：同一工具 + 同一入参才算「重复读」；入参序列化失败按独立调用处理（算新证据） */
let uncomparableCallRows = 0;
function signatureOf(toolName: string, args: unknown): string {
  try {
    return `${toolName}|${JSON.stringify(args) ?? ""}`;
  } catch {
    uncomparableCallRows += 1;
    return `${toolName}|uncomparable#${uncomparableCallRows}`;
  }
}
