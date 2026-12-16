import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath } from "node:fs/promises";
import { resolve, relative, isAbsolute, sep } from "node:path";
import type { ManagedServiceDefinition, WorkspaceProjectLaunchRequest, WorkspaceProjectLaunchResult } from "@vela/shared";
import { getSessionRecord, getWorkspace } from "./workspace-db";
import { workspaceServiceOwner } from "./managed-services";
import { serviceCheckoutCatalog } from "./workspace-service-checkouts";
import { getManagedServicesManager } from "./managed-services-ipc";
import { managedServicePortAvailable } from "./managed-services-process";
import { getAutomaticWorkspaceStates } from "./workspace-auto-isolation";
import { withWorkspaceMutation } from "./workspace-control";
import { scanWorkspaceProjects } from "./workspace-project-plugins";
import { discoverManagedServiceCommand } from "./managed-services-command";
import { readWorkspaceOverview } from "./workspace-management-ipc";
import { getSessionWorktree } from "./session-worktree";
import { knownProjectRuntime, matchesProjectCommand, projectCommandOnPort, projectServiceDefinition } from "./workspace-project-runtime";
import { resolveAggregateWorkcopyRoot } from "./workspace-workcopies";

const git = promisify(execFile);
const failure = (error: string, code: "conflict" | "invalid" | "unsupported-port" = "conflict"): WorkspaceProjectLaunchResult => ({ ok: false, code, error });
const running = new Set(["reserved", "starting", "ready", "unhealthy", "stopping", "cleanup-unconfirmed", "unknown"]);

/** Main-process gate: the scanner owns the command catalog, the manager owns processes. */
export async function launchWorkspaceProjectCommand(request: WorkspaceProjectLaunchRequest): Promise<WorkspaceProjectLaunchResult> {
  try {
    const panel = request.sessionId === undefined;
    const sessionId = request.sessionId ?? workspaceServiceOwner(request.workspaceId);
    const session = panel ? undefined : getSessionRecord(sessionId);
    const rootPath = getWorkspace(request.workspaceId)?.path;
    if (!rootPath || (!panel && (!session || session.archived || session.workspaceId !== request.workspaceId))) return failure("会话不属于此工作区", "invalid");
    const root = await realpath(rootPath);
    const source = (await scanWorkspaceProjects(root, request.projectPath)).find(item => item.path === request.projectPath);
    const script = source?.commands.find(item => item.command === request.command);
    if (!source || !script?.command) return failure("项目或脚本已变化，请刷新工作区", "invalid");
    // A bound checkout is the session's execution directory even on the very first start.
    // Never trust an alias supplied by the UI, or silently run the source tree if the copy is missing.
    const worktree = panel ? null : getSessionWorktree(sessionId);
    const bound = worktree?.repoPath === source.repositoryPath && worktree.worktreePath ? worktree : null;
    const aggregateRoot = panel || worktree ? null : await resolveAggregateWorkcopyRoot(sessionId, root);
    let launchRoot = root;
    let project = source;
    if (request.checkoutPath !== undefined) {
      if (!panel) return failure("不能覆盖会话绑定的工作树", "invalid");
      // A renderer may only select the same relative application in a Git-registered
      // checkout. Reject symlinks, stale registrations and unrelated repositories.
      const { checkouts } = await serviceCheckoutCatalog({
        projects: [source], repositoryPaths: [source.repositoryPath], truncated: false, scannedDirectories: 1,
      });
      const checkout = checkouts.find(item => item.path === request.checkoutPath && item.projectPath === source.path);
      if (!checkout || await realpath(checkout.root) !== checkout.root) return failure("工作树已变化，请刷新工作区", "invalid");
      const commonDir = async (cwd: string) => {
        const result = await git("git", ["rev-parse", "--git-common-dir"], { cwd, timeout: 3000, windowsHide: true });
        return realpath(resolve(cwd, result.stdout.trim()));
      };
      if (await commonDir(source.repositoryPath) !== await commonDir(checkout.root)) return failure("工作树与主仓库不匹配", "invalid");
      const app = (await scanWorkspaceProjects(checkout.root, checkout.path)).find(item => item.path === checkout.path);
      if (!app || app.repositoryPath !== checkout.root || app.pluginId !== source.pluginId
        || !app.commands.some(item => item.command === script.command && item.script === script.script))
        return failure("工作树内的项目或启动脚本与主仓库不同，请检查工作树后再试", "invalid");
      project = app;
      launchRoot = checkout.root;
    } else if (bound || aggregateRoot) {
      if (bound && bound.projectPath !== root) return failure("会话工作树不属于此工作区", "invalid");
      launchRoot = await realpath(bound?.worktreePath ?? aggregateRoot!);
      const suffix = relative(bound ? source.repositoryPath : root, source.path);
      if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith(".." + sep)) return failure("项目不属于会话工作树", "invalid");
      const path = resolve(launchRoot, suffix);
      const isolated = (await scanWorkspaceProjects(launchRoot, path)).find(item => item.path === path);
      if (!isolated || isolated.pluginId !== source.pluginId || !isolated.commands.some(entry =>
        entry.command === request.command && entry.script === script.script))
        return failure("隔离副本中的脚本与源项目不同，请刷新并检查独立工作副本");
      project = isolated;
    }
    const command = project.commands.find(item => item.command === request.command);
    if (!command?.command) return failure("项目或脚本已变化，请刷新工作区", "invalid");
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
    const otherConsumers = panel ? [] : existing?.consumers.filter(id => id !== sessionId && !id.startsWith("keepalive:")) ?? [];
    const liveConsumers = otherConsumers.filter(id => !getSessionRecord(id)?.archived);
    const knownRuntime = knownProjectRuntime(project, command, command.command, originalPort);
    const autoRuntime = await discoverManagedServiceCommand({ command: command.command, cwd: project.path,
      ...(panel ? { catalogRepository: project.repositoryPath } : {}) }, request.workspaceId, [launchRoot]);
    const needsReview = !panel && !knownRuntime && (!autoRuntime || !originalPort) && !existingDefinition?.trusted;
    if (!panel && existing && !existingDefinition?.trusted && liveConsumers.length)
      return failure("此服务按未知写入命令启动，不能跨会话复用。请先停止服务，再确认只读运行并重新启动");
    if (!panel && existing && !existing.ports.length && liveConsumers.length)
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
    let executionRoot = launchRoot;
    if (existing && panel && request.choice !== "new-port") {
      if (request.portOverride && !existing.ports.includes(request.portOverride))
        return failure("当前实例监听其他端口，请选择新端口启动或先停止该实例");
      const acquired = await manager.acquire({ definitionId: existing.definitionId, consumerId: sessionId }, request.workspaceId);
      return acquired.ok ? { ok: true, instanceId: acquired.value.id, ports: acquired.value.ports, reused: true }
        : { ok: false, code: "conflict", error: acquired.error, instanceId: acquired.instanceId };
    }
    if (existing && !panel) {
      if (liveConsumers.length && !request.choice) return { ok: false, code: "choice-required", error: "其他会话正在使用此服务，请选择复用或新端口启动", instanceId: existing.id, ports: existing.ports, consumers: liveConsumers };
      // Only an existing checkout requires comparing branches. A first launch should
      // not wait for a complete Git overview of every change in a large workspace.
      targetBranch = bound || aggregateRoot ? undefined : (worktree?.repoPath === project.repositoryPath ? worktree.branch : undefined)
        || (await readWorkspaceOverview(request.workspaceId, sessionId)).changes.find(change =>
          change.repositoryPath === project.repositoryPath && change.sessionId === sessionId)?.branch;
      targetBranch ||= await git("git", ["branch", "--show-current"], { cwd: project.repositoryPath, timeout: 5000, maxBuffer: 4096, windowsHide: true }).then(result => result.stdout.trim(), () => "");
      if ((bound || aggregateRoot) && existing.version?.branch && existing.version.branch !== targetBranch && request.choice !== "new-port")
        return failure("工作树分支已变化，请先核对原实例并在新端口启动");
      if (liveConsumers.length && request.choice === "reuse" && targetBranch && existing.version?.branch && targetBranch !== existing.version.branch)
        return failure("当前会话目标分支与运行服务的分支不同，不能复用；请在隔离工作副本上选择新端口");
      if (!bound && !aggregateRoot && request.choice === "new-port" && targetBranch && existing.version?.branch && targetBranch !== existing.version.branch) {
        const isolation = getAutomaticWorkspaceStates(root).find(item => item.sessionId === sessionId && item.state === "working"
          && (item.source === project.repositoryPath || item.source === root));
        const copyRoot = isolation?.target;
        if (!copyRoot) return failure("现有服务仍在旧分支运行；此会话尚无分支独立的工作树。自动文件隔离会回迁到源分支，不能用来运行另一分支的服务；请先为会话创建工作树");
        const sourceBase = isolation.source;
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
        const acquired = await manager.acquire({ definitionId: existing.definitionId, consumerId: sessionId, sessionId }, request.workspaceId);
        return acquired.ok ? { ok: true, instanceId: acquired.value.id, ports: acquired.value.ports, reused: true } : failure(acquired.error);
      }
    }
    let port = originalPort;
    if (request.choice === "new-port") {
      if (!port || !projectCommandOnPort(project, command, port))
        return failure("此脚本没有可安全改写的端口参数，请在服务配置中单独添加命令", "unsupported-port");
      let candidate = port + 1;
      const reserved = new Set(listed.value.filter(item => running.has(item.status)).flatMap(item => item.ports));
      while (candidate <= Math.min(port + 100, 65535) && (reserved.has(candidate) || !await managedServicePortAvailable(candidate))) candidate++;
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
      const stopped = await manager.stop({ instanceId: existing.id, sessionId });
      if (!stopped.ok) return failure(stopped.error);
      await withWorkspaceMutation({ ownerId: sessionId, workspaceRoot: project.repositoryPath, kind: "branch" }, async () => {
        await git("git", ["checkout", targetBranch], { cwd: project.repositoryPath, timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true });
      });
    }
    const auto = launchCommand === command.command && executionPath === project.path ? autoRuntime
      : await discoverManagedServiceCommand({ command: launchCommand, cwd: executionPath,
        ...(panel ? { catalogRepository: executionRepo } : {}) }, request.workspaceId, [executionRoot]);
    const runtime = (panel || request.runtimePolicy !== "conservative") && (!!auto && !!port || knownProjectRuntime(project, command, launchCommand, port)
      || (!panel && request.runtimePolicy === "confirmed-read-only"));
    const definition = projectServiceDefinition({
      workspaceId: request.workspaceId, workspaceRoot: executionRoot, repositoryPath: executionRepo, cwd: executionPath,
      command: launchCommand, name: `${project.name} · ${command.name}`, port, fingerprint, runtime, auto,
    });
    const { id } = definition;
    const savedDefinition = definitions.value.find(item => item.id === id);
    if (savedDefinition && (savedDefinition.command !== launchCommand || savedDefinition.cwd !== executionPath))
      return failure("此服务的已保存命令或目录发生过修改，请在服务配置中检查");
    // Editing a generated recipe in the service form drops its scanner fingerprint.
    // Preserve its dependencies and health settings rather than re-generating it.
    const customized = savedDefinition && !savedDefinition.configurationVersion && fingerprint;
    if (customized && (!savedDefinition.trusted || (port && !savedDefinition.ports.includes(port))
      || (!panel && request.runtimePolicy && savedDefinition.sourcePolicy !== definition.sourcePolicy)))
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
    const started = await manager.acquire({ definitionId: id, consumerId: sessionId, ...(panel ? {} : { sessionId }) }, request.workspaceId);
    return started.ok ? { ok: true, instanceId: started.value.id, ports: started.value.ports, reused: false } : { ok: false, code: started.code === "cancelled" ? "cancelled" : "conflict", error: started.error, instanceId: started.instanceId };
  } catch (error) { return failure(error instanceof Error ? error.message : String(error)); }
}
