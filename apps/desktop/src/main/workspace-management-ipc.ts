import { BrowserWindow, ipcMain } from "electron";
import { access, constants, realpath, stat } from "node:fs/promises";
import { dirname, relative, isAbsolute, resolve, sep } from "node:path";
import type { SessionRepositoryAction, WorkspaceActionResult, WorkspaceLocalService, WorkspaceOverview, WorkspaceProject, WorkspaceProjectOrganization, WorkspaceProjectPlugin } from "@vela/shared";
import { readSessionRepositoryChanges, runSessionRepositoryAction } from "./session-repository-actions";
import {
  getWorkspaceCoordinator,
  withWorkspaceMutation,
} from "./workspace-control";
import { getWorkspace, getSession, listWorkspaceGroups } from "./workspace-db";
import { execFileAsync } from "./git-exec";
import {
  createAggregateWorkcopy,
  workspaceExecutionRoots,
  removeAggregateWorkcopy,
} from "./workspace-workcopies";
import { resolveSessionWorktreeRoot } from "./session-worktree";
import { getAutomaticWorkspaceStates } from "./workspace-auto-isolation";
import { inside } from "./workspace-repository-state";
import { installProjectPlugin, listProjectPlugins, removeProjectPlugin, scanWorkspaceProjectCatalog } from "./workspace-project-plugins";
import { serviceCheckoutCatalog } from "./workspace-service-checkouts";
import { discoverWorkspaceLocalServices } from "./workspace-local-services";
import { readServiceRedirections } from "./workspace-service-logs";
import { launchWorkspaceProjectCommand } from "./workspace-project-launch";
import { getDb } from "./model-db-connection";
import { readProjectOrganization, saveProjectOrganization } from "./workspace-project-organization";
import { reconnectWorkspace } from "./workspace-reconnect";
import { showOpenDialogSafe } from "./dialog-safe";

async function rootOf(id: string): Promise<string> {
  if (typeof id !== "string") throw new Error("工作区无效");
  const root = getWorkspace(id)?.path;
  if (!root) throw new Error("工作区不存在或没有绑定目录");
  try {
    const path = await realpath(root);
    if (!(await stat(path)).isDirectory()) throw new Error("WORKSPACE_DIRECTORY_MISSING");
    // POSIX directory traversal also requires execute permission. Windows checks read access.
    await access(path, process.platform === "win32" ? constants.R_OK : constants.R_OK | constants.X_OK);
    return path;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error("WORKSPACE_DIRECTORY_MISSING");
    if (code === "EACCES" || code === "EPERM") throw new Error("WORKSPACE_DIRECTORY_DENIED");
    throw error;
  }
}
async function repoOf(workspaceId: string, path: string): Promise<string> {
  const canonical = await realpath(path);
  const sourceRoot = await rootOf(workspaceId);
  const automaticRoots = getAutomaticWorkspaceStates(sourceRoot).map(item => item.target);
  for (const root of [...await workspaceExecutionRoots(workspaceId), ...automaticRoots]) {
    const rel = relative(root, canonical);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) continue;
    const overview = await getWorkspaceCoordinator().overview(
      workspaceId,
      root,
    );
    if (overview.repositories.some((repo) => repo.path === canonical))
      return canonical;
  }
  throw new Error("仓库不属于工作区或已登记工作副本");
}
async function result(
  action: () => Promise<unknown>,
): Promise<WorkspaceActionResult> {
  try {
    await action();
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "操作失败",
    };
  }
}
export async function readWorkspaceOverview(id: string, sessionId?: string): Promise<WorkspaceOverview> {
  const root = await rootOf(id);
  const group = listWorkspaceGroups().find((item) => item.id === id);
  const sessions = (group?.sessions ?? []).map(({ id, title }) => ({ id, title }));
  // Opening a draft or recovering from a stale selection only needs the session picker.
  if (!sessionId) return { workspaceId: id, root, sessions, repositories: [], changes: [], isolations: [] };
  if (!sessions.some(session => session.id === sessionId)) throw new Error("WORKSPACE_SESSION_UNAVAILABLE");
  const executionRoot = await resolveSessionWorktreeRoot(sessionId, root);
  const overview = await getWorkspaceCoordinator().overview(
    id,
    executionRoot ?? root,
    sessionId,
  );
  const isolations = getAutomaticWorkspaceStates(overview.root).filter(item => item.sessionId === sessionId);
  overview.isolations = [];
  const changeIds = new Set(overview.changes.map(change => change.id));
  for (const isolation of isolations) {
    const isolated = await getWorkspaceCoordinator().overview(id, isolation.target, isolation.sessionId);
    let hasChanges = false;
    for (const privateRepo of isolated.repositories) {
      const changes = isolated.changes.filter(change => change.repositoryId === privateRepo.id);
      if (!changes.length || !inside(isolation.target, privateRepo.path)) continue;
      const sourcePath = await realpath(resolve(isolation.source, relative(isolation.target, privateRepo.path)));
      if (!inside(isolation.source, sourcePath)) continue;
      let source = overview.repositories.find(repo => repo.path === sourcePath);
      if (!source) {
        // Session filtering can leave the source absent until private records are mapped.
        const sourceOverview = await getWorkspaceCoordinator().overview(id, sourcePath);
        source = sourceOverview.repositories.find(repo => repo.path === sourcePath);
        if (!source) continue;
        overview.repositories.push(source);
      }
      hasChanges = true;
      for (const change of changes) {
        if (changeIds.has(change.id)) continue;
        changeIds.add(change.id);
        overview.changes.push({
          ...change, repositoryId: source.id, repositoryName: source.name,
          repositoryPath: source.path, executionPath: privateRepo.path,
        });
      }
    }
    if (hasChanges) overview.isolations.push(isolation);
  }
  const touched = new Set(overview.changes.map(change => change.repositoryId));
  overview.repositories = overview.repositories.filter(repo => touched.has(repo.id));
  overview.changes.sort((a, b) => b.at - a.at);
  overview.sessions = sessions;
  return overview;
}

export function registerWorkspaceManagementIpc(
  isSessionBusy: (id: string) => boolean = () => false,
  broadcast: (channel: string, payload: unknown) => void = () => {},
): void {
  ipcMain.handle("workspace-management:directory", (_event, id: string) => rootOf(id));
  ipcMain.handle("workspace-management:reconnect", (event, id: string, expectedPath: string) =>
    reconnectWorkspace(id, expectedPath, async () => {
      const parent = BrowserWindow.fromWebContents(event.sender);
      const result = await showOpenDialogSafe(parent, {
        title: "重新选择工作区所在目录",
        properties: ["openDirectory"],
      });
      return result.canceled ? undefined : result.filePaths[0];
    }, isSessionBusy));
  ipcMain.handle("workspace-management:project-organization", async (_event, id: string) => {
    await rootOf(id);
    return readProjectOrganization(getDb(), id);
  });
  ipcMain.handle("workspace-management:save-project-organization", async (_event, id: string, organization: WorkspaceProjectOrganization) => {
    await rootOf(id);
    const saved = saveProjectOrganization(getDb(), id, organization);
    if (saved.ok) broadcast("workspace-management:project-organization-changed", id);
    return saved;
  });
  // Poll only listeners. Project paths must come from the host catalog for the current canonical root.
  const catalogs = new Map<string, { root: string; projects: WorkspaceProject[]; parentRoots: Set<string>; pending?: Promise<WorkspaceLocalService[]> }>();
  async function readCatalog(id: string, root: string) {
    const scan = await scanWorkspaceProjectCatalog(root);
    const { checkouts, additional } = await serviceCheckoutCatalog(scan);
    catalogs.delete(id);
    if (catalogs.size >= 12) catalogs.delete(catalogs.keys().next().value!);
    const projectPaths = new Set(scan.projects.map(project => project.path));
    const parentRoots = new Set<string>();
    // Include only known roots that actually contain a catalogued app, never unrelated repositories.
    const candidates = new Set([root, ...(scan.repositoryPaths ?? [])]);
    for (const path of projectPaths) {
      for (let dir = dirname(path); inside(root, dir); dir = dirname(dir)) {
        if (candidates.has(dir) && !projectPaths.has(dir)) parentRoots.add(dir);
        if (dir === root || dir === dirname(dir)) break;
      }
    }
    for (const item of additional) if (item.repositoryPath !== item.path) parentRoots.add(item.repositoryPath);
    catalogs.set(id, { root, projects: scan.projects.concat(additional), parentRoots });
    return { ...scan, serviceCheckouts: checkouts };
  }
  ipcMain.handle("workspace-management:projects", async (_event, id: string) => readCatalog(id, await rootOf(id)));
  async function currentListeners(id: string) {
    const root = await rootOf(id);
    if (catalogs.get(id)?.root !== root) await readCatalog(id, root);
    const catalog = catalogs.get(id);
    if (!catalog || catalog.root !== root) return [];
    catalog.pending ??= discoverWorkspaceLocalServices(catalog.projects, catalog.parentRoots).finally(() => { catalog.pending = undefined; });
    const snapshot = await catalog.pending;
    return catalogs.get(id) === catalog && await rootOf(id) === root ? snapshot : [];
  }
  ipcMain.handle("workspace-management:local-services", (_event, id: string) => currentListeners(id));
  ipcMain.handle("workspace-management:local-service-logs", async (_event, id: string, projectPath: string, pid: number) => {
    const unavailable = { source: "unavailable", text: "" };
    if (typeof projectPath !== "string" || !Number.isSafeInteger(pid) || pid <= 0) return unavailable;
    const services = await currentListeners(id);
    const catalog = catalogs.get(id);
    if (!catalog || !inside(catalog.root, projectPath) || !services.some(row => row.projectPath === projectPath && row.pids.includes(pid))) return unavailable;
    const result = await readServiceRedirections(projectPath, pid);
    return catalogs.get(id) === catalog && await rootOf(id) === catalog.root ? result : unavailable;
  });
  ipcMain.handle("workspace-management:project-plugins", () => listProjectPlugins());
  ipcMain.handle("workspace-management:install-project-plugin", (_event, plugin: WorkspaceProjectPlugin) => result(() => installProjectPlugin(plugin)));
  ipcMain.handle("workspace-management:remove-project-plugin", (_event, id: string) => result(() => removeProjectPlugin(id)));
  ipcMain.handle("workspace-management:launch-project-command", (_event, request) => launchWorkspaceProjectCommand(request));
  ipcMain.handle("workspace-management:session-changes", (_event, id: string, sessionId: string) => {
    if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("会话无效");
    return readSessionRepositoryChanges(readWorkspaceOverview, id, sessionId);
  });
  ipcMain.handle("workspace-management:session-action", (_event, request: SessionRepositoryAction) =>
    runSessionRepositoryAction(readWorkspaceOverview, request, isSessionBusy));
  ipcMain.handle(
    "workspace-management:remove-workcopy",
    (_event, id: string, sessionId: string) =>
      result(async () => {
        await rootOf(id);
        if (
          isSessionBusy(sessionId) ||
          getWorkspaceCoordinator().hasActiveOperations(sessionId)
        )
          throw new Error("会话或终端正在执行，请先停止再移除工作副本");
        await removeAggregateWorkcopy(id, sessionId);
      }),
  );
  ipcMain.handle(
    "workspace-management:release",
    (_event, id: string, ownerId: string, path?: string) =>
      result(async () => {
        const root = await rootOf(id);
        if (path) await repoOf(id, path);
        if (typeof ownerId !== "string" || !ownerId.trim())
          throw new Error("占用会话无效");
        // Explicit user handoff never edits files and still refuses active operations.
        if (path) await getWorkspaceCoordinator().release(ownerId, path);
        else {
          const overview = await getWorkspaceCoordinator().overview(id, root);
          for (const repo of overview.repositories)
            await getWorkspaceCoordinator().release(ownerId, repo.path);
        }
      }),
  );
  ipcMain.handle(
    "workspace-management:checkout",
    (_event, id: string, path: string, branch: string) =>
      result(async () => {
        const repo = await repoOf(id, path);
        if (
          typeof branch !== "string" ||
          !branch.trim() ||
          branch.startsWith("-")
        )
          throw new Error("分支名称无效");
        await withWorkspaceMutation(
          { ownerId: "manual", workspaceRoot: repo, kind: "branch" },
          async () => {
            await execFileAsync("git", ["checkout", branch], {
              cwd: repo,
              timeout: 30_000,
              maxBuffer: 1024 * 1024,
              windowsHide: true,
            });
          },
        );
      }),
  );
  ipcMain.handle(
    "workspace-management:create-workcopy",
    (_event, id: string, sessionId: string, paths: string[]) =>
      result(async () => {
        await rootOf(id);
        if (
          isSessionBusy(sessionId) ||
          getWorkspaceCoordinator().hasActiveOperations(sessionId)
        )
          throw new Error("会话正在执行，请先停止再创建工作副本");
        if (getSession(sessionId)?.session.workspaceId !== id)
          throw new Error("会话不属于工作区");
        await createAggregateWorkcopy(id, sessionId, paths);
      }),
  );
}
