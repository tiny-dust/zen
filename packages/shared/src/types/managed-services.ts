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
export interface ManagedServiceReleaseRequest { instanceId: string; consumerId: string }
export interface ManagedServiceStopRequest { instanceId: string; sessionId?: string }
export interface ManagedServiceAcknowledgeRequest { instanceId: string }
export type ManagedServiceErrorCode = "invalid-definition" | "not-found" | "dependency-cycle"
  | "port-conflict" | "health-timeout" | "startup-failed" | "cleanup-unconfirmed" | "conflict" | "validation-protected" | "internal";
export type ManagedServiceResult<T> = { ok: true; value: T }
  | { ok: false; error: string; code: ManagedServiceErrorCode; instanceId?: string; validation?: ManagedServiceValidation };

export interface ManagedServicesApi {
  definitions(scope: ManagedServiceScope): Promise<ManagedServiceResult<ManagedServiceDefinition[]>>;
  list(scope: ManagedServiceScope): Promise<ManagedServiceResult<ManagedServiceInstance[]>>;
  save(definition: ManagedServiceDefinition): Promise<ManagedServiceResult<ManagedServiceDefinition>>;
  remove(definitionId: string): Promise<ManagedServiceResult<void>>;
  acquire(request: ManagedServiceAcquireRequest): Promise<ManagedServiceResult<ManagedServiceInstance>>;
  release(request: ManagedServiceReleaseRequest): Promise<ManagedServiceResult<void>>;
  acknowledge(request: ManagedServiceAcknowledgeRequest): Promise<ManagedServiceResult<void>>;
  restart(request: ManagedServiceStopRequest): Promise<ManagedServiceResult<ManagedServiceInstance>>;
  stop(request: ManagedServiceStopRequest): Promise<ManagedServiceResult<void>>;
  protect(request: ManagedServiceProtectRequest): Promise<ManagedServiceResult<ManagedServiceValidation>>;
  renewValidation(request: ManagedServiceValidationRequest): Promise<ManagedServiceResult<ManagedServiceValidation>>;
  releaseValidation(request: ManagedServiceValidationRequest): Promise<ManagedServiceResult<void>>;
  onChange(callback: (instances: ManagedServiceInstance[]) => void): () => void;
}
