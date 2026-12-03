/**
 * 外部 CLI 的待审批项：approvalId → 等待中的决定。
 *
 * 与 API 会话的 sessions.approve 分开：CLI 进程不在 sessions 里，
 * 同一会话可能有多个并发请求（不同工具、不同轮次），决定必须按 approvalId 精确回到发起者。
 * 规则：只认同会话 + 同 approvalId；重复决定、旧轮次、其它会话的决定一律无效。
 */

interface Pending {
  sessionId: string;
  /** 登记它的那一轮：旧轮结束只清自己的审批，不影响同会话新轮 */
  runId?: string;
  resolve: (approved: boolean) => void;
}

export class CliApprovals {
  private readonly pending = new Map<string, Pending>();

  /** 登记一个待审批项，返回在用户决定前保持 pending 的 Promise */
  wait(sessionId: string, approvalId: string, runId?: string): Promise<boolean> {
    // 同 approvalId 重复登记：先结算旧的为拒绝，避免泄漏一个永不 resolve 的 Promise
    this.pending.get(approvalId)?.resolve(false);
    return new Promise<boolean>((resolve) => {
      this.pending.set(approvalId, { sessionId, runId, resolve });
    });
  }

  /** 审批卡回执：返回 false 表示这条决定不作数（未知 id、会话不符或已结算过） */
  resolve(sessionId: string, approvalId: string, approved: boolean): boolean {
    const item = this.pending.get(approvalId);
    if (!item || item.sessionId !== sessionId) {
      return false;
    }
    this.pending.delete(approvalId);
    item.resolve(approved);
    return true;
  }

  /**
   * 一轮结束：该会话未决请求按拒绝结算。
   * 传 runId 时只清那一轮登记的项——同会话重发后旧轮不能误清新轮的审批。
   */
  clear(sessionId: string, runId?: string): void {
    for (const [approvalId, item] of this.pending) {
      if (item.sessionId !== sessionId) {
        continue;
      }
      if (runId !== undefined && item.runId !== runId) {
        continue;
      }
      this.pending.delete(approvalId);
      item.resolve(false);
    }
  }

  /** 仍在等待的决定数（测试与诊断用） */
  get size(): number {
    return this.pending.size;
  }
}
