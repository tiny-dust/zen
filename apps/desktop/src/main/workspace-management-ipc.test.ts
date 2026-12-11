import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceOverview } from "@zen/shared";

const state = vi.hoisted(() => ({
  root: "", target: "", unrelated: "",
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  overview: vi.fn(), git: vi.fn(),
  organizationSaved: vi.fn(), organizationRead: vi.fn(),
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
vi.mock("./workspace-project-organization", () => ({
  readProjectOrganization: state.organizationRead, saveProjectOrganization: state.organizationSaved,
}));
import { registerWorkspaceManagementIpc } from "./workspace-management-ipc";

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

it("lists private changes under the source repository and keeps their actual review target", async () => {
  const result = await state.handlers.get("workspace-management:overview")?.({}, "workspace", "B") as WorkspaceOverview;
  expect(result.isolations).toMatchObject([{ sessionId: "B", state: "pending", target: state.target }]);
  expect(result.changes).toMatchObject([{ repositoryId: "source", sessionId: "B", executionPath: state.target, path: "index.ts" }]);
  expect(result.repositories).toMatchObject([{ id: "source", path: state.root }]);
});

it("keeps another session's private routes and globally dirty source repositories out of the current chat", async () => {
  const result = await state.handlers.get("workspace-management:overview")?.({}, "workspace", "A") as WorkspaceOverview;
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
  const result = await state.handlers.get("workspace-management:overview")?.({}, "workspace", "B") as WorkspaceOverview;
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
  const result = await state.handlers.get("workspace-management:overview")?.({}, "workspace", "B") as WorkspaceOverview;
  expect(result.repositories).toHaveLength(1);
  expect(result.repositories[0]).toMatchObject({ id: "source-child", path: source });
  expect(result.changes).toHaveLength(2);
  expect(result.changes.find(change => change.id === "private-change")).toMatchObject({ repositoryId: "source-child", sessionId: "B", executionPath: target });
  expect(result.isolations).toMatchObject([{ state: "conflict" }, { state: "pending" }]);
});

it("allows reviewing a registered private repository without permitting arbitrary paths", async () => {
  const diff = state.handlers.get("workspace-management:diff");
  await expect(diff?.({}, "workspace", state.target, "index.ts")).resolves.toContain("+isolated");
  await expect(diff?.({}, "workspace", temporary, "index.ts")).rejects.toThrow("仓库不属于");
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
