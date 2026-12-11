import { ipcMain } from "electron";
import { realpath, readFile, stat } from "node:fs/promises";
import { relative, isAbsolute, resolve, sep } from "node:path";
import type { SessionRepositoryAction, WorkspaceActionResult, WorkspaceProjectOrganization } from "@zen/shared";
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
import { launchWorkspaceProjectCommand } from "./workspace-project-launch";
import { getDb } from "./model-db-connection";
import { readProjectOrganization, saveProjectOrganization } from "./workspace-project-organization";
import type { WorkspaceProjectPlugin } from "@zen/shared";

async function rootOf(id: string): Promise<string> {
  if (typeof id !== "string") throw new Error("工作区无效");
  const root = getWorkspace(id)?.path;
  if (!root) throw new Error("工作区不存在或没有绑定目录");
  return realpath(root);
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
export async function readWorkspaceOverview(id: string, sessionId?: string) {
  const root = await rootOf(id);
  const group = listWorkspaceGroups().find((item) => item.id === id);
  if (
    sessionId &&
    !group?.sessions.some((session) => session.id === sessionId)
  )
    throw new Error("会话不属于工作区");
  const executionRoot = sessionId
    ? await resolveSessionWorktreeRoot(sessionId, root)
    : null;
  const overview = await getWorkspaceCoordinator().overview(
    id,
    executionRoot ?? root,
    sessionId,
  );
  const isolations = getAutomaticWorkspaceStates(overview.root).filter(item => !sessionId || item.sessionId === sessionId);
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
  if (sessionId) {
    const touched = new Set(overview.changes.map(change => change.repositoryId));
    overview.repositories = overview.repositories.filter(repo => touched.has(repo.id));
  }
  overview.changes.sort((a, b) => b.at - a.at);
  overview.sessions = (group?.sessions ?? []).map(({ id, title }) => ({
    id,
    title,
  }));
  return overview;
}

export function registerWorkspaceManagementIpc(
  isSessionBusy: (id: string) => boolean = () => false,
  broadcast: (channel: string, payload: unknown) => void = () => {},
): void {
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
  ipcMain.handle("workspace-management:projects", async (_event, id: string) => scanWorkspaceProjectCatalog(await rootOf(id)));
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
    "workspace-management:overview",
    (_event, id: string, sessionId?: string) => readWorkspaceOverview(id, sessionId),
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
    "workspace-management:diff",
    async (_event, id: string, path: string, file: string) => {
      const repo = await repoOf(id, path);
      const rel = relative(repo, resolve(repo, file));
      if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`))
        throw new Error("文件超出仓库范围");
      const tracked = await execFileAsync(
        "git",
        ["ls-files", "--error-unmatch", "--", file],
        { cwd: repo, timeout: 5000, maxBuffer: 512 * 1024, windowsHide: true },
      ).then(
        () => true,
        () => false,
      );
      const hasHead = await execFileAsync(
        "git",
        ["rev-parse", "--verify", "HEAD"],
        { cwd: repo, timeout: 5000, maxBuffer: 4096, windowsHide: true },
      ).then(
        () => true,
        () => false,
      );
      if (!tracked || !hasHead) {
        const target = await realpath(resolve(repo, file));
        const safe = relative(repo, target);
        if (isAbsolute(safe) || safe === ".." || safe.startsWith(`..${sep}`))
          throw new Error("文件超出仓库范围");
        const info = await stat(target);
        if (!info.isFile() || info.size > 512 * 1024)
          throw new Error("文件过大或不是文本文件，请在文件面板预览");
        const bytes = await readFile(target);
        if (bytes.includes(0)) return "Binary file (preview in Files panel)";
        const content = bytes.toString("utf8");
        const lines = content.split("\n");
        if (content.endsWith("\n")) lines.pop();
        // /dev/null here is unified-diff notation, never a platform file-system access.
        return `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => "+" + line).join("\n")}\n`;
      }
      const { stdout } = await execFileAsync(
        "git",
        ["diff", "HEAD", "--", file],
        { cwd: repo, timeout: 5000, maxBuffer: 512 * 1024, windowsHide: true },
      );
      return stdout;
    },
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
