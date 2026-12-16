import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceOverview, WorkspaceProjectScan } from "@vela/shared";

const state = vi.hoisted(() => ({
  root: "", target: "", unrelated: "",
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  overview: vi.fn(), git: vi.fn(),
  organizationSaved: vi.fn(), organizationRead: vi.fn(),
  listeners: vi.fn(),
  logs: vi.fn(),
  isolations: [] as NonNullable<WorkspaceOverview["isolations"]>,
}));
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => state.handlers.set(name, handler) } }));
vi.mock("./workspace-control", () => ({ getWorkspaceCoordinator: () => ({ overview: state.overview }), withWorkspaceMutation: vi.fn() }));
vi.mock("./workspace-db", () => ({
  getWorkspace: () => ({ path: state.root }), getSession: vi.fn(),
  listWorkspaceGroups: () => [{ id: "workspace", sessions: [{ id: "A", title: "Source" }, { id: "B", title: "Conductor" }] }],
}));
vi.mock("./workspace-workcopies", () => ({
  workspaceExecutionRoots: async () => [state.root], createAggregateWorkcopy: vi.fn(), removeAggregateWorkcopy: vi.fn(),
}));
vi.mock("./session-worktree", () => ({ resolveSessionWorktreeRoot: async () => null }));
vi.mock("./workspace-auto-isolation", () => ({ getAutomaticWorkspaceStates: () => state.isolations }));
vi.mock("./git-exec", () => ({ execFileAsync: state.git }));
vi.mock("./model-db-connection", () => ({ getDb: () => ({}) }));
vi.mock("./workspace-listeners", () => ({ listWorkspaceListeners: state.listeners }));
vi.mock("./workspace-service-logs", () => ({ readServiceRedirections: state.logs }));
vi.mock("./workspace-project-organization", () => ({
  readProjectOrganization: state.organizationRead, saveProjectOrganization: state.organizationSaved,
}));
import { registerWorkspaceManagementIpc, readWorkspaceOverview } from "./workspace-management-ipc";

let temporary: string;
function overview(root: string): WorkspaceOverview {
  return {
    workspaceId: "workspace", root,
    repositories: [{ id: root === state.root ? "source" : "private", path: root, name: "auth", relativePath: ".", branch: "main", head: "abc", dirtyFiles: ["index.ts"], activeOperations: 0, pinnedServices: [] }],
    changes: root === state.target ? [{ id: "change", sessionId: "B", repositoryId: "private", repositoryName: "auth", path: "index.ts", branch: "main", head: "abc", source: "file", certainty: "confirmed", at: 1 }] : [], sessions: [],
  };
}
beforeEach(async () => {
  temporary = await realpath(await mkdtemp(join(tmpdir(), "zen-overview-")));
  state.root = temporary; state.target = temporary; state.unrelated = "";
  // Separate canonical directories are needed to prove registered targets are admitted.
  const { mkdir } = await import("node:fs/promises");
  state.root = join(temporary, "source"); state.target = join(temporary, "private");
  await mkdir(state.root); await mkdir(state.target);
  state.isolations = [{ sessionId: "B", source: state.root, target: state.target, state: "pending" }];
  state.handlers.clear(); state.overview.mockImplementation(async (_id: string, root: string, sessionId?: string) => {
    const result = overview(root);
    if (sessionId) {
      result.changes = result.changes.filter(change => change.sessionId === sessionId);
      result.repositories = result.repositories.filter(repo => result.changes.some(change => change.repositoryId === repo.id));
    }
    return result;
  });
  state.git.mockResolvedValue({ stdout: "diff --git a/index.ts b/index.ts\n+isolated\n" });
  state.organizationRead.mockReturnValue({ revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: true });
  state.organizationSaved.mockReturnValue({ ok: true, value: { revision: 1, groups: [], pinnedProjectPaths: [], otherCollapsed: true } });
  registerWorkspaceManagementIpc();
});
afterEach(async () => { await rm(temporary, { recursive: true, force: true }); vi.clearAllMocks(); });

it("rejects a missing workspace once with a stable code, and recovers when the directory returns", async () => {
  const directory = state.handlers.get("workspace-management:directory")!;
  state.root = join(temporary, "moved");
  for (const name of ["directory", "projects", "session-changes"]) {
    await expect(state.handlers.get("workspace-management:" + name)!({}, "workspace", "A"))
      .rejects.toThrow(/^WORKSPACE_DIRECTORY_MISSING$/);
  }
  expect(state.overview).not.toHaveBeenCalled();
  await mkdir(state.root);
  await expect(directory({}, "workspace")).resolves.toBe(state.root);
});

it("never reads changes from stale or unrelated session IDs", async () => {
  for (const action of ["session-changes"]) {
    await expect(state.handlers.get("workspace-management:" + action)!({}, "workspace", "draft"))
      .rejects.toThrow(/^WORKSPACE_SESSION_UNAVAILABLE$/);
  }
  expect(state.overview).not.toHaveBeenCalled();
});

it("polls fresh listeners against host catalog paths and invalidates them on workspace rebind", async () => {
  await writeFile(join(state.root, "package.json"), JSON.stringify({ scripts: { start: "node server.js" } }));
  const discover = state.handlers.get("workspace-management:local-services")!;
  await state.handlers.get("workspace-management:projects")!({}, "workspace");
  // The listener poll must not repeat the project walk, even if another project has appeared.
  await mkdir(join(state.root, "new"));
  await writeFile(join(state.root, "new", "package.json"), "{}");
  state.listeners.mockResolvedValueOnce([{ cwd: state.root, ports: [8099], pid: 25, argv: ["node", "server.js", "--token=private"] }]);
  await expect(discover({}, "workspace", [state.target])).resolves.toEqual([
    { projectPath: state.root, command: "npm run start", pids: [25], ports: [8099] },
  ]);
  expect(state.listeners).toHaveBeenCalledWith([state.root]);
  state.listeners.mockResolvedValueOnce([]);
  await expect(discover({}, "workspace")).resolves.toEqual([]);
  state.root = state.target;
  await expect(discover({}, "workspace")).resolves.toEqual([]);
  expect(state.listeners).toHaveBeenCalledTimes(2);
});

it("accepts nested launch roots but does not inspect unrelated repository directories", async () => {
  const parent = join(state.root, "parent");
  const app = join(parent, "console");
  for (const path of [parent, app, join(state.root, "unrelated")]) await mkdir(join(path, ".git"), { recursive: true });
  await writeFile(join(app, "package.json"), JSON.stringify({ scripts: { start: "node server.js" } }));
  state.listeners.mockResolvedValueOnce([{ cwd: parent, ports: [8023], pid: 59, argv: ["node", "console/server.js"] }]);
  await expect(state.handlers.get("workspace-management:local-services")!({}, "workspace"))
    .resolves.toEqual([{ projectPath: app, command: "npm run start", ports: [8023], pids: [59] }]);
  expect(state.listeners).toHaveBeenCalledWith([app], { repositoryRoots: new Set([state.root, parent]) });
});

it("only reads current in-scope listener output and rechecks workspace binding before returning it", async () => {
  await writeFile(join(state.root, "package.json"), JSON.stringify({ scripts: { start: "node server.js" } }));
  const logs = state.handlers.get("workspace-management:local-service-logs")!;
  state.listeners.mockResolvedValue([{ cwd: state.root, ports: [8099], pid: 25, argv: ["node", "server.js"] }]);
  const unavailable = { source: "unavailable", text: "" };
  await expect(logs({}, "workspace", state.target, 25)).resolves.toEqual(unavailable);
  await expect(logs({}, "workspace", state.root, 26)).resolves.toEqual(unavailable);
  await expect(logs({}, "workspace", state.root, "25")).resolves.toEqual(unavailable);
  expect(state.logs).not.toHaveBeenCalled();
  const output = { source: "file", text: "ready" };
  state.logs.mockResolvedValueOnce(output);
  await expect(logs({}, "workspace", state.root, 25)).resolves.toEqual(output);
  expect(state.logs).toHaveBeenCalledWith(state.root, 25);
  state.listeners.mockResolvedValueOnce([]);
  await expect(logs({}, "workspace", state.root, 25)).resolves.toEqual(unavailable);
  expect(state.logs).toHaveBeenCalledTimes(1);
  state.logs.mockImplementationOnce(async () => { state.root = state.target; return output; });
  await expect(logs({}, "workspace", state.root, 25)).resolves.toEqual(unavailable);
});

it("lists private changes under the source repository and keeps their actual review target", async () => {
  const result = await readWorkspaceOverview("workspace", "B") as WorkspaceOverview;
  expect(result.isolations).toMatchObject([{ sessionId: "B", state: "pending", target: state.target }]);
  expect(result.changes).toMatchObject([{ repositoryId: "source", sessionId: "B", executionPath: state.target, path: "index.ts" }]);
  expect(result.repositories).toMatchObject([{ id: "source", path: state.root }]);
});

it("keeps another session's private routes and globally dirty source repositories out of the current chat", async () => {
  const result = await readWorkspaceOverview("workspace", "A") as WorkspaceOverview;
  expect(result.repositories).toEqual([]);
  expect(result.changes).toEqual([]);
  expect(result.isolations).toEqual([]);
});

it("does not attribute a private route with no actual writes to its session", async () => {
  state.overview.mockImplementation(async (_id: string, root: string, sessionId?: string) => {
    const result = overview(root);
    result.changes = [];
    if (sessionId) result.repositories = [];
    return result;
  });
  const result = await readWorkspaceOverview("workspace", "B") as WorkspaceOverview;
  expect(result.repositories).toEqual([]);
  expect(result.changes).toEqual([]);
  expect(result.isolations).toEqual([]);
});

it("consolidates source and private changes and maps an umbrella conflict to the actual child review repository", async () => {
  const source = join(state.root, "auth");
  const target = join(state.target, "auth");
  await mkdir(source); await mkdir(target);
  state.isolations = [
    { sessionId: "B", source: state.root, target: state.target, state: "conflict", error: "child conflict" },
    { sessionId: "B", source, target, state: "pending" },
  ];
  state.overview.mockImplementation(async (_id: string, root: string, sessionId?: string) => {
    const result = overview(root);
    const privateRoot = root === state.target || root === target;
    result.repositories[0] = { ...result.repositories[0]!, id: privateRoot ? "private-child" : "source-child", path: privateRoot ? target : source };
    result.changes = [{
      id: privateRoot ? "private-change" : "source-change", sessionId: "B", repositoryId: privateRoot ? "private-child" : "source-child",
      repositoryName: "auth", path: privateRoot ? "private.ts" : "source.ts", branch: "main", head: "abc", source: "file", certainty: "confirmed", at: 1,
    }];
    if (sessionId) result.changes = result.changes.filter(change => change.sessionId === sessionId);
    return result;
  });
  const result = await readWorkspaceOverview("workspace", "B") as WorkspaceOverview;
  expect(result.repositories).toHaveLength(1);
  expect(result.repositories[0]).toMatchObject({ id: "source-child", path: source });
  expect(result.changes).toHaveLength(2);
  expect(result.changes.find(change => change.id === "private-change")).toMatchObject({ repositoryId: "source-child", sessionId: "B", executionPath: target });
  expect(result.isolations).toMatchObject([{ state: "conflict" }, { state: "pending" }]);
});

it("broadcasts a workspace change only after its shared organization is saved", async () => {
  const broadcast = vi.fn();
  registerWorkspaceManagementIpc(() => false, broadcast);
  const input = { revision: 0, groups: [], pinnedProjectPaths: [], otherCollapsed: true };
  const save = state.handlers.get("workspace-management:save-project-organization");
  await expect(save?.({}, "workspace", input)).resolves.toMatchObject({ ok: true, value: { revision: 1 } });
  expect(broadcast).toHaveBeenCalledWith("workspace-management:project-organization-changed", "workspace");
  state.organizationSaved.mockReturnValue({ ok: false, code: "conflict", error: "stale" });
  await expect(save?.({}, "workspace", input)).resolves.toMatchObject({ ok: false, code: "conflict" });
  expect(broadcast).toHaveBeenCalledTimes(1);
});

it("projects nested services into linked worktrees without granting launch or log access outside the workspace", async () => {
  const web = join(state.root, "packages", "web");
  const alt = join(state.target, "packages", "web");
  await mkdir(join(state.root, ".git"));
  await mkdir(web, { recursive: true });
  await writeFile(join(web, "package.json"), JSON.stringify({ scripts: { start: "node server.js" } }));
  state.git.mockResolvedValueOnce({ stdout: [
    "worktree " + state.root, "HEAD 123abc", "branch refs/heads/main", "",
    "worktree " + state.target, "HEAD abc987", "detached", "",
    "worktree " + join(state.target, "missing"), "prunable gone", "", "",
  ].join("\0") });
  const scan = await state.handlers.get("workspace-management:projects")!({}, "workspace") as WorkspaceProjectScan;
  expect(scan.projects.map(item => item.path)).toEqual([web]);
  expect(scan.serviceCheckouts).toMatchObject([
    { projectPath: web, path: web, branch: "main" }, { projectPath: web, path: alt, head: "abc987" },
  ]);
  state.listeners.mockResolvedValue([{ cwd: alt, ports: [7000], pid: 77, argv: ["node", "server.js"] }]);
  await expect(state.handlers.get("workspace-management:local-services")!({}, "workspace"))
    .resolves.toEqual([{ projectPath: alt, ports: [7000], pids: [77], command: "npm run start" }]);
  await expect(state.handlers.get("workspace-management:local-service-logs")!({}, "workspace", alt, 77))
    .resolves.toEqual({ source: "unavailable", text: "" });
  expect(state.logs).not.toHaveBeenCalled();
});
