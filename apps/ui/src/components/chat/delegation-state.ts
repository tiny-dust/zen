import type { ToolPart } from "@/components/chat/tool-part";
import type { AgentNode } from "@/stores/agents";

/**
 * 委派扇出的纯状态映射（对齐 Antumi `delegation-particles.ts` 的 LineState / fanoutMood）：
 * 一个 spawnAgent 工具段 = 一次派发，状态取右侧 Agents 面板的实时节点，缺失时退回工具段自身
 * 的真实字段。这里只做映射，不推断结果、不估算耗时。
 */
export type LineState = "queued" | "running" | "awaiting" | "completed" | "failed" | "cancelled";

/** 主会话节点的情绪：等待回答 > 仍在跑 > 失败 > 全部完成 */
export type FanoutMood = "running" | "awaiting" | "completed" | "failed";

/** 卡片状态文案 key（chat.delegate.status.*）；spawning 是工具尚未返回时的派发中 */
export type DelegateStatusKey =
  | "spawning"
  | "queued"
  | "waitingDeps"
  | "waitingUser"
  | "running"
  | "done"
  | "error"
  | "cancelled";

/** 子 Agent 状态（snake_case）→ 文案 key */
export const STATUS_KEYS: Record<string, DelegateStatusKey> = {
  queued: "queued",
  waiting_deps: "waitingDeps",
  waiting_user: "waitingUser",
  running: "running",
  done: "done",
  error: "error",
  cancelled: "cancelled",
};

/** 文案 key → 连线/卡片状态 */
export const STATUS_LINE: Record<DelegateStatusKey, LineState> = {
  spawning: "running",
  queued: "queued",
  waitingDeps: "queued",
  waitingUser: "awaiting",
  running: "running",
  done: "completed",
  error: "failed",
  cancelled: "cancelled",
};

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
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
  if (state === "input-streaming") {
    return "spawning";
  }
  if (state === "error" || state === "denied") {
    return "error";
  }
  if (state === "cancelled" || state === "interrupted") {
    return "cancelled";
  }
  const reported = record(part.output).status;
  if (typeof reported === "string" && STATUS_KEYS[reported]) {
    return STATUS_KEYS[reported];
  }
  return state === "running" ? "running" : "";
}

/** 一次派发在扇出里的连线状态；文档里没有结论时只当「已派发、未完成」 */
export function lineStateOf(key: DelegateStatusKey | ""): LineState {
  return key ? STATUS_LINE[key] : "queued";
}

export function fanoutMood(states: readonly LineState[]): FanoutMood {
  if (states.includes("awaiting")) {
    return "awaiting";
  }
  if (states.some((state) => state === "running" || state === "queued")) {
    return "running";
  }
  return states.includes("failed") ? "failed" : "completed";
}

export function lineOver(state: LineState): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}
