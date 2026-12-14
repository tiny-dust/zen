import type { AgentSession, AgentSessionConfig } from "@vela/agent-core";

/** Main-process controls may be local test doubles or remote session proxies. */
export interface AgentSessionHandle {
  readonly sessionId: string;
  readonly agentTree: AgentSession["agentTree"];
  start(...args: Parameters<AgentSession["start"]>): Promise<void>;
  cancel(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  updatePermissionMode(...args: Parameters<AgentSession["updatePermissionMode"]>): Promise<void>;
  approve(...args: Parameters<AgentSession["approve"]>): Promise<void>;
  reject(...args: Parameters<AgentSession["reject"]>): Promise<void>;
  insert(...args: Parameters<AgentSession["insert"]>): ReturnType<AgentSession["insert"]>;
  canInsert(): ReturnType<AgentSession["canInsert"]>;
  getRunState(): ReturnType<AgentSession["getRunState"]>;
  resolveAsk(...args: Parameters<AgentSession["resolveAsk"]>): boolean | Promise<boolean>;
  retrySubAgent(...args: Parameters<AgentSession["retrySubAgent"]>): boolean | Promise<boolean>;
  cancelSubAgent(...args: Parameters<AgentSession["cancelSubAgent"]>): ReturnType<AgentSession["cancelSubAgent"]>;
}

export type SessionState = ReturnType<AgentSession["getRunState"]>;
export const IDLE_SESSION_STATE: SessionState = {
  runActive: false, paused: false, waitingApproval: false, waitingAskCount: 0, inserting: false,
};

export const BRIDGE_KEYS = [
  "browserBridge", "cuaBridge", "memoryBridge", "servicesBridge", "checkpointBridge", "managedServicesBridge", "mutationBridge", "modelHistoryStore",
  "discussionBridge", "teamBridge",
] as const;
export type BridgeKey = typeof BRIDGE_KEYS[number];
export type WorkerConfig = Omit<AgentSessionConfig,
  BridgeKey | "emit" | "modelFetch" | "approvalGate" | "summarizeHistory" | "resourceLock"
> & {
  bridges: Partial<Record<BridgeKey, string[]>>;
  hasModelFetch: boolean;
  hasApprovalGate: boolean;
};

export type AgentWorkerMessage =
  | { agent: 1; kind: "ready" }
  | { agent: 1; kind: "heartbeat" }
  | { agent: 1; kind: "fatal"; message: string }
  | { agent: 1; kind: "state"; state: SessionState; tree: AgentSession["agentTree"] }
  | { agent: 1; kind: "event"; event: Parameters<AgentSessionConfig["emit"]>[0] };
