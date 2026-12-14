import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath } from "node:fs/promises";
import { resolve, relative, isAbsolute, sep } from "node:path";
import type { ManagedServiceDefinition, WorkspaceProjectLaunchRequest, WorkspaceProjectLaunchResult } from "@vela/shared";
import { getSessionRecord, getWorkspace } from "./workspace-db";
import { getManagedServicesManager } from "./managed-services-ipc";
import { managedServicePortAvailable } from "./managed-services-process";
import { getAutomaticWorkspaceStates } from "./workspace-auto-isolation";
import { withWorkspaceMutation } from "./workspace-control";
import { scanWorkspaceProjects } from "./workspace-project-plugins";
import { discoverManagedServiceCommand } from "./managed-services-command";
import { readWorkspaceOverview } from "./workspace-management-ipc";
import { getSessionWorktree } from "./session-worktree";
import { knownProjectRuntime, matchesProjectCommand, projectCommandOnPort } from "./workspace-project-runtime";
import { resolveAggregateWorkcopyRoot } from "./workspace-workcopies";

const git = promisify(execFile);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const failure = (error: string, code: "conflict" | "invalid" | "unsupported-port" = "conflict"): WorkspaceProjectLaunchResult => ({ ok: false, code, error });
const running = new Set(["reserved", "starting", "ready", "unhealthy", "stopping", "cleanup-unconfirmed", "unknown"]);

/** Main-process gate: the scanner owns the command catalog, the manager owns processes. */
export async function launchWorkspaceProjectCommand(request: WorkspaceProjectLaunchRequest): Promise<WorkspaceProjectLaunchResult> {
  try {
    const session = getSessionRecord(request.sessionId);
    const rootPath = getWorkspace(request.workspaceId)?.path;
    if (!session || session.archived || session.workspaceId !== request.workspaceId || !rootPath) return failure("会话不属于此工作区", "invalid");
    const root = await realpath(rootPath);
    const project = (await scanWorkspaceProjects(root, request.projectPath)).find(item => item.path === request.projectPath);
    const command = project?.commands.find(item => item.command === request.command);
    if (!project || !command?.command) return failure("项目或脚本已变化，请刷新工作区", "invalid");
    if (request.portOverride !== undefined && (!Number.isInteger(request.portOverride) || request.portOverride < 1 || request.portOverride > 65535))
      return failure("端口必须为 1–65535 的整数", "invalid");
    const manager = getManagedServicesManager();
    const listed = await manager.list({ workspaceId: request.workspaceId });
    if (!listed.ok) return failure(listed.error);
    const matches = listed.value.filter(item => running.has(item.status) && matchesProjectCommand(project, command, item));
    const existing = matches.find(item => item.ports.includes(request.portOverride ?? command.port ?? 0)) ?? matches[0];
    const definitions = await manager.definitions({ workspaceId: request.workspaceId });
    if (!definitions.ok) return failure(definitions.error);
    const existingDefinition = existing ? definitions.value.find(item => item.id === existing.definitionId) : undefined;
    const originalPort = request.portOverride ?? command.port ?? existing?.ports[0];
    const otherConsumers = existing?.consumers.filter(id => id !== request.sessionId && !id.startsWith("keepalive:")) ?? [];
    const liveConsumers = otherConsumers.filter(id => !getSessionRecord(id)?.archived);
    const knownRuntime = knownProjectRuntime(project, command, command.command, originalPort);
    const autoRuntime = await discoverManagedServiceCommand({ command: command.command, cwd: project.path }, request.workspaceId, [root]);
    const needsReview = !knownRuntime && (!autoRuntime || !originalPort) && !existingDefinition?.trusted;
    if (existing && !existingDefinition?.trusted && liveConsumers.length)
      return failure("此服务按未知写入命令启动，不能跨会话复用。请先停止服务，再确认只读运行并重新启动");
    if (existing && !existing.ports.length && liveConsumers.length)
      return failure("运行服务没有已验证的监听端口，不能跨会话复用；请停止后配置端口并重启");
    if (needsReview && !request.runtimePolicy)
      return { ok: false, code: "trust-required", error: "此命令可能修改源码。请选择保守启动，或确认它只读取源码并提供端口后共享" };
    if (needsReview && request.runtimePolicy === "confirmed-read-only" && !originalPort)
      return { ok: false, code: "trust-required", error: "共享服务必须填写监听端口，以验证进程归属" };
    if (existingDefinition?.trusted && existingDefinition.configurationVersion && project.fingerprint && existingDefinition.configurationVersion !== project.fingerprint
      && existingDefinition.configurationVersion !== autoRuntime?.configurationVersion)
      return failure("项目检测信息已变化，请停止旧服务并重新确认启动命令");
    let targetBranch: string | undefined;
    let fingerprint = project.fingerprint;
    let executionPath = project.path;
    let executionRepo = project.repositoryPath;
    let executionRoot = root;
    if (existing) {
      if (liveConsumers.length && !request.choice) return { ok: false, code: "choice-required", error: "其他会话正在使用此服务，请选择复用或新端口启动", instanceId: existing.id, ports: existing.ports, consumers: liveConsumers };
      // Only an existing checkout requires comparing branches. A first launch should
      // not wait for a complete Git overview of every change in a large workspace.
      const worktree = getSessionWorktree(request.sessionId);
      targetBranch = (worktree?.repoPath === project.repositoryPath ? worktree.branch : undefined)
        || (await readWorkspaceOverview(request.workspaceId, request.sessionId)).changes.find(change =>
          change.repositoryPath === project.repositoryPath && change.sessionId === request.sessionId)?.branch
        || (await git("git", ["branch", "--show-current"], { cwd: project.repositoryPath, timeout: 5000, maxBuffer: 4096, windowsHide: true }).then(result => result.stdout.trim(), () => ""));
      if (liveConsumers.length && request.choice === "reuse" && targetBranch && existing.version?.branch && targetBranch !== existing.version.branch)
        return failure("当前会话目标分支与运行服务的分支不同，不能复用；请在隔离工作副本上选择新端口");
      if (liveConsumers.length && request.choice === "new-port" && targetBranch && existing.version?.branch && targetBranch !== existing.version.branch) {
        const aggregate = worktree ? null : await resolveAggregateWorkcopyRoot(request.sessionId, root);
        const isolation = getAutomaticWorkspaceStates(root).find(item => item.sessionId === request.sessionId && item.state === "working"
          && (item.source === project.repositoryPath || item.source === root));
        const copyRoot = (worktree?.repoPath === project.repositoryPath ? worktree.worktreePath : null) || aggregate || isolation?.target;
        if (!copyRoot) return failure("现有服务仍在旧分支运行；此会话尚无分支独立的工作树。自动文件隔离会回迁到源分支，不能用来运行另一分支的服务；请先为会话创建工作树");
        const sourceBase = worktree?.repoPath === project.repositoryPath ? project.repositoryPath : aggregate ? root : isolation?.source ?? root;
        const suffix = relative(sourceBase, project.path);
        if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith(`..${sep}`)) return failure("项目不属于可用隔离目录");
        executionRoot = await realpath(copyRoot);
        executionRepo = sourceBase === project.repositoryPath ? executionRoot : await realpath(resolve(executionRoot, relative(sourceBase, project.repositoryPath)));
        executionPath = await realpath(resolve(executionRoot, suffix));
        const actualBranch = await git("git", ["branch", "--show-current"], { cwd: executionRepo, timeout: 5000, maxBuffer: 4096, windowsHide: true }).then(result => result.stdout.trim(), () => "");
        if (actualBranch !== targetBranch) return failure("会话工作树分支与目标分支不一致，请先在工作树面板切换分支");
        const isolated = (await scanWorkspaceProjects(executionRoot, executionPath)).find(item => item.path === executionPath);
        if (!isolated || isolated.pluginId !== project.pluginId || !isolated.commands.some(entry =>
          entry.command === request.command && entry.script === command.script))
          return failure("隔离副本中的脚本与源项目不同，请刷新并检查独立工作副本");
        fingerprint = isolated.fingerprint;
      }
      const branchChange = !!(targetBranch && existing.version?.branch && targetBranch !== existing.version.branch);
      if (request.choice !== "new-port" && (!branchChange || liveConsumers.length)) {
        if (request.portOverride && !existing.ports.includes(request.portOverride)) return failure("当前实例监听其他端口，请选择新端口启动或先停止该实例");
        for (const consumerId of otherConsumers) if (!liveConsumers.includes(consumerId)) {
          const released = await manager.release({ instanceId: existing.id, consumerId }); if (!released.ok) return failure(released.error);
        }
        const acquired = await manager.acquire({ definitionId: existing.definitionId, consumerId: request.sessionId, sessionId: request.sessionId }, request.workspaceId);
        return acquired.ok ? { ok: true, instanceId: acquired.value.id, ports: acquired.value.ports, reused: true } : failure(acquired.error);
      }
    }
    let port = originalPort;
    if (request.choice === "new-port") {
      if (!port || !projectCommandOnPort(project, command, port))
        return failure("此脚本没有可安全改写的端口参数，请在服务配置中单独添加命令", "unsupported-port");
      let candidate = port + 1;
      while (candidate <= Math.min(port + 100, 65535) && !await managedServicePortAvailable(candidate)) candidate++;
      if (candidate > Math.min(port + 100, 65535)) return failure("附近没有可用端口");
      port = candidate;
    }
    const launchCommand = port && port !== command.port
      ? projectCommandOnPort(project, command, port) ?? command.command : command.command;
    // A former session's process cannot be replaced under a different branch while it is still pinned.
    const sourceVersion = existing?.version?.branch;
    if (existing && !liveConsumers.length
      && targetBranch && sourceVersion && sourceVersion !== targetBranch && request.choice !== "new-port") {
      const pendingIsolation = getAutomaticWorkspaceStates(root).find(item => item.source === project.repositoryPath && item.state !== "working");
      if (pendingIsolation) return failure("此仓库有等待回迁或冲突的隔离改动，先处理后再切换分支");
      const status = await git("git", ["status", "--porcelain"], { cwd: project.repositoryPath, timeout: 5000, maxBuffer: 512 * 1024, windowsHide: true });
      if (status.stdout.trim()) return failure("仓库有未提交改动，已保留原分支和服务；请先提交或处理改动");
      const stopped = await manager.stop({ instanceId: existing.id, sessionId: request.sessionId });
      if (!stopped.ok) return failure(stopped.error);
      await withWorkspaceMutation({ ownerId: request.sessionId, workspaceRoot: project.repositoryPath, kind: "branch" }, async () => {
        await git("git", ["checkout", targetBranch], { cwd: project.repositoryPath, timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true });
      });
    }
    const auto = await discoverManagedServiceCommand({ command: launchCommand, cwd: executionPath }, request.workspaceId, [executionRoot]);
    const runtime = request.runtimePolicy !== "conservative" && (!!auto && !!port || knownProjectRuntime(project, command, launchCommand, port) || request.runtimePolicy === "confirmed-read-only");
    const id = `project-service:${digest(`${request.workspaceId}\0${executionPath}\0${launchCommand}\0${port ?? ""}`)}`;
    const definition: ManagedServiceDefinition = auto && runtime ? { ...auto, id, name: `${project.name} · ${command.name}`, ports: port ? [port] : auto.ports, ...(port ? { health: { ...auto.health, type: "tcp" as const, port } } : {}), configurationVersion: fingerprint ?? auto.configurationVersion, keepAlive: true }
      : { id, workspaceId: request.workspaceId, workspaceRoot: executionRoot, repositoryPath: executionRepo, cwd: executionPath,
        name: `${project.name} · ${command.name}`, command: launchCommand, ports: port ? [port] : [], dependencies: [], sourcePolicy: runtime ? "runtime" : "unknown", trusted: runtime,
        ...(fingerprint ? { configurationVersion: fingerprint } : {}), ...(port ? { health: { type: "tcp", port } as const } : {}), keepAlive: true };
    const savedDefinition = definitions.value.find(item => item.id === id);
    if (savedDefinition && (savedDefinition.command !== launchCommand || savedDefinition.cwd !== executionPath))
      return failure("此服务的已保存命令或目录发生过修改，请在服务配置中检查");
    // Editing a generated recipe in the service form drops its scanner fingerprint.
    // Preserve its dependencies and health settings rather than re-generating it.
    const customized = savedDefinition && !savedDefinition.configurationVersion && fingerprint;
    if (customized && (!savedDefinition.trusted || (port && !savedDefinition.ports.includes(port))
      || (request.runtimePolicy && savedDefinition.sourcePolicy !== definition.sourcePolicy)))
      return failure("请求的端口或权限与手动配置不一致，请在服务配置中检查。");
    const matchesRecipe = (item: ManagedServiceDefinition) => item.id === id && item.command === launchCommand
      && item.cwd === executionPath && item.configurationVersion === definition.configurationVersion
      && item.sourcePolicy === definition.sourcePolicy && item.trusted === definition.trusted;
    if (!customized && (!savedDefinition || !matchesRecipe(savedDefinition))) {
      const saved = await manager.save(definition);
      if (!saved.ok) {
        // Another simultaneous session may have installed and started the same recipe.
        const latest = await manager.definitions({ workspaceId: request.workspaceId });
        if (!latest.ok || !latest.value.some(matchesRecipe)) return failure(saved.error);
      }
    }
    const started = await manager.acquire({ definitionId: id, consumerId: request.sessionId, sessionId: request.sessionId }, request.workspaceId);
    return started.ok ? { ok: true, instanceId: started.value.id, ports: started.value.ports, reused: false } : { ok: false, code: "conflict", error: started.error, instanceId: started.instanceId };
  } catch (error) { return failure(error instanceof Error ? error.message : String(error)); }
}
