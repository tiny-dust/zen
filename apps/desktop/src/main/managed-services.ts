import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { EventEmitter } from "node:events";
import type { ManagedServiceAcknowledgeRequest, ManagedServiceAcquireRequest, ManagedServiceDefinition, ManagedServiceErrorCode, ManagedServiceInstance, ManagedServiceProtectRequest, ManagedServiceReleaseRequest, ManagedServiceResult, ManagedServiceScope, ManagedServiceStopRequest, ManagedServiceValidation, ManagedServiceValidationRequest } from "@vela/shared";
import { ManagedServiceValidationLeases } from "./managed-service-validation";

export interface ManagedServiceProcess extends EventEmitter { pid: number; output: EventEmitter }
export interface ManagedServiceCoordinator {
  begin(request: { ownerId: string; workspaceRoot: string; paths?: string[]; kind: "service" | "command" }): Promise<string>;
  finish(token: string, success: boolean): Promise<void>;
  pinCheckout(path: string, id: string): Promise<void>;
  unpinCheckout(path: string, id: string): void;
}
export interface ManagedServiceRecord {
  instance: ManagedServiceInstance;
  /** consumer -> root instance generations; releasing one application cannot release a sibling's dependency. */
  leases: Record<string, string[]>;
}
export interface ManagedServicesSnapshot { definitions: ManagedServiceDefinition[]; records: ManagedServiceRecord[] }
export interface ManagedServicesStore { load(): ManagedServicesSnapshot; save(snapshot: ManagedServicesSnapshot): void }
export interface ManagedServiceObservation { pids: number[]; identity: string; version?: ManagedServiceInstance["version"] }
export interface ManagedServicesDependencies {
  coordinator: ManagedServiceCoordinator;
  spawn(definition: ManagedServiceDefinition, cwd: string): Promise<ManagedServiceProcess>;
  terminate(pids: readonly number[]): Promise<void>;
  portAvailable(port: number): Promise<boolean>;
  probe(definition: ManagedServiceDefinition, timeoutMs: number): Promise<boolean>;
  verifyPortOwnership?(definition: ManagedServiceDefinition, pid: number, known: Set<number>): Promise<boolean>;
  observeExisting?(definition: ManagedServiceDefinition): Promise<ManagedServiceObservation | null>;
  /** Explicit user controls only; implementation revalidates source and process birth before signaling. */
  terminateObserved?(definition: ManagedServiceDefinition, observation: ManagedServiceObservation): Promise<void>;
  repositoryVersion?(path: string): Promise<NonNullable<ManagedServiceInstance["version"]>>;
  store?: ManagedServicesStore;
  broadcast?: (instances: ManagedServiceInstance[]) => void;
}
interface Entry extends ManagedServiceRecord { observation?: ManagedServiceObservation; knownPids?: Set<number>; process?: ManagedServiceProcess; token?: string; pinned?: boolean; retryHealth?: boolean }
const activeStatuses = new Set(["reserved", "starting", "ready", "unhealthy", "stopping", "cleanup-unconfirmed", "unknown"]);
class ServiceFailure extends Error {
  constructor(public code: ManagedServiceErrorCode, message: string, public instanceId?: string, public validation?: ManagedServiceValidation) { super(message); }
}
const clone = <T>(value: T): T => structuredClone(value);

/** Host-owned serialization covers reservations, startup and rollback across all callers. */
export class ManagedServicesManager {
  private definitionsMap = new Map<string, ManagedServiceDefinition>();
  private entries = new Map<string, Entry>();
  private pending: Promise<unknown> = Promise.resolve();
  private closing = false;
  private closeController = new AbortController();
  private recoveryError?: string;
  private logTimer?: ReturnType<typeof setTimeout>;
  private healthTimer?: ReturnType<typeof setTimeout>;
  private validationTimer?: ReturnType<typeof setTimeout>;
  private validations = new ManagedServiceValidationLeases();
  constructor(private deps: ManagedServicesDependencies) {
    const saved = deps.store?.load();
    for (const def of saved?.definitions ?? []) this.definitionsMap.set(def.id, def);
    for (const record of saved?.records ?? []) {
      // Guard ownership cannot survive app/process restart, even if supplied by an old snapshot.
      delete record.instance.validation; delete record.instance.controllable;
      if (activeStatuses.has(record.instance.status)) {
        record.instance.status = "unknown";
        record.instance.error = "Application restarted; process identity and cleanup require manual verification. Old PIDs will not be terminated.";
      }
      this.entries.set(record.instance.id, record);
    }
    this.pending = this.restoreRecoveredPins();
  }
  setBroadcast(broadcast: (instances: ManagedServiceInstance[]) => void): void { this.deps.broadcast = broadcast; }
  private async restoreRecoveredPins(): Promise<void> {
    try {
      for (const entry of this.entries.values()) {
        if (entry.instance.status !== "unknown") continue;
        await this.deps.coordinator.pinCheckout(entry.instance.repositoryPath, entry.instance.id); entry.pinned = true;
        if (entry.instance.ownership === "external") {
          this.startHealthMonitor();
          try {
            const current = await this.recoveredDefinition(entry);
            const observed = current ? await this.deps.observeExisting?.(current) : null;
            if (observed && current && await this.deps.probe(current, 750)) {
              entry.observation = observed; entry.instance.pids = [...observed.pids];
              if (observed.version) entry.instance.version = observed.version;
              entry.instance.status = "ready"; delete entry.instance.error;
            }
          } catch (error) {
            // A moved external project cannot block other workspaces at startup.
            // Its own reservation stays unverified until the source is checked again.
            entry.instance.error = error instanceof Error ? error.message : String(error);
          }
        }
      }
      if (this.entries.size) this.persist();
    } catch (error) { this.recoveryError = error instanceof Error ? error.message : String(error); }
  }
  private async recoveredDefinition(entry: Entry): Promise<ManagedServiceDefinition | undefined> {
    const definition = this.definitionsMap.get(entry.instance.definitionId);
    if (!definition?.trusted || definition.sourcePolicy !== "runtime" || !definition.ports.length) return;
    const current = await this.validate(definition);
    if (JSON.stringify(current) === entry.instance.configurationKey) return current;
  }
  private transaction<T>(action: () => Promise<T>): Promise<ManagedServiceResult<T>> {
    const next = this.pending.then(async () => {
      try {
        if (this.validations.purgeExpired()) { await this.cleanupUnconsumed(); this.emit(); }
        return { ok: true as const, value: await action() };
      }
      catch (error) {
        return { ok: false as const, code: error instanceof ServiceFailure ? error.code : "internal" as const,
          error: error instanceof Error ? error.message : String(error), ...(error instanceof ServiceFailure && error.instanceId ? { instanceId: error.instanceId } : {}),
          ...(error instanceof ServiceFailure && error.validation ? { validation: clone(error.validation) } : {}) };
      }
      finally { this.scheduleValidationExpiry(); }
    });
    this.pending = next;
    return next;
  }
  definitions(scope: ManagedServiceScope): Promise<ManagedServiceResult<ManagedServiceDefinition[]>> {
    return this.transaction(async () => clone([...this.definitionsMap.values()].filter(def => def.workspaceId === scope.workspaceId)));
  }
  list(scope: ManagedServiceScope): Promise<ManagedServiceResult<ManagedServiceInstance[]>> {
    return this.transaction(async () => this.infos().filter(i => i.workspaceId === scope.workspaceId && (!scope.sessionId || i.creatorSessionId === scope.sessionId || i.consumers.includes(scope.sessionId))));
  }
  protect(request: ManagedServiceProtectRequest): Promise<ManagedServiceResult<ManagedServiceValidation>> {
    return this.transaction(async () => {
      if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
      if (!request.sessionId?.trim() || (request.scope !== undefined && !["run", "session"].includes(request.scope))
        || (request.ttlMs !== undefined && !Number.isFinite(request.ttlMs))) throw new ServiceFailure("invalid-definition", "Valid session, scope and lease duration are required.");
      const entry = this.entries.get(request.instanceId);
      if (!entry) throw new ServiceFailure("not-found", "Service instance not found.");
      const graph = this.validationGraph(entry);
      if (graph.some(item => !["ready", "unhealthy"].includes(item.instance.status))) throw new ServiceFailure("conflict", "Only running, verified service generations can be protected.", entry.instance.id);
      this.assertValidationControl(graph, request.sessionId);
      const validation = this.validations.protect(request, graph.map(item => item.instance.id));
      this.emit(); return validation;
    });
  }
  renewValidation(request: ManagedServiceValidationRequest): Promise<ManagedServiceResult<ManagedServiceValidation>> {
    return this.transaction(async () => {
      const validation = this.validations.get(request.id);
      if (!validation) throw new ServiceFailure("not-found", "Validation protection has ended or expired.");
      this.assertValidationOwner(validation, request.sessionId);
      const renewed = this.validations.renew(request.id);
      if (!renewed) throw new ServiceFailure("not-found", "Validation protection has ended or expired.");
      this.emit(); return renewed;
    });
  }
  releaseValidation(request: ManagedServiceValidationRequest): Promise<ManagedServiceResult<void>> {
    return this.transaction(async () => {
      const validation = this.validations.get(request.id);
      if (!validation) return;
      this.assertValidationOwner(validation, request.sessionId);
      this.validations.release(request.id);
      this.emit(); await this.cleanupUnconsumed();
    });
  }
  renewSessionValidation(sessionId: string, options: { runOnly?: boolean } = {}): Promise<ManagedServiceResult<void>> {
    return this.transaction(async () => { this.validations.renewSession(sessionId, !!options.runOnly); this.emit(); });
  }
  releaseSessionValidation(sessionId: string, options: { runOnly?: boolean } = {}): Promise<ManagedServiceResult<void>> {
    return this.transaction(async () => {
      this.validations.releaseSession(sessionId, !!options.runOnly);
      this.emit(); await this.cleanupUnconsumed();
    });
  }
  releaseAllValidation(): Promise<ManagedServiceResult<void>> {
    return this.transaction(async () => { this.validations.clear(); this.emit(); await this.cleanupUnconsumed(); });
  }
  private assertValidationOwner(validation: ManagedServiceValidation, sessionId?: string): void {
    if (validation.ownerSessionId !== sessionId) throw new ServiceFailure("validation-protected", "Another session is validating this service; retry when its protection ends.", validation.instanceId, validation);
  }
  private assertValidationControl(entries: Entry[], sessionId?: string): void {
    const conflict = this.validations.conflict(entries.map(entry => entry.instance.id), sessionId);
    if (conflict) this.assertValidationOwner(conflict, sessionId);
  }
  private validationGraph(entry: Entry): Entry[] {
    const definitions = new Set(this.order(entry.instance.definitionId).map(def => def.id));
    return [...this.entries.values()].filter(item => item === entry || (activeStatuses.has(item.instance.status) && definitions.has(item.instance.definitionId)));
  }
  private scheduleValidationExpiry(): void {
    clearTimeout(this.validationTimer); this.validationTimer = undefined;
    const expiry = this.validations.nextExpiry();
    if (this.closing || expiry === undefined) return;
    this.validationTimer = setTimeout(() => { void this.transaction(async () => {}); }, Math.max(1, expiry - Date.now()));
    this.validationTimer.unref?.();
  }
  private async cleanupUnconsumed(entries: Iterable<Entry> = this.entries.values()): Promise<void> {
    const errors: string[] = [];
    for (const entry of [...entries].reverse()) {
      if (entry.instance.consumers.length || this.validations.forInstance(entry.instance.id) || !["ready", "unhealthy"].includes(entry.instance.status)) continue;
      try { await this.stopEntry(entry); } catch (error) { errors.push(String(error)); }
    }
    if (errors.length) throw new ServiceFailure("cleanup-unconfirmed", errors.join("; "));
  }
  save(definition: ManagedServiceDefinition): Promise<ManagedServiceResult<ManagedServiceDefinition>> {
    return this.transaction(async () => {
      const def = await this.validate(definition);
      if ([...this.entries.values()].some(e => e.instance.definitionId === def.id && activeStatuses.has(e.instance.status))) throw new ServiceFailure("conflict", "Stop and verify the existing service before editing its recipe.");
      const candidate = new Map(this.definitionsMap); candidate.set(def.id, def);
      this.order(def.id, candidate);
      this.definitionsMap.set(def.id, def); this.persist(); this.emit(); return clone(def);
    });
  }
  remove(id: string): Promise<ManagedServiceResult<void>> {
    return this.transaction(async () => {
      if ([...this.entries.values()].some(e => e.instance.definitionId === id && activeStatuses.has(e.instance.status))) throw new ServiceFailure("conflict", "Service still has an active or unverified instance.");
      if ([...this.definitionsMap.values()].some(d => d.dependencies.includes(id))) throw new ServiceFailure("conflict", "Another service depends on this definition.");
      this.definitionsMap.delete(id); this.persist(); this.emit();
    });
  }
  acquire(request: ManagedServiceAcquireRequest, workspaceId?: string): Promise<ManagedServiceResult<ManagedServiceInstance>> {
    return this.transaction(() => this.acquireRequest(request, workspaceId));
  }
  /** A command becomes shared only through an exact, trusted recipe in this workspace. */
  async tryAcquireCommand(request: {
    command: string; cwd: string; workspaceId: string; consumerId: string; sessionId?: string;
    autoDefinition?: ManagedServiceDefinition | null;
    projectFingerprint?: (workspaceRoot: string) => Promise<string | undefined>;
  }): Promise<ManagedServiceResult<ManagedServiceInstance> | null> {
    const result = await this.transaction(async () => {
      let cwd: string;
      try { cwd = await realpath(request.cwd); } catch { return null; }
      const matches: ManagedServiceDefinition[] = [];
      for (const definition of this.definitionsMap.values()) {
        if (definition.workspaceId !== request.workspaceId || !definition.trusted || definition.sourcePolicy === "unknown" || definition.command !== request.command) continue;
        const current = await this.validate(definition);
        if (current.cwd !== cwd) continue;
        // The catalog fingerprints the project and config files, while a terminal
        // auto-recipe fingerprints just its script plus arguments. Compare like for like.
        if (definition.id.startsWith("project-service:") && definition.configurationVersion) {
          if ((definition.autoDetected && !request.autoDefinition)
            || await request.projectFingerprint?.(current.workspaceRoot) !== definition.configurationVersion)
            throw new ServiceFailure("conflict", "项目启动配置已变化，请在工作区服务中重新确认。");
        } else if (definition.autoDetected && (!request.autoDefinition || request.autoDefinition.configurationVersion !== definition.configurationVersion)) {
          throw new ServiceFailure("conflict", "The detected package script changed; inspect its saved service before running or replacing it.");
        }
        matches.push(current);
      }
      if (!matches.length && request.autoDefinition) {
        const definition = await this.validate(request.autoDefinition);
        if (definition.workspaceId !== request.workspaceId || definition.cwd !== cwd || definition.command !== request.command || !definition.trusted || definition.sourcePolicy !== "runtime") {
          throw new ServiceFailure("invalid-definition", "Detected service does not match the requested command scope.");
        }
        if (this.definitionsMap.has(definition.id)) throw new ServiceFailure("conflict", "Detected service identity is already reserved.");
        const candidate = new Map(this.definitionsMap); candidate.set(definition.id, definition); this.order(definition.id, candidate);
        this.definitionsMap.set(definition.id, definition); this.persist(); matches.push(definition);
      }
      if (!matches.length) return null;
      if (matches.length > 1) throw new ServiceFailure("conflict", "Multiple saved services match this command and directory; choose a service explicitly.");
      return this.acquireRequest({ definitionId: matches[0]!.id, consumerId: request.consumerId, sessionId: request.sessionId }, request.workspaceId, true);
    });
    if (!result.ok) return result;
    return result.value === null ? null : { ok: true, value: result.value };
  }
  private async acquireRequest(request: ManagedServiceAcquireRequest, workspaceId?: string, retain = false): Promise<ManagedServiceInstance> {
    if (workspaceId && this.definitionsMap.get(request.definitionId)?.workspaceId !== workspaceId) throw new ServiceFailure("not-found", "Service definition is not available in this session workspace.");
    if (this.recoveryError) throw new ServiceFailure("conflict", `Service recovery requires attention: ${this.recoveryError}`);
    if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
    if (!request.consumerId?.trim()) throw new ServiceFailure("invalid-definition", "Consumer identity is required.");
    const added: Entry[] = [];
    const lease = `acquire:${randomUUID()}`;
    try {
      let target: Entry | undefined;
      for (const def of this.order(request.definitionId)) {
        const entry = await this.ensure(def, request.sessionId ?? request.consumerId, request.consumerId);
        const roots = entry.leases[request.consumerId] ?? [];
        if (!roots.includes(lease)) { entry.leases[request.consumerId] = [...roots, lease]; added.push(entry); }
        this.syncConsumers(entry); target = entry;
      }
      for (const entry of added) {
        this.dropLease(entry, request.consumerId, lease);
        entry.leases[request.consumerId] = [...new Set([...(entry.leases[request.consumerId] ?? []), target!.instance.id])];
        this.syncConsumers(entry);
      }
      this.retainKeepAliveGraph(added, retain);
      this.persist(); this.emit(); return this.info(target!);
    } catch (error) {
      const rollbackErrors: string[] = [];
      for (const entry of added.reverse()) {
        this.dropLease(entry, request.consumerId, lease);
        if (!entry.instance.consumers.length && !this.validations.forInstance(entry.instance.id)) {
          try { await this.stopEntry(entry); } catch (cleanup) { rollbackErrors.push(String(cleanup)); }
        }
      }
      this.persist(); this.emit();
      if (rollbackErrors.length) throw new ServiceFailure("cleanup-unconfirmed", `${error instanceof Error ? error.message : String(error)}; rollback: ${rollbackErrors.join("; ")}`);
      throw error;
    }
  }
  release(request: ManagedServiceReleaseRequest): Promise<ManagedServiceResult<void>> {
    return this.transaction(async () => {
      const target = this.entries.get(request.instanceId);
      if (!target) throw new ServiceFailure("not-found", "Service instance not found.");
      // An old handle must never release a replacement instance with the same recipe.
      if (!activeStatuses.has(target.instance.status) || !target.leases[request.consumerId]?.includes(target.instance.id)) return;
      await this.releaseRoot(request.consumerId, target.instance.id);
    });
  }
  acknowledge(request: ManagedServiceAcknowledgeRequest): Promise<ManagedServiceResult<void>> {
    return this.transaction(async () => {
      const entry = this.entries.get(request.instanceId);
      if (!entry) throw new ServiceFailure("not-found", "Service instance not found.");
      if (entry.instance.status !== "unknown" || entry.process) throw new ServiceFailure("conflict", "Only recovered, unowned instances can be acknowledged.", entry.instance.id);
      for (const port of entry.instance.ports) {
        if (!await this.deps.portAvailable(port)) throw new ServiceFailure("port-conflict", `Port ${port} is still occupied; manually stop the old service before acknowledging recovery.`, entry.instance.id);
      }
      // This is explicit human acknowledgement, never permission to signal a recycled PID.
      if (entry.pinned) this.deps.coordinator.unpinCheckout(entry.instance.repositoryPath, entry.instance.id);
      entry.pinned = false; entry.leases = {}; entry.instance.consumers = []; entry.instance.pids = [];
      entry.instance.status = "exited"; entry.instance.stoppedAt = Date.now();
      entry.instance.error = "Recovery explicitly acknowledged after declared ports were checked; no old PID was signaled.";
      this.persist(); this.emit();
    });
  }
  stop(request: ManagedServiceStopRequest): Promise<ManagedServiceResult<void>> {
    return this.transaction(async () => {
      const entry = this.entries.get(request.instanceId);
      if (!entry) throw new ServiceFailure("not-found", "Service instance not found.");
      this.assertValidationControl(this.validationGraph(entry), request.sessionId);
      await this.stopExplicit(entry);
      for (const other of this.entries.values()) {
        if (other.instance.status !== "ready" && !(other.instance.status === "unhealthy" && other.retryHealth)) continue;
        const dependencies = this.order(other.instance.definitionId).slice(0, -1);
        if (dependencies.some(def => def.id === entry.instance.definitionId)) {
          other.retryHealth = false;
          other.instance.status = "unhealthy"; other.instance.error = `Dependency ${entry.instance.name} was stopped.`;
        }
      }
      this.persist(); this.emit();
    });
  }
  /** Explicit user action: replace one generation without releasing sibling applications. */
  restart(request: ManagedServiceStopRequest): Promise<ManagedServiceResult<ManagedServiceInstance>> {
    return this.transaction(async () => {
      if (this.closing || this.recoveryError) throw new ServiceFailure("conflict", "Service manager is shutting down or requires recovery.");
      const previous = this.entries.get(request.instanceId);
      if (!previous) throw new ServiceFailure("not-found", "Service instance not found.");
      this.assertValidationControl(this.validationGraph(previous), request.sessionId);
      if (previous.instance.ownership === "external" && !this.canControlExternal(previous)) throw new ServiceFailure("conflict", "This external service has no verified control path; restart it manually in its original terminal.", previous.instance.id);
      if ([...this.entries.values()].some(entry => entry !== previous && entry.instance.definitionId === previous.instance.definitionId && activeStatuses.has(entry.instance.status))) {
        throw new ServiceFailure("conflict", "A newer service instance already exists; select that instance.");
      }
      const definitions = this.order(previous.instance.definitionId);
      const graphIds = new Set(definitions.map(def => def.id));
      const retained = [...this.entries.values()].filter(entry => graphIds.has(entry.instance.definitionId) && activeStatuses.has(entry.instance.status));
      const leases = new Map(retained.map(entry => [entry.instance.definitionId, clone(entry.leases)]));
      const temporary = `restart:${randomUUID()}`;
      let completed = false;
      // stopEntry releases the old root's dependency leases. Hold dependencies throughout replacement.
      for (const entry of retained) {
        if (entry === previous) continue;
        entry.leases[temporary] = [temporary]; this.syncConsumers(entry);
      }
      try {
        await this.stopExplicit(previous, true);
        const replacements: Entry[] = [];
        for (const definition of definitions) replacements.push(await this.ensure(definition, previous.instance.creatorSessionId, temporary));
        const replacement = replacements[replacements.length - 1]!;
        this.validations.replaceInstance(previous.instance.id, replacement.instance.id);
        for (const entry of replacements) {
          const saved = leases.get(entry.instance.definitionId);
          if (saved) {
            entry.leases = Object.fromEntries(Object.entries(saved).map(([consumer, roots]) => [
              consumer === `keepalive:${previous.instance.id}` ? `keepalive:${replacement.instance.id}` : consumer,
              roots.map(root => root === previous.instance.id ? replacement.instance.id : root),
            ]));
          }
          this.syncConsumers(entry);
        }
        // Dependencies recreated after an earlier stop have no snapshot of root leases.
        for (const entry of replacements) {
          for (const [consumer, roots] of Object.entries(replacement.leases)) {
            entry.leases[consumer] = [...new Set([...(entry.leases[consumer] ?? []), ...roots])];
          }
          this.syncConsumers(entry);
        }
        this.retainKeepAliveGraph(replacements);
        // A prior explicit stop removed the old dependency's leases. Restore them from live dependents.
        for (const dependent of this.entries.values()) {
          if (!dependent.process || replacements.includes(dependent)) continue;
          const dependencies = this.order(dependent.instance.definitionId).slice(0, -1);
          if (!dependencies.some(def => def.id === replacement.instance.definitionId)) continue;
          for (const entry of replacements) {
            for (const [consumer, roots] of Object.entries(dependent.leases)) {
              entry.leases[consumer] = [...new Set([...(entry.leases[consumer] ?? []), ...roots])];
            }
            this.syncConsumers(entry);
          }
          if (dependent.instance.status !== "unhealthy" || dependent.instance.error !== `Dependency ${previous.instance.name} was stopped.`) continue;
          if (!dependencies.every(def => [...this.entries.values()].some(entry => entry.instance.definitionId === def.id && entry.instance.status === "ready"))) continue;
          const definition = this.definitionsMap.get(dependent.instance.definitionId);
          if (!definition) continue;
          try {
            if (!await this.deps.probe(definition, 750)) continue;
            await this.verifyOwnership(dependent, definition);
            dependent.instance.status = "ready"; delete dependent.instance.error;
          } catch (error) { dependent.instance.error = error instanceof Error ? error.message : String(error); }
        }
        if (!replacement.instance.consumers.length) this.retainKeepAliveGraph(replacements, true);
        this.persist(); this.emit(); completed = true; return this.info(replacement);
      } finally {
        if (!["ready", "unhealthy"].includes(previous.instance.status)) this.validations.releaseInstance(previous.instance.id);
        const affected = [...this.entries.values()].filter(entry => graphIds.has(entry.instance.definitionId));
        for (const entry of affected) this.dropLease(entry, temporary, temporary);
        if (!completed) await this.cleanupUnconsumed(affected);
        this.persist(); this.emit();
      }
    });
  }
  /** Agent/CLI/workflow callers may acquire saved recipes; they cannot create or trust recipes. */
  bridge(consumerId: string, sessionId = consumerId) {
    return { acquire: (definitionId: string) => this.acquire({ definitionId, consumerId, sessionId }),
      release: (instanceId: string) => this.release({ instanceId, consumerId }) };
  }
  releaseConsumer(consumerId: string): Promise<ManagedServiceResult<void>> {
    return this.transaction(async () => {
      const errors: string[] = [];
      const roots = new Set([...this.entries.values()].flatMap(entry => entry.leases[consumerId] ?? []));
      for (const root of roots) { try { await this.releaseRoot(consumerId, root); } catch (error) { errors.push(String(error)); } }
      if (errors.length) throw new ServiceFailure("cleanup-unconfirmed", errors.join("; "));
    });
  }
  async shutdown(): Promise<ManagedServiceResult<void>> {
    this.closing = true;
    this.closeController.abort();
    clearTimeout(this.logTimer); clearTimeout(this.healthTimer); clearTimeout(this.validationTimer);
    this.validations.clear();
    return this.transaction(async () => {
      for (const entry of this.entries.values()) {
        if (entry.instance.ownership === "external") await this.stopEntry(entry);
      }
      const owned = [...this.entries.values()].filter(entry => entry.process);
      if (!owned.length) return;
      for (const entry of owned) entry.instance.status = "stopping";
      this.persist(); this.emit();
      try {
        // One verification budget covers every manager-owned group, regardless of service count.
        // Recovered unknown instances have no process handle and never enter this batch.
        await this.deps.terminate([...new Set(owned.map(entry => entry.process!.pid))]);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        for (const entry of owned) { entry.instance.status = "cleanup-unconfirmed"; entry.instance.error = detail; }
        this.persist(); this.emit();
        throw new ServiceFailure("cleanup-unconfirmed", detail);
      }
      // All groups are verified dead. Finalize leases directly, without recursive dependency stops.
      const errors: string[] = [];
      for (const entry of owned) {
        entry.process = undefined; entry.instance.pids = [];
        try {
          if (entry.token) { await this.deps.coordinator.finish(entry.token, false); entry.token = undefined; }
          if (entry.pinned) { this.deps.coordinator.unpinCheckout(entry.instance.repositoryPath, entry.instance.id); entry.pinned = false; }
          entry.leases = {}; this.syncConsumers(entry); entry.instance.status = "exited"; entry.instance.stoppedAt = Date.now();
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          entry.instance.status = "cleanup-unconfirmed"; entry.instance.error = detail; errors.push(detail);
        }
      }
      this.persist(); this.emit();
      if (errors.length) throw new ServiceFailure("cleanup-unconfirmed", errors.join("; "));
    });
  }
  private async validate(input: ManagedServiceDefinition): Promise<ManagedServiceDefinition> {
    if (!input || !input.id?.trim() || !input.workspaceId?.trim() || !input.name?.trim() || !input.command?.trim()
      || !isAbsolute(input.workspaceRoot ?? "") || !isAbsolute(input.repositoryPath ?? "")
      || !Array.isArray(input.ports) || input.ports.some(p => !Number.isInteger(p) || p < 1 || p > 65535)
      || new Set(input.ports).size !== input.ports.length || !Array.isArray(input.dependencies)
      || input.dependencies.some(id => typeof id !== "string" || !id.trim())
      || !["runtime", "codegen", "unknown"].includes(input.sourcePolicy) || typeof input.trusted !== "boolean") throw new ServiceFailure("invalid-definition", "Invalid service recipe.");
    const workspaceRoot = await realpath(input.workspaceRoot);
    const repositoryPath = await realpath(input.repositoryPath);
    const cwd = await realpath(resolve(repositoryPath, input.cwd ?? "."));
    for (const path of [repositoryPath, cwd]) {
      const rel = relative(workspaceRoot, path);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new ServiceFailure("invalid-definition", "Service paths must stay within the workspace.");
    }
    const cwdRelative = relative(repositoryPath, cwd);
    if (cwdRelative === ".." || cwdRelative.startsWith(`..${sep}`) || isAbsolute(cwdRelative)) throw new ServiceFailure("invalid-definition", "Service cwd must stay within its repository.");
    if (input.health) {
      const health = input.health;
      if (!["tcp", "http"].includes(health.type) || (health.port !== undefined && (!Number.isInteger(health.port) || health.port < 1 || health.port > 65535))) throw new ServiceFailure("invalid-definition", "Invalid health check.");
      if (health.type === "tcp" && !health.port && !input.ports.length) throw new ServiceFailure("invalid-definition", "TCP health requires a port.");
      if (health.type === "http") {
        const url = new URL(health.url ?? "");
        if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) throw new ServiceFailure("invalid-definition", "HTTP health must use a local URL without credentials.");
      }
      if (health.host && !["localhost", "127.0.0.1", "::1"].includes(health.host)) throw new ServiceFailure("invalid-definition", "Health checks must use a local host.");
    }
    return clone({ ...input, workspaceRoot, repositoryPath, cwd });
  }
  private order(id: string, definitions = this.definitionsMap): ManagedServiceDefinition[] {
    const ordered: ManagedServiceDefinition[] = []; const seen = new Set<string>(); const visiting = new Set<string>();
    const visit = (current: string) => {
      if (visiting.has(current)) throw new ServiceFailure("dependency-cycle", "Service dependency cycle detected.");
      if (seen.has(current)) return;
      const def = definitions.get(current); if (!def) throw new ServiceFailure("not-found", `Missing service definition: ${current}`);
      visiting.add(current);
      for (const dependency of def.dependencies) {
        if (definitions.get(dependency)?.workspaceId !== def.workspaceId) throw new ServiceFailure("invalid-definition", "Dependencies must belong to the same workspace.");
        visit(dependency);
      }
      visiting.delete(current); seen.add(current); ordered.push(def);
    };
    visit(id); return ordered;
  }
  private async ensure(def: ManagedServiceDefinition, sessionId: string, consumerId: string): Promise<Entry> {
    // Re-resolve every launch; a changed symlink cannot escape a previously saved path.
    const current = await this.validate(def);
    const key = JSON.stringify(current);
    const existing = [...this.entries.values()].find(entry => entry.instance.configurationKey === key && activeStatuses.has(entry.instance.status));
    if (existing) {
      if (existing.instance.status !== "ready" && !(existing.instance.ownership === "external" && ["unhealthy", "unknown"].includes(existing.instance.status))) throw new ServiceFailure("conflict", `Existing instance is ${existing.instance.status}; inspect it before replacement.`, existing.instance.id);
      if ((!def.trusted || def.sourcePolicy === "unknown") && !existing.leases[consumerId]) throw new ServiceFailure("conflict", "Untrusted services cannot be shared across consumers.", existing.instance.id);
      if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
      if (!await this.deps.probe(current, 750)) {
        existing.instance.status = "unhealthy"; existing.instance.error = "Existing instance is not healthy.";
        existing.retryHealth = true;
        this.persist(); this.emit(); throw new ServiceFailure("conflict", existing.instance.error, existing.instance.id);
      }
      await this.verifyOwnership(existing, current);
      if (existing.instance.status !== "ready") throw new ServiceFailure("conflict", existing.instance.error ?? "Service unavailable.", existing.instance.id);
      if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
      return existing;
    }
    for (const entry of this.entries.values()) {
      if (!activeStatuses.has(entry.instance.status)) continue;
      if (entry.instance.definitionId === def.id) throw new ServiceFailure("conflict", "An active or unverified version of this service already exists.", entry.instance.id);
      if (def.ports.some(port => entry.instance.ports.includes(port))) throw new ServiceFailure("port-conflict", `Port is reserved by ${entry.instance.name} (${entry.instance.workspaceId}).`, entry.instance.id);
    }
    const occupied: number[] = [];
    for (const port of def.ports) if (!await this.deps.portAvailable(port)) occupied.push(port);
    // Reattach a detached observation only while a listener still exists. A dead external
    // service with free ports follows ordinary owned startup and gets a new generation.
    const detached = occupied.length ? [...this.entries.values()].find(entry => entry.instance.configurationKey === key
      && entry.instance.ownership === "external" && ["exited", "failed"].includes(entry.instance.status)) : undefined;
    const id = detached?.instance.id ?? randomUUID();
    const entry: Entry = detached ?? { instance: { id, definitionId: def.id, workspaceId: def.workspaceId, repositoryPath: current.repositoryPath, cwd: current.cwd!,
      name: def.name, command: def.command, status: "reserved", ports: [...def.ports], pids: [], creatorSessionId: sessionId, consumers: [], output: "", startedAt: Date.now(), configurationKey: key }, leases: {} };
    this.entries.set(id, entry); this.persist(); this.emit();
    try {
      if (occupied.length) {
        const observed = def.trusted && def.sourcePolicy === "runtime" && def.ports.length ? await this.deps.observeExisting?.(current) : null;
        if (!observed) throw new ServiceFailure("port-conflict", `Port ${occupied[0]} has a listener whose service source cannot be verified; it will not be taken over.`, id);
        entry.instance.ownership = "external"; entry.instance.pids = [...observed.pids]; entry.observation = observed;
        if (!await this.deps.probe(current, 750)) throw new ServiceFailure("health-timeout", "Existing external service failed its health check.", id);
        await this.verifyOwnership(entry, current);
        await this.deps.coordinator.pinCheckout(current.repositoryPath, id); entry.pinned = true;
        entry.instance.version = observed.version ?? await this.deps.repositoryVersion?.(current.repositoryPath);
        if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
        delete entry.instance.stoppedAt;
        entry.instance.status = "ready"; this.startHealthMonitor(); this.persist(); this.emit(); return entry;
      }
      if (!def.trusted || def.sourcePolicy !== "runtime") {
        entry.token = await this.deps.coordinator.begin({ ownerId: `service:${id}`, workspaceRoot: current.workspaceRoot,
          ...(def.trusted && def.sourcePolicy === "codegen" ? { paths: [current.repositoryPath] } : {}), kind: def.trusted && def.sourcePolicy === "codegen" ? "service" : "command" });
      }
      await this.deps.coordinator.pinCheckout(current.repositoryPath, id); entry.pinned = true;
      entry.instance.version = await this.deps.repositoryVersion?.(current.repositoryPath);
      if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
      entry.instance.status = "starting"; this.persist(); this.emit();
      const child = await this.deps.spawn(current, current.cwd!); entry.process = child;
      entry.instance.processId = child.pid; entry.instance.pids = [child.pid];
      child.output.on("data", (data: unknown) => {
        entry.instance.output = (entry.instance.output + String(data)).slice(-16000);
        if (!this.logTimer && !this.closing) this.logTimer = setTimeout(() => { this.logTimer = undefined; this.persist(); this.emit(); }, 250);
      });
      const startup = new AbortController();
      const isCurrent = () => entry.process === child && !["stopping", "cleanup-unconfirmed"].includes(entry.instance.status);
      child.once("exit", (code: number | null) => {
        if (!isCurrent()) return;
        const starting = entry.instance.status === "starting";
        const finished = !starting && code === 0 && !def.ports.length && !def.health;
        // A shell exit alone says nothing about surviving descendants; cleanup is verified separately.
        entry.retryHealth = false;
        entry.instance.status = finished ? "stopping" : "unhealthy";
        if (finished) delete entry.instance.error;
        else entry.instance.error = `服务进程已退出（${code === null ? "收到终止信号" : `退出码 ${code}`}），请查看服务日志。`;
        // Starting is already inside the acquisition transaction. Wake its wait
        // and leave rollback to that transaction, so cleanup never runs twice.
        if (starting) { startup.abort(); return; }
        void this.transaction(async () => {
          if (entry.process !== child || entry.instance.status === "cleanup-unconfirmed") return;
          // A dead service cannot retain a validation claim, including when descendant cleanup fails.
          this.validations.releaseInstance(entry.instance.id); this.emit();
          await this.stopEntry(entry, !finished);
        });
      });
      child.on("error", (error: Error) => {
        if (!isCurrent()) return;
        startup.abort(); entry.retryHealth = false;
        entry.instance.status = "unhealthy"; entry.instance.error = error.message; this.persist(); this.emit();
      });
      this.persist(); this.emit();
      const timeout = Math.min(60000, Math.max(50, def.health?.timeoutMs ?? 10000));
      const deadline = Date.now() + timeout;
      const signal = AbortSignal.any([this.closeController.signal, startup.signal]);
      let healthy = false;
      do {
        if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
        healthy = await this.deps.probe(current, Math.max(1, Math.min(750, deadline - Date.now())));
        if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
        if (healthy || entry.instance.status !== "starting") break;
        await sleep(Math.min(Math.max(10, def.health?.intervalMs ?? 100), Math.max(0, deadline - Date.now())), undefined, { signal })
          .catch(error => { if (!startup.signal.aborted) throw error; });
        if (startup.signal.aborted) break;
      } while (Date.now() < deadline);
      if (entry.instance.status !== "starting") throw new ServiceFailure("startup-failed", entry.instance.error ?? "Service exited during startup.", id);
      if (!healthy) throw new ServiceFailure("health-timeout", `服务在 ${timeout / 1000} 秒内未就绪，请核对监听地址、端口和服务日志。`, id);
      await this.verifyOwnership(entry, current);
      if (entry.instance.status !== "starting") throw new ServiceFailure("startup-failed", entry.instance.error ?? "Service exited during startup.", id);
      if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
      entry.instance.status = "ready"; this.startHealthMonitor(); this.persist(); this.emit(); return entry;
    } catch (error) {
      entry.instance.error = error instanceof Error ? error.message : String(error);
      try { await this.stopEntry(entry, true); }
      catch (cleanup) { throw new ServiceFailure("cleanup-unconfirmed", `${entry.instance.error}; ${String(cleanup)}`, id); }
      if (error instanceof ServiceFailure) throw error;
      throw new ServiceFailure("startup-failed", entry.instance.error ?? "Service startup failed.", id);
    }
  }
  private async verifyOwnership(entry: Entry, definition: ManagedServiceDefinition): Promise<void> {
    if (entry.instance.ownership === "external") {
      const observed = await this.deps.observeExisting?.(definition);
      if (!observed) {
        entry.instance.status = "unhealthy"; entry.instance.error = "External service source or listener process identity changed.";
        this.persist(); this.emit(); throw new ServiceFailure("port-conflict", entry.instance.error, entry.instance.id);
      }
      // A user may restart this application in its original terminal. The observer proves
      // application identity again before we replace PID evidence; no PID is ever signaled.
      entry.observation = observed; entry.instance.pids = [...observed.pids];
      if (observed.version) entry.instance.version = observed.version;
      entry.instance.status = "ready"; delete entry.instance.error;
      return;
    }
    if (!definition.ports.length && !definition.health) return;
    if (!entry.process || !this.deps.verifyPortOwnership) throw new ServiceFailure("startup-failed", "Listening process ownership cannot be verified.", entry.instance.id);
    entry.knownPids ??= new Set(entry.instance.pids);
    if (!await this.deps.verifyPortOwnership(definition, entry.process.pid, entry.knownPids)) {
      entry.retryHealth = true;
      entry.instance.status = "unhealthy"; entry.instance.error = "A declared listening port does not belong to the managed process group.";
      this.persist(); this.emit();
      throw new ServiceFailure("port-conflict", entry.instance.error, entry.instance.id);
    }
  }
  private canControlExternal(entry: Entry): boolean {
    return !!this.deps.terminateObserved && !!entry.observation?.identity && !!entry.observation.pids.length
      && ["ready", "unhealthy"].includes(entry.instance.status);
  }
  private async stopExplicit(entry: Entry, preserveValidation = false): Promise<void> {
    if (entry.instance.ownership === "external") {
      const terminateObserved = this.deps.terminateObserved;
      if (!this.canControlExternal(entry) || !entry.observation || !terminateObserved) throw new ServiceFailure("conflict", "This external service has no verified control path; stop it manually in its original terminal.", entry.instance.id);
      const definition = this.definitionsMap.get(entry.instance.definitionId);
      if (!definition) throw new ServiceFailure("not-found", "Service definition not found.");
      const current = await this.validate(definition);
      if (!current.trusted || current.sourcePolicy !== "runtime" || JSON.stringify(current) !== entry.instance.configurationKey) throw new ServiceFailure("conflict", "External service source must be revalidated before control.", entry.instance.id);
      try { await terminateObserved(current, clone(entry.observation)); }
      catch (error) { throw new ServiceFailure("cleanup-unconfirmed", error instanceof Error ? error.message : String(error), entry.instance.id); }
    }
    await this.stopEntry(entry, false, preserveValidation);
  }
  private async stopEntry(entry: Entry, failed = false, preserveValidation = false): Promise<void> {
    entry.retryHealth = false;
    const directConsumers = Object.entries(entry.leases).filter(([, roots]) => roots.includes(entry.instance.id)).map(([consumer]) => consumer);
    if (entry.instance.ownership === "external") {
      // Detach bookkeeping only. No process handle is ever created for observed listeners.
      if (entry.pinned) this.deps.coordinator.unpinCheckout(entry.instance.repositoryPath, entry.instance.id);
      entry.pinned = false; entry.leases = {}; this.syncConsumers(entry);
      if (!preserveValidation) this.validations.releaseInstance(entry.instance.id);
      entry.instance.status = failed ? "failed" : "exited"; entry.instance.stoppedAt = Date.now();
      // Shutdown clears every external record and batches all owned process groups below.
      if (!this.closing) {
        for (const consumer of directConsumers) await this.releaseRoot(consumer, entry.instance.id);
      }
      this.persist(); this.emit(); return;
    }
    if (entry.instance.status === "unknown") throw new ServiceFailure("conflict", "Recovered process identity is unverified; refusing to signal an old PID.", entry.instance.id);
    if (!activeStatuses.has(entry.instance.status)) return;
    entry.instance.status = "stopping"; this.persist(); this.emit();
    try {
      if (entry.process) await this.deps.terminate([entry.process.pid]);
      if (entry.token) { await this.deps.coordinator.finish(entry.token, !failed); entry.token = undefined; }
      if (entry.pinned) { this.deps.coordinator.unpinCheckout(entry.instance.repositoryPath, entry.instance.id); entry.pinned = false; }
      entry.process = undefined; entry.instance.pids = []; entry.instance.stoppedAt = Date.now(); entry.instance.status = failed ? "failed" : "exited";
      if (!preserveValidation) this.validations.releaseInstance(entry.instance.id);
      entry.leases = {}; this.syncConsumers(entry);
      for (const consumer of directConsumers) await this.releaseRoot(consumer, entry.instance.id);
      this.persist(); this.emit();
    } catch (error) {
      entry.instance.status = "cleanup-unconfirmed"; entry.instance.error = error instanceof Error ? error.message : String(error); this.persist(); this.emit();
      throw new ServiceFailure("cleanup-unconfirmed", entry.instance.error, entry.instance.id);
    }
  }
  private async releaseRoot(consumer: string, root: string): Promise<void> {
    const errors: string[] = [];
    for (const entry of [...this.entries.values()].reverse()) {
      if (!entry.leases[consumer]?.includes(root)) continue;
      this.dropLease(entry, consumer, root);
      if (!entry.instance.consumers.length && !this.validations.forInstance(entry.instance.id)) {
        try { await this.stopEntry(entry); } catch (error) { errors.push(String(error)); }
      }
    }
    this.persist(); this.emit();
    if (errors.length) throw new ServiceFailure("cleanup-unconfirmed", errors.join("; "));
  }
  private retainKeepAliveGraph(acquired: Entry[], retain = false): void {
    for (const root of acquired) {
      if (!retain && !this.definitionsMap.get(root.instance.definitionId)?.keepAlive) continue;
      const consumer = `keepalive:${root.instance.id}`;
      const definitions = new Set(this.order(root.instance.definitionId).map(def => def.id));
      for (const entry of acquired) {
        if (!definitions.has(entry.instance.definitionId)) continue;
        entry.leases[consumer] = [...new Set([...(entry.leases[consumer] ?? []), root.instance.id])];
        this.syncConsumers(entry);
      }
    }
  }
  private dropLease(entry: Entry, consumer: string, root: string): void {
    const roots = (entry.leases[consumer] ?? []).filter(id => id !== root);
    if (roots.length) entry.leases[consumer] = roots; else delete entry.leases[consumer];
    this.syncConsumers(entry);
  }
  private syncConsumers(entry: Entry): void { entry.instance.consumers = Object.keys(entry.leases); }
  private info(entry: Entry): ManagedServiceInstance {
    const instance = clone(entry.instance);
    instance.controllable = entry.instance.ownership !== "external" || this.canControlExternal(entry);
    const validation = this.validations.forInstance(entry.instance.id);
    if (validation) instance.validation = validation;
    return instance;
  }
  private infos(): ManagedServiceInstance[] { return [...this.entries.values()].map(entry => this.info(entry)); }
  private persist(): void { this.deps.store?.save({ definitions: [...this.definitionsMap.values()], records: [...this.entries.values()].map(e => ({ instance: e.instance, leases: e.leases })) }); }
  private emit(): void { this.deps.broadcast?.(this.infos()); }
  private startHealthMonitor(): void {
    if (this.healthTimer || this.closing) return;
    // Schedule after the previous check settles. A slow startup, listener inventory
    // or many services must not build up a queue ahead of stop/restart commands.
    this.healthTimer = setTimeout(async () => {
      await this.transaction(async () => {
        let changed = false;
        for (const entry of this.entries.values()) {
          if (this.closing) break;
          const instance = entry.instance;
          const external = instance.ownership === "external";
          if (external) {
            if (!["ready", "unhealthy", "unknown"].includes(instance.status)) continue;
          } else if (!entry.process || (instance.status !== "ready" && !(instance.status === "unhealthy" && entry.retryHealth))) continue;
          const def = this.definitionsMap.get(instance.definitionId);
          if (!def || (!external && !def.health && !def.ports.length)) continue;
          const previous = instance.status;
          const previousError = instance.error;
          const previousIdentity = entry.observation?.identity;
          const previousPids = instance.pids.join();
          try {
            if (external && !entry.observation && !await this.recoveredDefinition(entry)) continue;
            const healthy = await this.deps.probe(def, 750);
            if (this.closing || instance.status !== previous) continue;
            if (!healthy) throw new Error("Service health check failed.");
            await this.verifyOwnership(entry, def);
            // A child exit while probing owns its own cleanup and error state.
            if (!external && instance.status !== previous) continue;
            entry.retryHealth = false;
            instance.status = "ready"; delete instance.error;
          } catch (error) {
            if (!external && instance.status !== previous && !entry.retryHealth) continue;
            entry.retryHealth = true;
            instance.status = "unhealthy"; instance.error = error instanceof Error ? error.message : String(error);
          }
          if (instance.status !== previous || instance.error !== previousError
            || entry.observation?.identity !== previousIdentity || instance.pids.join() !== previousPids) changed = true;
        }
        if (changed) { this.persist(); this.emit(); }
      });
      this.healthTimer = undefined;
      if ([...this.entries.values()].some(entry => activeStatuses.has(entry.instance.status))) this.startHealthMonitor();
    }, 5000);
    this.healthTimer.unref?.();
  }
}
