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
export type WorkspaceReconnectResult =
  | { ok: true; path: string }
  | { ok: false; code: "cancelled" | "changed" | "in-use" | "duplicate" | "invalid" };
/** Declarative detector; manifests are data and never execute code from a workspace. */
export interface WorkspaceProjectPlugin {
  id: string;
  name: string;
  language: string;
  framework: string;
  icon: "node" | "vue" | "nuxt" | "java" | "spring" | "python" | "code";
  markers: string[];
  dependencies?: string[];
  /** Optional explicit commands for projects without package.json scripts. */
  commands?: Array<{ name: string; command: string; port?: number }>;
  builtin?: boolean;
}
export interface WorkspaceProject {
  /** Declared package or Maven artifact name, never inferred from a folder. */
  manifestName?: string;
  path: string;
  relativePath: string;
  name: string;
  repositoryPath: string;
  pluginId: string;
  language: string;
  framework: string;
  icon: WorkspaceProjectPlugin["icon"];
  /** Detector manifest and marker contents; changes require reviewing a shared runtime again. */
  fingerprint?: string;
  commands: Array<{ name: string; command: string; script?: string; port?: number }>;
}
/** Project directory and its owning Git checkout, never an authorization to run commands. */
export interface WorkspaceServiceCheckout {
  projectPath: string;
  path: string;
  root: string;
  branch?: string;
  head?: string;
}
export interface WorkspaceProjectScan {
  serviceCheckouts?: WorkspaceServiceCheckout[];
  projects: WorkspaceProject[];
  /** Canonical Git roots, including intermediate repositories without a runnable marker. */
  repositoryPaths?: string[];
  truncated: boolean;
  scannedDirectories: number;
}
/** Display-only snapshot. No process arguments, leases or authorization to control the listener. */
export interface WorkspaceLocalService {
  projectPath: string;
  ports: number[];
  pids: number[];
  /** A catalog command, only when the observed entry point identifies one script. */
  command?: string;
}
/** A bounded, read-only snapshot. Never exposes a path, descriptor, or a process command line. */
export interface WorkspaceLocalServiceLog {
  source: "file" | "unavailable";
  text: string;
}
/** A workspace-wide display arrangement; paths are relative to the workspace root. */
export interface WorkspaceProjectGroup {
  id: string;
  name: string;
  projectPaths: string[];
  pinned: boolean;
  collapsed: boolean;
  /** An explicit user toggle takes precedence over auto-expansion for the current session. */
  collapseSetByUser?: boolean;
}
export interface WorkspaceProjectOrganization {
  revision: number;
  groups: WorkspaceProjectGroup[];
  pinnedProjectPaths: string[];
  otherCollapsed: boolean;
  otherCollapseSetByUser?: boolean;
}
export type SaveProjectOrganizationResult =
  | { ok: true; value: WorkspaceProjectOrganization }
  | { ok: false; error: string; code: "conflict" | "invalid" };
export interface WorkspaceProjectLaunchRequest {
  workspaceId: string;
  /** Only session-bound callers redirect to their private checkout. */
  sessionId?: string;
  projectPath: string;
  /** A sibling Git worktree's project directory, revalidated by the host. */
  checkoutPath?: string;
  command: string;
  /** No implicit impact on another consumer. */
  choice?: "reuse" | "new-port";
  /** Legacy session launches only. The service panel never attests read-only access. */
  runtimePolicy?: "conservative" | "confirmed-read-only";
  /** Explicit local listener port when the scanner cannot infer one. */
  portOverride?: number;
}
export type WorkspaceProjectLaunchResult =
  | { ok: true; instanceId: string; ports: number[]; reused: boolean }
  | { ok: false; error: string; code: "cancelled" | "choice-required" | "trust-required" | "unsupported-port" | "conflict" | "invalid"; instanceId?: string; ports?: number[]; consumers?: string[] };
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
  /** Validate the saved binding before mounting panels that read the filesystem. */
  directory?(workspaceId: string): Promise<string>;
  reconnect?(workspaceId: string, expectedPath: string): Promise<WorkspaceReconnectResult>;
  projectOrganization(workspaceId: string): Promise<WorkspaceProjectOrganization>;
  saveProjectOrganization(workspaceId: string, organization: WorkspaceProjectOrganization): Promise<SaveProjectOrganizationResult>;
  onProjectOrganizationChange(handler: (workspaceId: string) => void): () => void;
  launchProjectCommand(request: WorkspaceProjectLaunchRequest): Promise<WorkspaceProjectLaunchResult>;
  projects(workspaceId: string): Promise<WorkspaceProjectScan>;
  localServices?(workspaceId: string): Promise<WorkspaceLocalService[]>;
  localServiceLogs?(workspaceId: string, projectPath: string, pid: number): Promise<WorkspaceLocalServiceLog>;
  projectPlugins(): Promise<WorkspaceProjectPlugin[]>;
  installProjectPlugin(plugin: WorkspaceProjectPlugin): Promise<WorkspaceActionResult>;
  removeProjectPlugin(id: string): Promise<WorkspaceActionResult>;
  sessionChanges(workspaceId: string, sessionId: string): Promise<SessionRepositoryChange[]>;
  sessionAction(request: SessionRepositoryAction): Promise<SessionRepositoryActionResult>;
  removeWorkcopy(workspaceId:string,sessionId:string):Promise<WorkspaceActionResult>;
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
  createWorkcopy(
    workspaceId: string,
    sessionId: string,
    paths: string[],
  ): Promise<WorkspaceActionResult>;
}
