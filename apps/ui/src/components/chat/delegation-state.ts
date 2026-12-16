import type { ToolPart } from "@/components/chat/tool-part";
import type { AgentNode } from "@/stores/agents";

/** 派发工具成功仅代表请求已处理，执行状态仍以子任务节点或派发回执为准。 */
export type DelegateStatusKey =
  | "approval"
  | "blocked"
  | "spawning"
  | "queued"
  | "waitingDeps"
  | "waitingUser"
  | "running"
  | "done"
  | "error"
  | "cancelled";

/** 子 Agent 状态（snake_case）→ 文案 key */
const STATUS_KEYS: Record<string, DelegateStatusKey> = {
  queued: "queued",
  waiting_deps: "waitingDeps",
  waiting_user: "waitingUser",
  running: "running",
  done: "done",
  error: "error",
  cancelled: "cancelled",
};

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export type DelegateResult = { status: "done" | "error" | "cancelled"; detail: string };

/** 重开会话后没有实时节点。仅采信本条回复中按 id 对应的成功查询，派发回执不代表终态。 */
export function delegateResults(calls: readonly ToolPart[]) {
  const results = new Map<string, DelegateResult>();
  for (const call of calls) {
    if (call.state !== "ok" || !["waitForAgents", "collectAgentResults", "listAgents"].includes(call.toolName)
      || !Array.isArray(call.output)) continue;
    for (const row of call.output) {
      const { id, status, result, error } = record(row);
      if (typeof id !== "string" || !id) continue;
      if (status !== "done" && status !== "error" && status !== "cancelled") {
        if (typeof status === "string" && Object.hasOwn(STATUS_KEYS, status)) results.delete(id);
        continue;
      }
      const previous = results.get(id);
      const text = status === "done" ? result : error;
      const detail = typeof text === "string" && text.trim() ? text : previous?.status === status ? previous.detail : "";
      results.set(id, { status, detail });
    }
  }
  return results;
}

/** 子 Agent id：spawnAgent 结果里的 id，用它关联右侧面板的真实节点 */
export function agentIdOf(part: ToolPart): string {
  const id = record(part.output).id;
  return typeof id === "string" ? id : "";
}

/** 右侧面板里的实时节点；历史记录没有节点树时为空，此时只用工具段字段 */
export function nodeOf(part: ToolPart, nodes: readonly AgentNode[]): AgentNode | null {
  const id = agentIdOf(part);
  return id ? (nodes.find((item) => item.id === id) ?? null) : null;
}

/**
 * 状态以实时节点为准（排队→执行中→完成会跟着走）；
 * 没有节点时退回工具结果里的派发时状态，绝不把「工具已返回」当成「专家已完成」。
 */
export function delegateStatusKey(part: ToolPart, node: AgentNode | null): DelegateStatusKey | "" {
  const live = node?.status;
  if (live && STATUS_KEYS[live]) {
    return STATUS_KEYS[live];
  }
  const state = part.state;
  if (state === "awaiting-approval") return "approval";
  if (state === "input-streaming") {
    return "spawning";
  }
  if (state === "error" || state === "denied") {
    return "error";
  }
  if (state === "cancelled" || state === "interrupted") {
    return "cancelled";
  }
  const output = record(part.output);
  if (output.started === false) return "blocked";
  if (typeof part.output === "string" && part.output.startsWith("expert unavailable:")) return "error";
  const reported = output.status;
  if (typeof reported === "string" && Object.hasOwn(STATUS_KEYS, reported)) {
    return STATUS_KEYS[reported]!;
  }
  return state === "running" ? "spawning" : "";
}
