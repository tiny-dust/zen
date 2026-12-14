import type { AgentStreamEvent } from "@vela/shared";

/**
 * 插入执行（insert / steer）的前置拒绝与异步失败收尾。
 * - 拒绝原因给稳定英文码：渲染层按 code 判断（不再解析中文文案）；
 * - 异步失败复用既有 insert_* 协议收尾（error + insert_ended），保证插入锁定一定解除。
 */

/** 插入被拒绝的结构化原因码（渲染层据此决定「保留队列」还是「复位」） */
export type InsertRejectCode =
  | "insert_in_progress"
  | "waiting_approval"
  | "waiting_ask"
  | "no_active_run"
  | "insert_unavailable";

export type InsertReject = { ok: false; code: InsertRejectCode; error: string };
export type InsertGuardResult = { ok: true } | InsertReject;

/** 判定所需的会话只读能力（只声明用到的两个方法，便于测试与跨模块复用） */
export interface InsertGuardSession {
  canInsert(): { ok: boolean; error?: string };
  getRunState(): {
    runActive: boolean;
    waitingApproval: boolean;
    waitingAskCount: number;
    inserting: boolean;
  };
}

/**
 * 校验本次插入能否执行：canInsert() 的布尔结论是权威，
 * 原因码按同一优先级从运行态快照还原（顺序与 agent-core canInsert 一致）。
 */
export function classifyInsertGuard(session: InsertGuardSession): InsertGuardResult {
  const guard = session.canInsert();
  if (guard.ok) {
    return { ok: true };
  }
  const state = session.getRunState();
  const code: InsertRejectCode = state.inserting
    ? "insert_in_progress"
    : state.waitingApproval
      ? "waiting_approval"
      : state.waitingAskCount > 0
        ? "waiting_ask"
        : state.runActive
          ? "insert_unavailable"
          : "no_active_run";
  return { ok: false, code, error: guard.error ?? "insert rejected" };
}

/**
 * 插入失败的收尾事件：error 说明原因，insert_ended(resumed=false) 解除渲染层插入锁定。
 * 只沿用既有协议（不新造事件类型）；重复发送幂等——UI 只是再次清标志。
 * 调用方负责把 message 收敛成不含正文/凭据的错误描述。
 */
export function insertFailureEvents(sessionId: string, message: string): AgentStreamEvent[] {
  return [
    { type: "error", sessionId, message },
    { type: "insert_ended", sessionId, resumed: false },
  ];
}
