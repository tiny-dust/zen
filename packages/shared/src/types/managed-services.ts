export const DEFAULT_SERVICE_STARTUP_TIMEOUT_MS = 60_000;

/** Saved or recognized package-script recipes. Trust is a user contract, not an OS sandbox. */
export interface ManagedServiceDefinition {
  id: string;
  workspaceId: string;
  workspaceRoot: string;
  repositoryPath: string;
  name: string;
  command: string;
  cwd?: string;
  ports: number[];
  dependencies: string[];
  sourcePolicy: "runtime" | "codegen" | "unknown";
  trusted: boolean;
  configurationVersion?: string;
  keepAlive?: boolean;
  /** A bounded package-script match; revalidate its script before every transparent acquisition. */
  autoDetected?: boolean;
  health?: {
    type: "tcp" | "http";
    port?: number;
    host?: string;
    url?: string;
    timeoutMs?: number;
    intervalMs?: number;
  };
}

export type ManagedServiceStatus = "reserved" | "starting" | "ready" | "unhealthy"
  | "stopping" | "cleanup-unconfirmed" | "failed" | "exited" | "unknown";

/** Memory-only, expiring protection of one running service and its dependencies. */
export interface ManagedServiceValidation {
  id: string;
  instanceId: string;
  ownerSessionId: string;
  scope: "run" | "session";
  expiresAt: number;
  reason?: string;
}
export interface ManagedServiceProtectRequest {
  instanceId: string;
  sessionId: string;
  scope?: ManagedServiceValidation["scope"];
  ttlMs?: number;
  reason?: string;
}
export interface ManagedServiceValidationRequest { id: string; sessionId: string }

export interface ManagedServiceInstance {
  id: string;
  definitionId: string;
  workspaceId: string;
  repositoryPath: string;
  cwd: string;
  name: string;
  command: string;
  status: ManagedServiceStatus;
  ports: number[];
  pids: number[];
  /** Missing on older records means owned. External listeners are observed, never signaled. */
  ownership?: "owned" | "external";
  /** Explicit stop/restart has a verified native control path. Automatic cleanup never takes over external services. */
  controllable?: boolean;
  creatorSessionId: string;
  consumers: string[];
  output: string;
  /** Display only. Observed sockets never grant leases, reserve ports or identify stop targets. */
  listeners?: { ports: number[]; pids: number[] };
  /** Live capability of this generation only. Not restored from persisted logs. */
  terminal?: "available" | "waiting";
  error?: string;
  startedAt: number;
  stoppedAt?: number;
  /** Old PIDs are evidence only: recovery never assumes ownership. */
  processId?: number;
  configurationKey: string;
  version?: { branch?: string; head?: string; dirty?: boolean; error?: string };
  validation?: ManagedServiceValidation;
}

export interface ManagedServiceScope { workspaceId: string; sessionId?: string }
export interface ManagedServiceAcquireRequest { definitionId: string; consumerId: string; sessionId?: string }
/** Only the desktop service panel uses this scope. The host owns the lease identity. */
export interface WorkspaceServiceAcquireRequest { workspaceId: string; definitionId: string }
export interface ManagedServiceReleaseRequest { instanceId: string; consumerId: string }
export interface ManagedServiceStopRequest {
  instanceId: string;
  sessionId?: string;
  workspaceId?: string;
  cancelStartupOnly?: boolean;
  /** Only a user-confirmed retry after stop-timeout for this same generation. */
  force?: boolean;
}
/** A single visible service row represents these generations, never another checkout. */
export function managedServiceHistoryKey(instance: ManagedServiceInstance): string {
  return JSON.stringify([instance.workspaceId, instance.definitionId, instance.cwd]);
}

/** Older external observations retained the last listener PIDs even after detaching. */
export function isCompletedServiceRecord(instance: ManagedServiceInstance): boolean {
  return (instance.status === "exited" || instance.status === "failed")
    && (instance.ownership === "external" || instance.pids.length === 0);
}

export interface ManagedServiceAcknowledgeRequest {
  instanceId: string;
  workspaceId?: string;
  sessionId?: string;
  /** Only the completed records shown in the deletion confirmation. Omit for legacy single-instance recovery. */
  completedIds?: string[];
}
export type ManagedServiceErrorCode = "invalid-definition" | "not-found" | "dependency-cycle"
  | "port-conflict" | "cancelled" | "health-timeout" | "startup-failed" | "stop-timeout" | "cleanup-unconfirmed" | "conflict" | "validation-protected" | "internal";
export type ManagedServiceResult<T> = { ok: true; value: T }
  | { ok: false; error: string; code: ManagedServiceErrorCode; instanceId?: string; validation?: ManagedServiceValidation };

export type ManagedServiceTerminalRequest = {
  workspaceId: string;
  instanceId: string;
} & ({ type: "input"; data: string } | { type: "resize"; cols: number; rows: number });

export interface ManagedServicesApi {
  terminal(request: ManagedServiceTerminalRequest): Promise<ManagedServiceResult<void>>;
  definitions(scope: ManagedServiceScope): Promise<ManagedServiceResult<ManagedServiceDefinition[]>>;
  list(scope: ManagedServiceScope): Promise<ManagedServiceResult<ManagedServiceInstance[]>>;
  save(definition: ManagedServiceDefinition): Promise<ManagedServiceResult<ManagedServiceDefinition>>;
  remove(definitionId: string): Promise<ManagedServiceResult<void>>;
  acquire(request: ManagedServiceAcquireRequest | WorkspaceServiceAcquireRequest): Promise<ManagedServiceResult<ManagedServiceInstance>>;
  release(request: ManagedServiceReleaseRequest): Promise<ManagedServiceResult<void>>;
  acknowledge(request: ManagedServiceAcknowledgeRequest): Promise<ManagedServiceResult<void>>;
  restart(request: ManagedServiceStopRequest): Promise<ManagedServiceResult<ManagedServiceInstance>>;
  stop(request: ManagedServiceStopRequest): Promise<ManagedServiceResult<void>>;
  protect(request: ManagedServiceProtectRequest): Promise<ManagedServiceResult<ManagedServiceValidation>>;
  renewValidation(request: ManagedServiceValidationRequest): Promise<ManagedServiceResult<ManagedServiceValidation>>;
  releaseValidation(request: ManagedServiceValidationRequest): Promise<ManagedServiceResult<void>>;
  onChange(callback: (instances: ManagedServiceInstance[]) => void): () => void;
}
