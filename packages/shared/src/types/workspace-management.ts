export interface WorkspaceRepositoryState {
  id: string;
  path: string;
  relativePath: string;
  name: string;
  branch: string;
  head: string;
  dirtyFiles: string[];
  ownerId?: string;
  activeOperations: number;
  pinnedServices: string[];
  error?: string;
}

export interface WorkspaceChangeRecord {
  id: string;
  sessionId: string;
  repositoryId: string;
  repositoryName: string;
  /** Canonical Git root for locating this session's repositories without a workspace scan. */
  repositoryPath?: string;
  path: string;
  branch: string;
  head: string;
  source: "file" | "command";
  certainty: "confirmed" | "observed";
  at: number;
  /** Actual isolated repository for reviewing changes before merge-back. */
  executionPath?: string;
}

export interface WorkspaceOverview {
  workspaceId: string;
  root: string;
  repositories: WorkspaceRepositoryState[];
  changes: WorkspaceChangeRecord[];
  sessions: Array<{ id: string; title: string }>;
  error?: string;
  isolations?: Array<{ sessionId: string; source: string; target: string; state: "working" | "pending" | "conflict"; error?: string }>;
}

export interface WorkspaceActionResult {
  ok: boolean;
  error?: string;
}
/** A row is tied to the actual checkout and to this chat's recorded paths. */
export interface SessionRepositoryChange {
  repositoryId: string;
  name: string;
  repositoryPath: string;
  executionPath: string;
  branch: string;
  head: string;
  files: string[];
  additions: number;
  deletions: number;
  binaryFiles: number;
  error?: string;
}
export interface SessionRepositoryAction {
  workspaceId: string;
  sessionId: string;
  repositoryPath: string;
  executionPath: string;
  expectedBranch: string;
  expectedHead: string;
  action: "checkout" | "commit" | "push" | "handoff";
  branch?: string;
  model?: { providerId?: string; modelId?: string };
}
export interface SessionRepositoryActionResult extends WorkspaceActionResult {
  message?: string;
  aiNote?: string;
}
export interface WorkspaceManagementApi {
  sessionChanges(workspaceId: string, sessionId: string): Promise<SessionRepositoryChange[]>;
  sessionAction(request: SessionRepositoryAction): Promise<SessionRepositoryActionResult>;
  removeWorkcopy(workspaceId:string,sessionId:string):Promise<WorkspaceActionResult>;
  overview(workspaceId: string, sessionId?: string): Promise<WorkspaceOverview>;
  release(
    workspaceId: string,
    ownerId: string,
    path?: string,
  ): Promise<WorkspaceActionResult>;
  checkout(
    workspaceId: string,
    path: string,
    branch: string,
  ): Promise<WorkspaceActionResult>;
  diff(workspaceId: string, path: string, file: string): Promise<string>;
  createWorkcopy(
    workspaceId: string,
    sessionId: string,
    paths: string[],
  ): Promise<WorkspaceActionResult>;
}
