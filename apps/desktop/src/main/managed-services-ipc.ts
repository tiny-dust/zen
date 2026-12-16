import { realpath } from "node:fs/promises";
import { ipcMain } from "electron";
import type { ManagedServiceDefinition, ManagedServiceInstance, ManagedServiceResult, ManagedServiceValidation } from "@vela/shared";
import { getSessionRecord, getWorkspace } from "./workspace-db";
import { workspaceExecutionRoots } from "./workspace-workcopies";
import { getDb } from "./model-db-connection";
import { inside } from "./workspace-repository-state";
import { getWorkspaceCoordinator } from "./workspace-control";
import { ManagedServicesManager, workspaceServiceOwner } from "./managed-services";
import { observeExistingManagedService, verifyManagedServicePortOwnership, managedServiceRepositoryVersion, managedServicePortAvailable, probeManagedService, spawnManagedService, terminateManagedService } from "./managed-services-process";
import { terminateObservedManagedService } from "./managed-services-external-control";
import { discoverManagedServiceCommand } from "./managed-services-command";
import { SqliteManagedServicesStore } from "./managed-services-store";
import { scanWorkspaceProjects } from "./workspace-project-plugins";
import { canonicalProjectCommand, knownProjectRuntime, projectServiceDefinition } from "./workspace-project-runtime";

let manager: ManagedServicesManager | undefined;
const workflowBridges = new Map<string, Set<{ endRun(reason?: "done" | "pause" | "cancel" | "failure" | "dispose"): Promise<void> }>>();
export function getManagedServicesManager(): ManagedServicesManager {
  if (!manager) manager = new ManagedServicesManager({
    coordinator: getWorkspaceCoordinator(), spawn: spawnManagedService, terminate: terminateManagedService, terminateObserved: terminateObservedManagedService,
    portAvailable: managedServicePortAvailable, probe: probeManagedService, observeExisting: observeExistingManagedService, verifyPortOwnership: verifyManagedServicePortOwnership, repositoryVersion: managedServiceRepositoryVersion,
    store: new SqliteManagedServicesStore(getDb()),
  });
  return manager;
}
export function registerManagedServicesIpc(broadcast: (channel: string, payload: unknown) => void): void {
  // Configure once with its host-owned broadcast; no worker owns process groups or recipes.
  if (!manager) manager = new ManagedServicesManager({
    coordinator: getWorkspaceCoordinator(), spawn: spawnManagedService, terminate: terminateManagedService, terminateObserved: terminateObservedManagedService,
    portAvailable: managedServicePortAvailable, probe: probeManagedService, observeExisting: observeExistingManagedService, verifyPortOwnership: verifyManagedServicePortOwnership, repositoryVersion: managedServiceRepositoryVersion,
    store: new SqliteManagedServicesStore(getDb()), broadcast: instances => broadcast("managed-services:changed", instances),
  });
  const services = getManagedServicesManager();
  services.setBroadcast(instances => broadcast("managed-services:changed", instances));
  ipcMain.handle("managed-services:definitions", (_event, scope) => services.definitions(scope));
  ipcMain.handle("managed-services:list", (_event, scope) => services.list(scope));
  ipcMain.handle("managed-services:save", async (_event, definition: ManagedServiceDefinition): Promise<ManagedServiceResult<ManagedServiceDefinition>> => {
    try {
      // The renderer confirms trust explicitly. Only source/registered aggregate execution roots qualify.
      const allowedRoots = await workspaceExecutionRoots(definition.workspaceId);
      const candidateRoot = await realpath(definition.workspaceRoot);
      if (!allowedRoots.includes(candidateRoot)) return { ok: false, code: "invalid-definition", error: "Service root does not match its workspace execution roots." };
      return services.save(definition);
    } catch (error) { return { ok: false, code: "invalid-definition", error: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle("managed-services:remove", (_event, id) => services.remove(id));
  ipcMain.handle("managed-services:release", (_event, request) => services.release(request));
  ipcMain.handle("managed-services:acknowledge", (_event, request) => services.acknowledge(request));
  const scopedInstance = async (instanceId: string, sessionId?: string, panelWorkspace?: string): Promise<boolean> => {
    if (panelWorkspace !== undefined && (sessionId !== undefined || !panelWorkspace || !getWorkspace(panelWorkspace))) return false;
    const workspaceId = panelWorkspace ?? (sessionId && getSessionRecord(sessionId)?.workspaceId);
    if (!workspaceId) return false;
    const listed = await services.list({ workspaceId });
    return listed.ok && listed.value.some(item => item.id === instanceId);
  };
  const denied = () => ({ ok: false as const, code: "not-found" as const, error: "Session or workspace service not found." });
  ipcMain.handle("managed-services:terminal", (_event, request) => {
    if (typeof request?.workspaceId !== "string" || !request.workspaceId || !getWorkspace(request.workspaceId)
      || typeof request.instanceId !== "string" || request.sessionId !== undefined) return denied();
    return services.terminal(request);
  });
  ipcMain.handle("managed-services:acquire", (_event, request) => {
    if (request.workspaceId !== undefined) {
      if (request.sessionId !== undefined || request.consumerId !== undefined || !request.workspaceId || !getWorkspace(request.workspaceId)) return denied();
      return services.acquire({ definitionId: request.definitionId, consumerId: workspaceServiceOwner(request.workspaceId) }, request.workspaceId);
    }
    const sessionId = request.sessionId ?? request.consumerId;
    const session = getSessionRecord(sessionId);
    if (!session?.workspaceId || session.archived || sessionId !== request.consumerId) return denied();
    return services.acquire({ ...request, sessionId }, session.workspaceId);
  });
  for (const action of ["restart", "stop"] as const) {
    ipcMain.handle(`managed-services:${action}`, async (_event, request) => {
      if (!await scopedInstance(request.instanceId, request.sessionId, request.workspaceId)) return denied();
      const sessionId = request.workspaceId ? workspaceServiceOwner(request.workspaceId) : request.sessionId;
      if (request.force !== undefined && typeof request.force !== "boolean") return denied();
      if (request.force && (!request.workspaceId || request.cancelStartupOnly)) return denied();
      return services[action]({ instanceId: request.instanceId, sessionId, cancelStartupOnly: request.cancelStartupOnly, force: request.force });
    });
  }
  ipcMain.handle("managed-services:protect", async (_event, request) => await scopedInstance(request.instanceId, request.sessionId) ? services.protect({ ...request, scope: "session" }) : denied());
  ipcMain.handle("managed-services:renew-validation", (_event, request) => getSessionRecord(request.sessionId) ? services.renewValidation(request) : denied());
  ipcMain.handle("managed-services:release-validation", (_event, request) => getSessionRecord(request.sessionId) ? services.releaseValidation(request) : denied());
}
export async function shutdownManagedServices(): Promise<ManagedServiceResult<void>> {
  return manager ? manager.shutdown() : { ok: true, value: undefined };
}
/** Interactive services survive run cancellation; invoke only for explicit end/archive/delete. */
export async function releaseManagedSessionServices(sessionId: string): Promise<ManagedServiceResult<void>> {
  await releaseManagedValidation(sessionId);
  return manager ? manager.releaseConsumer(sessionId) : {ok:true,value:undefined};
}
export function releaseManagedValidation(sessionId: string, options?: { runOnly?: boolean }): Promise<ManagedServiceResult<void>> {
  return manager ? manager.releaseSessionValidation(sessionId, options) : Promise.resolve({ok:true,value:undefined});
}
/** Workflow temporary leases end with that run; Agent callers cannot promote a recipe's trust. */
export function createManagedServiceBridge(consumerId: string, sessionId = consumerId, options: { isRunActive?: () => boolean } = {}) {
  let active = true;
  let generation = 0;
  let renewal: ReturnType<typeof setInterval> | undefined;
  let ending: Promise<void> | undefined;
  const guards = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  const notFound = (): ManagedServiceResult<never> => ({ ok: false, code: "not-found", error: "Session or workspace service not found." });
  const scoped = async (instanceId: string) => {
    const workspaceId = getSessionRecord(sessionId)?.workspaceId;
    if (!workspaceId) return false;
    const listed = await getManagedServicesManager().list({ workspaceId });
    return listed.ok && listed.value.some(item => item.id === instanceId);
  };
  const releaseGuards = async () => {
    const ids = [...guards]; guards.clear();
    await Promise.all(ids.map(id => getManagedServicesManager().releaseValidation({ id, sessionId })));
  };
  const bridge = {
    async beginRun(): Promise<void> {
      await ending;
      ending = undefined; active = true;
    },
    async endRun(reason?: "done" | "pause" | "cancel" | "failure" | "dispose"): Promise<void> {
      active = false; generation++;
      if (renewal) clearInterval(renewal);
      renewal = undefined;
      if (!ending) ending = (async () => {
        await Promise.allSettled([...pending]);
        await releaseGuards();
        if (reason === "failure") await releaseManagedValidation(sessionId);
      })();
      await ending;
      // A later failure must also clear manual protection even if done already ran.
      if (reason === "failure") await releaseManagedValidation(sessionId);
    },
    async protect(instanceId: string, reason?: string): Promise<ManagedServiceResult<ManagedServiceValidation>> {
      if (!active) return { ok: false, code: "conflict", error: "The run has ended; validation protection was not retained." };
      const task = (async (): Promise<ManagedServiceResult<ManagedServiceValidation>> => {
        if (!await scoped(instanceId)) return notFound();
        const result = await getManagedServicesManager().protect({ instanceId, sessionId, scope: "run", reason });
        if (!result.ok) return result;
        if (!active) {
          await getManagedServicesManager().releaseValidation({ id: result.value.id, sessionId });
          return { ok: false, code: "conflict", error: "The run ended while protecting the service; protection was released." };
        }
        guards.add(result.value.id);
        if (!renewal && options.isRunActive) {
          renewal = setInterval(() => {
            if (!active || options.isRunActive?.() === false) return;
            for (const id of guards) void getManagedServicesManager().renewValidation({ id, sessionId }).then(result => {
              if (!result.ok) guards.delete(id);
            }).catch(() => undefined);
          }, 60_000);
          renewal.unref?.();
        }
        return result;
      })();
      pending.add(task);
      try { return await task; } finally { pending.delete(task); }
    },
    async renewValidation(id: string): Promise<ManagedServiceResult<ManagedServiceValidation>> {
      return active && guards.has(id) ? getManagedServicesManager().renewValidation({ id, sessionId }) : notFound();
    },
    async releaseValidation(id: string): Promise<ManagedServiceResult<void>> {
      if (!guards.has(id)) return notFound();
      guards.delete(id);
      return getManagedServicesManager().releaseValidation({ id, sessionId });
    },
    async instances(): Promise<ManagedServiceResult<ManagedServiceInstance[]>> {
      const workspaceId = getSessionRecord(sessionId)?.workspaceId;
      return workspaceId ? getManagedServicesManager().list({ workspaceId }) : notFound();
    },
    async stop(instanceId: string): Promise<ManagedServiceResult<void>> {
      return await scoped(instanceId) ? getManagedServicesManager().stop({ instanceId, sessionId }) : notFound();
    },
    async restart(instanceId: string): Promise<ManagedServiceResult<ManagedServiceInstance>> {
      return await scoped(instanceId) ? getManagedServicesManager().restart({ instanceId, sessionId }) : notFound();
    },
    async list(): Promise<ManagedServiceResult<ManagedServiceDefinition[]>> {
      try {
        const workspaceId = getSessionRecord(sessionId)?.workspaceId;
        if (!workspaceId) return { ok: false, code: "not-found", error: "Session workspace not found." };
        return getManagedServicesManager().definitions({ workspaceId });
      } catch (error) { return { ok: false, code: "internal", error: error instanceof Error ? error.message : String(error) }; }
    },
    async acquire(definitionId: string): Promise<ManagedServiceResult<ManagedServiceInstance>> {
      try {
        const workspaceId = getSessionRecord(sessionId)?.workspaceId;
        if (!workspaceId) return { ok: false, code: "not-found", error: "Session workspace not found." };
        // Scope is rechecked inside the manager's atomic acquisition, not only a prior catalog read.
        return getManagedServicesManager().acquire({ definitionId, consumerId, sessionId }, workspaceId);
      } catch (error) { return { ok: false, code: "internal", error: error instanceof Error ? error.message : String(error) }; }
    },
    async tryAcquireCommand(request: { command: string; cwd: string; workspaceService?: boolean }): Promise<ManagedServiceResult<ManagedServiceInstance> | null> {
      try {
        const session = getSessionRecord(sessionId);
        const run = generation;
        if (session?.archived || !active) return notFound();
        const workspaceId = session?.workspaceId;
        if (!workspaceId) return null;
        let cwd: string;
        try { cwd = await realpath(request.cwd); } catch { return null; }
        const [source, ...copies] = await workspaceExecutionRoots(workspaceId);
        if (!source) return null;
        // Stale sibling copies must not prevent an otherwise valid service launch.
        const roots = [await realpath(source)];
        for (const copy of copies) {
          if (!inside(copy, cwd)) continue;
          const canonical = await realpath(copy).catch(() => null);
          if (canonical && inside(canonical, cwd)) roots.push(canonical);
        }
        if (!roots.some(root => inside(root, cwd))) {
          // Single-repository worktrees live outside the aggregate copy table.
          const { resolveSessionWorktreeRoot } = await import("./session-worktree");
          const bound = await resolveSessionWorktreeRoot(sessionId, roots[0]!);
          if (bound) roots.push(await realpath(bound));
          else {
            const { getAutomaticWorkspaceStates } = await import("./workspace-auto-isolation");
            const privateRoots = getAutomaticWorkspaceStates(roots[0]!).filter(state => state.sessionId === sessionId).map(state => state.target);
            roots.push(...await Promise.all(privateRoots.map(root => realpath(root))));
          }
          if (!roots.some(root => inside(root, cwd))) return null;
        }
        // Only inspect the requested project. Never scan a monorepo for ordinary terminal commands.
        const workspaceRoot = roots.filter(root => inside(root, cwd)).sort((a, b) => b.length - a.length)[0]!;
        const explicit = request.workspaceService === true;
        const canonical = canonicalProjectCommand(request.command);
        const project = explicit || canonical ? (await scanWorkspaceProjects(workspaceRoot, cwd))[0] : undefined;
        const script = project?.commands.find(item => item.command && (item.command === request.command || item.command === canonical));
        const command = script?.command ?? request.command;
        const autoDefinition = await discoverManagedServiceCommand({
          command, cwd, ...(script ? { catalogRepository: project!.repositoryPath } : {}),
        }, workspaceId, roots);
        const known = project && script && knownProjectRuntime(project, script, command, script.port);
        // An explicitly requested opaque script stays untrusted and takes the normal
        // write reservation. A model cannot promote it to a verified runtime.
        const catalogDefinition = project && script && (known || explicit || autoDefinition && script.port)
          ? projectServiceDefinition({
              workspaceId, workspaceRoot, repositoryPath: project.repositoryPath, cwd, command,
              name: `${project.name} · ${script.name}`, port: script.port, fingerprint: project.fingerprint,
              runtime: !!known || !!autoDefinition, auto: autoDefinition,
            }) : undefined;
        if (!active || run !== generation) return notFound();
        return getManagedServicesManager().tryAcquireCommand({
          command, requestedCommand: request.command, cwd, consumerId, sessionId, workspaceId, autoDefinition, catalogDefinition,
          interactiveProject: explicit && consumerId === sessionId && !consumerId.startsWith("run:"),
          // An earlier service may be waiting for input. Do not launch stale queued
          // commands after a pause, session change, or a subsequent run.
          canLaunch: () => {
            const current = getSessionRecord(sessionId);
            return active && run === generation && current?.workspaceId === workspaceId && !current.archived;
          },
          projectFingerprint: async root => root === workspaceRoot && project ? project.fingerprint : (await scanWorkspaceProjects(root, cwd))[0]?.fingerprint,
        });
      } catch (error) { return { ok: false, code: "internal", error: error instanceof Error ? error.message : String(error) }; }
    },
    release: (instanceId: string) => getManagedServicesManager().release({ instanceId, consumerId }),
  };
  if (consumerId.startsWith("run:")) {
    const bridges = workflowBridges.get(consumerId) ?? new Set();
    bridges.add(bridge); workflowBridges.set(consumerId, bridges);
  }
  return bridge;
}
export async function releaseManagedRunServices(runId: string): Promise<ManagedServiceResult<void>> {
  const consumerId = `run:${runId}`;
  const bridges = workflowBridges.get(consumerId);
  workflowBridges.delete(consumerId);
  if (bridges) await Promise.all([...bridges].map(bridge => bridge.endRun("done")));
  return manager ? manager.releaseConsumer(consumerId) : {ok:true,value:undefined};
}
