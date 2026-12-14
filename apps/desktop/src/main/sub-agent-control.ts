import type { SubAgentStatus } from "@vela/shared";

/**
 * 单个子 Agent 的取消 / 重试前置（IPC 侧策略，agent-core 提供实际停止能力）：
 * - 只处理本会话树里的子节点：主节点随主会话停止，不从这里取消；
 * - 取消幂等：已终态 / 取消进行中再点一次都算成功（UI 不用区分）；
 * - 旧 attempt 清理完成前拒绝同一节点重试，避免新旧两次执行争同一节点的状态；
 * - 清理失败如实回传错误，不假报成功。
 */

/** 结构化原因码（渲染层按码判断，不做文案匹配） */
export type SubAgentControlCode =
  | "invalid_agent_id"
  | "agent_not_found"
  | "cancel_in_progress"
  | "cleanup_failed";

export interface SubAgentControlResult {
  ok: boolean;
  code?: SubAgentControlCode;
  error?: string;
}

/** 取消中标记：sessionId::agentId → 请求已下发；节点离开可取消状态后自动清理 */
const pendingCancels = new Set<string>();

const CANCELLABLE_STATUS: ReadonlySet<SubAgentStatus> = new Set<SubAgentStatus>([
  "queued",
  "waiting_deps",
  "waiting_user",
  "running",
]);

/** 只声明本模块用到的会话能力，便于单测与跨模块复用 */
interface NodeLike {
  id: string;
  /** 仅用于展示：agent-core 里子节点的 parentId 是 null，不能拿它判断是不是子任务 */
  parentId: string | null;
  status: SubAgentStatus;
}

export interface SubAgentControlSession {
  agentTree: { agents: NodeLike[] } | null;
  /**
   * agent-core 正在新增的单子任务取消能力。
   * shortcut: 上游签名未定（name/agentId + 返回值形态都可能变），先按 agentId 调用并
   * 归一化布尔/对象两种返回；上游合入后收敛到真实签名（见 normalizeCancelResult）。
   */
  cancelSubAgent?(agentId: string): Promise<unknown> | unknown;
}

const keyOf = (sessionId: string, agentId: string): string => `${sessionId}::${agentId}`;

/**
 * 主节点身份：主节点随主会话启停，不参与单节点取消 / 重试。
 * 树快照只含子节点（agent-core 的 snapshot 就是子节点集合），但渲染层会自造
 * `main:<sessionId>` 根节点并可能把它的 id 回传，这里按身份排除而不是按 parentId
 * （agent-core 给真实子节点的 parentId 就是 null，拿它当判据会把所有子任务误判成主节点）。
 */
function isMainNode(nodeId: string, sessionId: string): boolean {
  return nodeId === sessionId || nodeId === "main" || nodeId === `main:${sessionId}`;
}

function findChild(
  session: SubAgentControlSession,
  sessionId: string,
  agentId: string,
): NodeLike | null {
  const node = session.agentTree?.agents.find((item) => item.id === agentId);
  return node && !isMainNode(node.id, sessionId) ? node : null;
}

/**
 * 该节点是否仍有未完成的取消：节点一旦离开可取消状态（或从树里消失）就清标记，
 * 避免标记永久拦住后续重试。
 */
export function isCancelPending(
  session: SubAgentControlSession,
  sessionId: string,
  agentId: string,
): boolean {
  const key = keyOf(sessionId, agentId);
  if (!pendingCancels.has(key)) {
    return false;
  }
  const node = findChild(session, sessionId, agentId);
  if (!node || !CANCELLABLE_STATUS.has(node.status)) {
    pendingCancels.delete(key);
    return false;
  }
  return true;
}

/** 重试前置：旧 attempt 还在清理时返回可辨认原因，其余交给 agent-core 的可重试判定 */
export function assertRetryAllowed(
  session: SubAgentControlSession,
  sessionId: string,
  agentId: string,
): SubAgentControlResult {
  if (!isValidAgentId(agentId)) {
    return { ok: false, code: "invalid_agent_id", error: "invalid agent id" };
  }
  if (!findChild(session, sessionId, agentId)) {
    return { ok: false, code: "agent_not_found", error: "子 Agent 不存在于该会话" };
  }
  if (isCancelPending(session, sessionId, agentId)) {
    return {
      ok: false,
      code: "cancel_in_progress",
      error: "上一次执行仍在清理中，请等取消完成后再重试",
    };
  }
  return { ok: true };
}

/** 重试已受理：清掉取消标记，新 attempt 不再被旧标记拦住 */
export function clearCancelPending(sessionId: string, agentId: string): void {
  pendingCancels.delete(keyOf(sessionId, agentId));
}

/**
 * 取消单个子 Agent。幂等：终态节点或取消中的节点直接返回成功；
 * 清理失败保留取消标记并回传真实错误（旧 attempt 未停止前不允许重试）。
 */
export async function cancelSubAgent(
  session: SubAgentControlSession,
  sessionId: string,
  agentId: unknown,
): Promise<SubAgentControlResult> {
  if (typeof agentId !== "string" || !isValidAgentId(agentId)) {
    return { ok: false, code: "invalid_agent_id", error: "invalid agent id" };
  }
  const node = findChild(session, sessionId, agentId);
  if (!node) {
    return { ok: false, code: "agent_not_found", error: "子 Agent 不存在于该会话" };
  }
  if (!CANCELLABLE_STATUS.has(node.status)) {
    // 已终态：重复取消幂等（不动其它状态）
    return { ok: true };
  }
  if (isCancelPending(session, sessionId, agentId)) {
    // 取消已下发、节点还没停：再点一次不重复下发，仍按成功返回
    return { ok: true };
  }
  if (typeof session.cancelSubAgent !== "function") {
    return {
      ok: false,
      code: "cleanup_failed",
      error: "当前 Agent 版本不支持取消子任务",
    };
  }
  const key = keyOf(sessionId, agentId);
  pendingCancels.add(key);
  try {
    const normalized = normalizeCancelResult(await session.cancelSubAgent(agentId));
    if (normalized.ok) {
      return { ok: true };
    }
    // 清理失败：保留标记（旧 attempt 可能还在跑），把真实错误回传
    return {
      ok: false,
      code: "cleanup_failed",
      error: normalized.error ?? "取消子 Agent 失败：执行未确认停止",
    };
  } catch (error) {
    return {
      ok: false,
      code: "cleanup_failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 归一化上游返回：boolean / {ok,error} / void（void 视为请求已下发） */
function normalizeCancelResult(result: unknown): { ok: boolean; error?: string } {
  if (result === false) {
    return { ok: false };
  }
  if (result && typeof result === "object" && "ok" in result) {
    const record = result as { ok?: unknown; error?: unknown };
    return {
      ok: record.ok !== false,
      error: typeof record.error === "string" ? record.error : undefined,
    };
  }
  return { ok: true };
}

function isValidAgentId(agentId: string): boolean {
  return agentId.trim().length > 0;
}
