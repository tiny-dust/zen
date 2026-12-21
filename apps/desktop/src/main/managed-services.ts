import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { EventEmitter } from "node:events";
import { DEFAULT_SERVICE_STARTUP_TIMEOUT_MS, isCompletedServiceRecord, managedServiceHistoryKey } from "@vela/shared";
import type { ManagedServiceAcknowledgeRequest, ManagedServiceAcquireRequest, ManagedServiceDefinition, ManagedServiceErrorCode, ManagedServiceInstance, ManagedServiceProtectRequest, ManagedServiceReleaseRequest, ManagedServiceResult, ManagedServiceScope, ManagedServiceStopRequest, ManagedServiceTerminalRequest, ManagedServiceValidation, ManagedServiceValidationRequest } from "@vela/shared";
import { ManagedServiceValidationLeases } from "./managed-service-validation";
import { serviceSnapshot } from "./agent-service-processes";
import { listWorkspaceListeners } from "./workspace-listeners";
import { launcherListeners } from "./workspace-local-services";
import { appendServiceOutput } from "./workspace-service-logs";
import { inspectManagedProcesses, ManagedStopTimeout, type ManagedProcessIdentity, type StopOptions } from "./managed-services-control";

export interface ManagedServiceProcess extends EventEmitter {
  identity?: ManagedProcessIdentity;
  pid: number;
  output: EventEmitter;
  write?(data: string): void;
  resize?(cols: number, rows: number): void;
}
export interface ManagedServiceCoordinator {
  releaseServiceClaims?(instanceIds: readonly string[]): Promise<void>;
  begin(request: { ownerId: string; workspaceRoot: string; paths?: string[]; kind: "service" | "command" }): Promise<string>;
  finish(token: string, success: boolean): Promise<void>;
  pinCheckout(path: string, id: string): Promise<void>;
  unpinCheckout(path: string, id: string): void;
}
export interface ManagedServiceRecord {
  identity?: ManagedProcessIdentity;
  instance: ManagedServiceInstance;
  /** consumer -> root instance generations; releasing one application cannot release a sibling's dependency. */
  leases: Record<string, string[]>;
}
export interface ManagedServicesSnapshot { definitions: ManagedServiceDefinition[]; records: ManagedServiceRecord[] }
export interface ManagedServicesStore { load(): ManagedServicesSnapshot; save(snapshot: ManagedServicesSnapshot): void }
export interface ManagedServiceObservation { pids: number[]; identity: string; version?: ManagedServiceInstance["version"] }
export interface ManagedServicesDependencies {
  coordinator: ManagedServiceCoordinator;
  spawn(definition: ManagedServiceDefinition, cwd: string, interactive?: boolean): Promise<ManagedServiceProcess>;
  terminate(pids: readonly number[], options?: StopOptions): Promise<void>;
  inspectRecovered?(instance: ManagedServiceInstance): Promise<number[]>;
  portAvailable(port: number): Promise<boolean>;
  probe(definition: ManagedServiceDefinition, timeoutMs: number): Promise<boolean>;
  verifyPortOwnership?(definition: ManagedServiceDefinition, pid: number, known: Set<number>): Promise<boolean>;
  observeExisting?(definition: ManagedServiceDefinition): Promise<ManagedServiceObservation | null>;
  /** Explicit user controls only; implementation revalidates source and process birth before signaling. */
  terminateObserved?(definition: ManagedServiceDefinition, observation: ManagedServiceObservation, options?: { force?: boolean }): Promise<void>;
  repositoryVersion?(path: string): Promise<NonNullable<ManagedServiceInstance["version"]>>;
  store?: ManagedServicesStore;
  broadcast?: (instances: ManagedServiceInstance[]) => void;
}
// Detection only opens the terminal. A script can always be operated manually from its logs.
const menuHint = /(?:[↑↓].{0,30}(?:navigate|选择)|space.{0,12}select|enter.{0,12}(?:confirm|submit)|空格.{0,10}选择|回车.{0,10}确认|use arrow keys|❯ .+|◆  .+)/i;
const lineHint = /(?:\[y\/n\]|\(y\/n\)|[?？]|(?:请输入|请选择|输入|enter|select|choose|press|password|username|confirm).{0,80}[:：])\s*$/i;
const maxPromptWait = 5 * 60_000;
// Let the manager report a timeout (and finish rollback) before the host retires the worker.
export const serviceBridgeTimeout = DEFAULT_SERVICE_STARTUP_TIMEOUT_MS + maxPromptWait + 60_000;

interface Entry extends ManagedServiceRecord {
  interactive?: boolean;
  listeners?: ManagedServiceInstance["listeners"];
  confirmation?: { expires: number; observation?: string };
  promptSince?: number;
  promptKind?: "menu" | "line";
  promptTime?: number;
  promptTail?: string;
  observation?: ManagedServiceObservation;
  knownPids?: Set<number>;
  process?: ManagedServiceProcess;
  token?: string;
  pinned?: boolean;
  retryHealth?: boolean;
}
const activeStatuses = new Set(["reserved", "starting", "ready", "unhealthy", "stopping", "cleanup-unconfirmed", "unknown"]);
class ServiceFailure extends Error {
  constructor(public code: ManagedServiceErrorCode, message: string, public instanceId?: string, public validation?: ManagedServiceValidation) { super(message); }
}
const clone = <T>(value: T): T => structuredClone(value);
export const workspaceServiceOwner = (workspaceId: string) => `workspace:${workspaceId}`;

type YieldTurn = (work: Promise<void>) => Promise<void>;
interface Launch {
  graph: Set<string>;
  consumers: Set<string>;
  replacing?: string;
  settled: ReturnType<typeof latch>;
}
interface Startup {
  entry: Entry;
  cancel: AbortController;
  settled: Promise<void>;
}

function latch() {
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  return { done, release };
}

/** Only child startup waits leave the queue. Reservation, publication and rollback remain serialized. */
export class ManagedServicesManager {
  private definitionsMap = new Map<string, ManagedServiceDefinition>();
  private entries = new Map<string, Entry>();
  private pending: Promise<unknown> = Promise.resolve();
  private readonly startups = new Map<string, Startup>();
  private readonly launches = new Set<Launch>();
  private closing = false;
  private closeController = new AbortController();
  private recoveryError?: string;
  private terminalTimer?: ReturnType<typeof setTimeout>;
  private logTimer?: ReturnType<typeof setTimeout>;
  private healthTimer?: ReturnType<typeof setTimeout>;
  private validationTimer?: ReturnType<typeof setTimeout>;
  private validations = new ManagedServiceValidationLeases();
  constructor(private deps: ManagedServicesDependencies) {
    const saved = deps.store?.load();
    for (const def of saved?.definitions ?? []) this.definitionsMap.set(def.id, def);
    for (const record of saved?.records ?? []) {
      // Guard ownership cannot survive app/process restart, even if supplied by an old snapshot.
      delete record.instance.validation; delete record.instance.controllable; delete record.instance.terminal;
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
      const completed = [...this.entries.values()].filter(({ instance }) => instance.ownership !== "external"
        && ["exited", "failed"].includes(instance.status) && instance.stoppedAt && !instance.pids.length);
      if (completed.length) await this.deps.coordinator.releaseServiceClaims?.(completed.map(entry => entry.instance.id));
      for (const entry of this.entries.values()) {
        if (entry.instance.status !== "unknown") continue;
        await this.deps.coordinator.pinCheckout(entry.instance.repositoryPath, entry.instance.id); entry.pinned = true;
        if (entry.instance.ownership !== "external" && entry.identity) {
          try {
            entry.instance.pids = await inspectManagedProcesses([entry.identity]);
            if (!entry.instance.pids.length) {
              await this.assertRecoveredIdle(entry);
              await this.finishRecovered(entry);
            } else {
              entry.instance.processId = entry.identity.pgid;
              entry.instance.error = "已重新核实受管进程，可停止或重启该实例。";
            }
          } catch (error) {
            entry.instance.error = error instanceof Error ? error.message : String(error);
          }
        }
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
  private async enterQueue() {
    const previous = this.pending;
    const turn = latch();
    this.pending = turn.done;
    await previous;
    return turn.release;
  }
  private async transaction<T>(action: (yieldTurn: YieldTurn) => Promise<T>): Promise<ManagedServiceResult<T>> {
    let release = await this.enterQueue();
    const yieldTurn: YieldTurn = async work => {
      release();
      try { await work; }
      finally { release = await this.enterQueue(); }
    };
    try {
      if (this.validations.purgeExpired()) { await this.cleanupUnconsumed(); this.emit(); }
      return { ok: true, value: await action(yieldTurn) };
    } catch (error) {
      return { ok: false, code: error instanceof ServiceFailure ? error.code : "internal",
        error: error instanceof Error ? error.message : String(error), ...(error instanceof ServiceFailure && error.instanceId ? { instanceId: error.instanceId } : {}),
        ...(error instanceof ServiceFailure && error.validation ? { validation: clone(error.validation) } : {}) };
    } finally {
      release();
      this.scheduleValidationExpiry();
    }
  }
  // Only destructive controls wait for a whole graph. Sibling acquisitions wait at
  // individual dependency nodes so that [X,Y] and [Y,X] can never wait on each other.
  private async waitForLaunch(yieldTurn: YieldTurn, matches: (launch: Launch) => boolean) {
    for (;;) {
      const launch = [...this.launches].find(matches);
      if (!launch) return;
      await yieldTurn(launch.settled.done);
    }
  }
  private isLaunching(id: string) {
    return [...this.launches].some(launch => launch.graph.has(id));
  }
  definitions(scope: ManagedServiceScope): Promise<ManagedServiceResult<ManagedServiceDefinition[]>> {
    const read = () => clone([...this.definitionsMap.values()].filter(def => def.workspaceId === scope.workspaceId));
    if (this.startups.size) return Promise.resolve({ ok: true, value: read() });
    return this.transaction(async () => read());
  }
  list(scope: ManagedServiceScope): Promise<ManagedServiceResult<ManagedServiceInstance[]>> {
    // The IPC stop gate must be able to check workspace membership while health is pending.
    const read = () => this.infos().filter(i => i.workspaceId === scope.workspaceId && (!scope.sessionId || i.creatorSessionId === scope.sessionId || i.consumers.includes(scope.sessionId)));
    if (this.startups.size) return Promise.resolve({ ok: true, value: read() });
    return this.transaction(async () => read());
  }
  // Input cannot wait behind acquire/restart: the startup probe may itself need the answer.
  terminal(request: ManagedServiceTerminalRequest): ManagedServiceResult<void> {
    const entry = this.entries.get(request.instanceId);
    const child = entry?.process;
    if (this.closing || !entry || !child?.write || entry.instance.workspaceId !== request.workspaceId
      || !entry.interactive
      || entry.instance.ownership === "external" || !["starting", "ready", "unhealthy"].includes(entry.instance.status)) {
      return { ok: false, code: "not-found", error: "Service terminal unavailable." };
    }
    const invalid = { ok: false, code: "invalid-definition", error: "Invalid terminal request." } as const;
    try {
      if (request.type === "resize") {
        const { cols, rows } = request;
        if (!child.resize || !Number.isInteger(cols) || !Number.isInteger(rows)
          || cols < 10 || cols > 500 || rows < 2 || rows > 200) return invalid;
        child.resize(cols, rows);
      } else if (request.type === "input") {
        const { data } = request;
        if (typeof data !== "string" || !data || data.length > 4096 || data.includes("\0")) return invalid;
        const validation = this.validations.forInstance(entry.instance.id);
        if (validation) return { ok: false, code: "validation-protected", error: "Service is protected.", validation };
        child.write(data);
        if (/[\r\n\x03\x04]/.test(data)) {
          entry.promptTail = "";
          this.setWaiting(entry, false);
        }
      } else return invalid;
      return { ok: true, value: undefined };
    } catch {
      return { ok: false, code: "internal", error: "Service terminal closed." };
    }
  }

  private setWaiting(entry: Entry, waiting: boolean) {
    if (waiting === (entry.promptSince !== undefined)) return;
    if (waiting) entry.promptSince = Date.now();
    else {
      entry.promptTime = (entry.promptTime ?? 0) + Date.now() - entry.promptSince!;
      delete entry.promptSince;
      delete entry.promptKind;
    }
    this.emit();
  }

  private observePrompt(entry: Entry, data: string) {
    // TUI menus repaint only the changed lines. Keep the initial question until submit / cursor restore.
    const tail = ((entry.promptTail ?? "") + data).slice(-1600);
    const restored = Math.max(tail.lastIndexOf("\x1b[?25h"), tail.lastIndexOf("^[[?25h"));
    entry.promptTail = restored < 0 ? tail : tail.slice(restored + (tail[restored] === "^" ? 7 : 6));
    if (restored >= 0) this.setWaiting(entry, false);
    const text = stripVTControlCharacters(entry.promptTail);
    // A compiler warning ending in '?' is a completed log line. A real readline
    // question stays on the open line. Handle a CR/LF arriving in the next chunk.
    const openLine = text.slice(Math.max(text.lastIndexOf("\r"), text.lastIndexOf("\n")) + 1);
    if (menuHint.test(text)) {
      entry.promptKind = "menu";
      this.setWaiting(entry, true);
    } else if (entry.promptKind !== "menu") {
      if (lineHint.test(openLine)) {
        entry.promptKind = "line";
        this.setWaiting(entry, true);
      } else if (entry.promptKind === "line" && /[\r\n]/.test(data)) {
        this.setWaiting(entry, false);
      }
    }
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
      if (this.startups.has(entry.instance.id) || entry.instance.consumers.length || this.validations.forInstance(entry.instance.id)
        || !["ready", "unhealthy"].includes(entry.instance.status)) continue;
      try { await this.stopEntry(entry); } catch (error) { errors.push(String(error)); }
    }
    if (errors.length) throw new ServiceFailure("cleanup-unconfirmed", errors.join("; "));
  }
  save(definition: ManagedServiceDefinition): Promise<ManagedServiceResult<ManagedServiceDefinition>> {
    return this.transaction(async () => {
      const def = await this.validate(definition);
      if (this.isLaunching(def.id) || [...this.entries.values()].some(e => e.instance.definitionId === def.id && activeStatuses.has(e.instance.status))) throw new ServiceFailure("conflict", "Stop and verify the existing service before editing its recipe.");
      const candidate = new Map(this.definitionsMap); candidate.set(def.id, def);
      this.order(def.id, candidate);
      this.definitionsMap.set(def.id, def); this.persist(); this.emit(); return clone(def);
    });
  }
  remove(id: string): Promise<ManagedServiceResult<void>> {
    return this.transaction(async () => {
      if (this.isLaunching(id) || [...this.entries.values()].some(e => e.instance.definitionId === id && activeStatuses.has(e.instance.status))) throw new ServiceFailure("conflict", "Service still has an active or unverified instance.");
      if ([...this.definitionsMap.values()].some(d => d.dependencies.includes(id))) throw new ServiceFailure("conflict", "Another service depends on this definition.");
      this.definitionsMap.delete(id); this.persist(); this.emit();
    });
  }
  acquire(request: ManagedServiceAcquireRequest, workspaceId?: string): Promise<ManagedServiceResult<ManagedServiceInstance>> {
    return this.transaction(yieldTurn => this.acquireRequest(yieldTurn, request, workspaceId));
  }
  /** Only host-scanned or saved recipes qualify. Untrusted scripts keep their write reservation. */
  async tryAcquireCommand(request: {
    command: string; cwd: string; workspaceId: string; consumerId: string; sessionId?: string;
    autoDefinition?: ManagedServiceDefinition | null;
    catalogDefinition?: ManagedServiceDefinition;
    requestedCommand?: string;
    interactiveProject?: boolean;
    canLaunch?: () => boolean;
    projectFingerprint?: (workspaceRoot: string) => Promise<string | undefined>;
  }): Promise<ManagedServiceResult<ManagedServiceInstance> | null> {
    const matchesCommand = (definition: ManagedServiceDefinition) => definition.workspaceId === request.workspaceId
      && (definition.command === request.command || definition.command === request.requestedCommand);
    // An unrelated command should not wait behind a service's interactive startup.
    if (this.startups.size && !request.catalogDefinition && !request.autoDefinition && ![...this.definitionsMap.values()].some(matchesCommand)) return null;
    const result = await this.transaction(async yieldTurn => {
      if (request.canLaunch?.() === false) throw new ServiceFailure("cancelled", "The original session run ended before startup.");
      let cwd: string;
      try { cwd = await realpath(request.cwd); } catch { return null; }
      const matches: ManagedServiceDefinition[] = [];
      for (const definition of this.definitionsMap.values()) {
        if (!matchesCommand(definition)) continue;
        // A panel port override creates a separate recipe without changing the command.
        // Only an explicit catalog launch selects the current default instead of stale
        // variants. Keep manual recipes and live instances in conflict resolution.
        const catalog = request.catalogDefinition;
        if (request.interactiveProject && catalog?.configurationVersion
          && definition.id.startsWith("project-service:") && definition.id !== catalog.id
          && definition.configurationVersion && definition.ports.join(",") !== catalog.ports.join(",")
          && ![...this.entries.values()].some(e => e.instance.definitionId === definition.id && activeStatuses.has(e.instance.status))) continue;
        if ((!definition.trusted || definition.sourcePolicy === "unknown")
          && (definition.id !== request.catalogDefinition?.id || !definition.configurationVersion)) continue;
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
      const detected = request.catalogDefinition ?? request.autoDefinition;
      if (!matches.length && detected) {
        const definition = await this.validate(detected);
        const reserved = request.catalogDefinition && definition.id.startsWith("project-service:")
          && !!definition.configurationVersion && !definition.trusted && definition.sourcePolicy === "unknown";
        if (definition.workspaceId !== request.workspaceId || definition.cwd !== cwd || definition.command !== request.command
          || !(reserved || (definition.trusted && definition.sourcePolicy === "runtime"))) {
          throw new ServiceFailure("invalid-definition", "Detected service does not match the requested command scope.");
        }
        if (this.definitionsMap.has(definition.id)) throw new ServiceFailure("conflict", "Detected service identity is already reserved.");
        const candidate = new Map(this.definitionsMap); candidate.set(definition.id, definition); this.order(definition.id, candidate);
        this.definitionsMap.set(definition.id, definition); this.persist(); matches.push(definition);
      }
      if (!matches.length) return null;
      if (matches.length > 1) throw new ServiceFailure("conflict", "Multiple saved services match this command and directory; choose a service explicitly.");
      const definitionId = matches[0]!.id;
      return this.acquireRequest(yieldTurn, { definitionId, consumerId: request.consumerId, sessionId: request.sessionId }, request.workspaceId,
        { retain: true, canLaunch: request.canLaunch, interactive: request.interactiveProject && request.catalogDefinition?.id === definitionId });
    });
    if (!result.ok) return result;
    return result.value === null ? null : { ok: true, value: result.value };
  }
  private async acquireRequest(yieldTurn: YieldTurn, request: ManagedServiceAcquireRequest, workspaceId?: string,
    options: { retain?: boolean; interactive?: boolean; canLaunch?: () => boolean } = {}): Promise<ManagedServiceInstance> {
    await this.waitForLaunch(yieldTurn, launch => !!launch.replacing &&
      this.order(request.definitionId).some(def => def.id === launch.replacing));
    if (options.canLaunch?.() === false) throw new ServiceFailure("cancelled", "The original session run ended before startup.");
    if (workspaceId && this.definitionsMap.get(request.definitionId)?.workspaceId !== workspaceId) throw new ServiceFailure("not-found", "Service definition is not available in this session workspace.");
    if (this.recoveryError) throw new ServiceFailure("conflict", `Service recovery requires attention: ${this.recoveryError}`);
    if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
    if (!request.consumerId?.trim()) throw new ServiceFailure("invalid-definition", "Consumer identity is required.");
    const added: Entry[] = [];
    const lease = `acquire:${randomUUID()}`;
    const definitions = this.order(request.definitionId);
    const launch: Launch = { graph: new Set(definitions.map(def => def.id)), consumers: new Set([request.consumerId]), settled: latch() };
    this.launches.add(launch);
    try {
      let target: Entry | undefined;
      for (const def of definitions) {
        const entry = await this.ensure(yieldTurn, def, request.sessionId ?? request.consumerId, request.consumerId, !!options.interactive && def.id === request.definitionId);
        const roots = entry.leases[request.consumerId] ?? [];
        if (!roots.includes(lease)) { entry.leases[request.consumerId] = [...roots, lease]; added.push(entry); }
        this.syncConsumers(entry); target = entry;
      }
      for (const entry of added) {
        this.dropLease(entry, request.consumerId, lease);
        entry.leases[request.consumerId] = [...new Set([...(entry.leases[request.consumerId] ?? []), target!.instance.id])];
        this.syncConsumers(entry);
      }
      this.retainKeepAliveGraph(added, !!options.retain);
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
    } finally {
      this.launches.delete(launch);
      launch.settled.release();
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
  private async assertRecoveredIdle(entry: Entry): Promise<void> {
    const instance = entry.instance;
    for (const port of instance.ports) {
      if (!await this.deps.portAvailable(port)) {
        const current = await this.recoveredDefinition(entry);
        const observed = current && await this.deps.observeExisting?.(current);
        if (observed) instance.pids = observed.pids;
        throw new ServiceFailure("port-conflict", `端口 ${port} 仍被占用，无法确认原服务已退出，未发送信号。`, instance.id);
      }
    }
    if (instance.ownership === "external") return;
    const remaining = entry.identity ? await inspectManagedProcesses([entry.identity]) : await this.deps.inspectRecovered?.(instance);
    if (remaining?.length) throw new ServiceFailure("conflict", "仍有可能属于该服务的进程，无法清除记录。", instance.id);
  }
  private async finishRecovered(entry: Entry): Promise<void> {
    if (entry.instance.ownership !== "external") await this.deps.coordinator.releaseServiceClaims?.([entry.instance.id]);
    if (entry.pinned) this.deps.coordinator.unpinCheckout(entry.instance.repositoryPath, entry.instance.id);
    entry.pinned = false; entry.leases = {}; entry.instance.consumers = []; entry.instance.pids = [];
    entry.instance.status = "exited"; entry.instance.stoppedAt = Date.now(); delete entry.identity;
    delete entry.instance.error;
  }
  private rememberTimeout(entry: Entry, error: ManagedStopTimeout): never {
    entry.confirmation = { expires: Date.now() + 60_000, observation: entry.observation?.identity };
    entry.instance.error = error.message;
    this.persist(); this.emit();
    throw new ServiceFailure("stop-timeout", error.message, entry.instance.id);
  }

  acknowledge(request: ManagedServiceAcknowledgeRequest): Promise<ManagedServiceResult<void>> {
    return this.transaction(async () => {
      const entry = this.entries.get(request.instanceId);
      if (!entry) throw new ServiceFailure("not-found", "Service instance not found.");
      if (request.workspaceId !== undefined && request.workspaceId !== entry.instance.workspaceId) throw new ServiceFailure("not-found", "Service instance not found.");
      if (entry.process || entry.token || this.validations.forInstance(entry.instance.id)) throw new ServiceFailure("conflict", "仍有活动实例，不能移除记录。", entry.instance.id);
      if (entry.instance.status === "unknown" && request.completedIds === undefined) {
        await this.assertRecoveredIdle(entry);
        await this.finishRecovered(entry);
        this.persist(); this.emit();
        return;
      }
      const ids = request.completedIds ?? [entry.instance.id];
      if (!Array.isArray(ids) || !ids.includes(entry.instance.id) || (request.completedIds !== undefined && !request.workspaceId))
        throw new ServiceFailure("conflict", "请重新确认要移除的服务记录。", entry.instance.id);
      // Check the entire confirmed snapshot before changing anything. A restart may have
      // added another generation while the dialog was open; never include it implicitly.
      const group = managedServiceHistoryKey(entry.instance);
      const remaining = new Map(this.entries);
      const owned: string[] = [];
      for (const id of ids) {
        const record = remaining.get(id);
        if (!record || managedServiceHistoryKey(record.instance) !== group
          || !isCompletedServiceRecord(record.instance) || record.process || record.token
          || record.pinned || this.validations.forInstance(id))
          throw new ServiceFailure("conflict", "服务记录已变化或仍在使用，请刷新后重试。", entry.instance.id);
        if (record.instance.ownership !== "external") owned.push(id);
        remaining.delete(id);
      }
      if (owned.length) await this.deps.coordinator.releaseServiceClaims?.(owned);
      this.persist(remaining);
      this.entries = remaining;
      this.emit();
    });
  }
  stop(request: ManagedServiceStopRequest): Promise<ManagedServiceResult<void>> {
    if (request.cancelStartupOnly) {
      const startup = this.startups.get(request.instanceId);
      if (!startup || startup.entry.instance.status !== "starting")
        return Promise.resolve({ ok: false, code: "conflict", error: "启动状态已变化，请刷新后再操作。" });
      // An explicit panel action may cancel an old session's startup. A different
      // session still cannot cancel it and validation remains enforced below.
      const panel = request.sessionId === workspaceServiceOwner(startup.entry.instance.workspaceId);
      if (!panel && (!request.sessionId || request.sessionId !== startup.entry.instance.creatorSessionId))
        return Promise.resolve({ ok: false, code: "conflict", error: "请从工作区管理或发起启动的会话取消。" });
      // Wake the acquisition. Only its rollback may release pins/leases or signal this group.
      const graph = this.validationGraph(startup.entry);
      const guard = this.validations.conflict(graph.map(entry => entry.instance.id), request.sessionId);
      if (guard) return Promise.resolve({ ok: false, code: "validation-protected", instanceId: guard.instanceId,
        error: "Another session is validating this service; retry when its protection ends.", validation: guard });
      startup.cancel.abort(new ServiceFailure("cancelled", "已取消启动。", request.instanceId));
      return startup.settled.then(() => this.transaction(async () => {
        const { instance } = startup.entry;
        if (instance.status !== "exited")
          throw new ServiceFailure(startup.entry.confirmation ? "stop-timeout" : "cleanup-unconfirmed", instance.error ?? "无法确认服务已停止。", instance.id);
      }));
    }
    return this.transaction(async yieldTurn => {
      const entry = this.entries.get(request.instanceId);
      if (!entry) throw new ServiceFailure("not-found", "Service instance not found.");
      await this.waitForLaunch(yieldTurn, launch => launch.graph.has(entry.instance.definitionId));
      if (!activeStatuses.has(entry.instance.status)) return;
      this.assertValidationControl(this.validationGraph(entry), request.sessionId);
      await this.stopExplicit(entry, false, request.force);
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
    return this.transaction(async yieldTurn => {
      const definitionId = this.entries.get(request.instanceId)?.instance.definitionId;
      if (definitionId) await this.waitForLaunch(yieldTurn, launch => launch.graph.has(definitionId) ||
        (!!launch.replacing && this.order(definitionId).some(def => def.id === launch.replacing)));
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
      const leases = clone(previous.leases);
      const launch: Launch = { graph: graphIds, consumers: new Set(Object.keys(leases)), replacing: previous.instance.definitionId, settled: latch() };
      const temporary = `restart:${randomUUID()}`;
      let completed = false;
      // stopEntry releases the old root's dependency leases. Hold dependencies throughout replacement.
      for (const entry of retained) {
        if (entry === previous) continue;
        entry.leases[temporary] = [temporary]; this.syncConsumers(entry);
      }
      this.launches.add(launch);
      try {
        await this.stopExplicit(previous, true, request.force);
        const replacements: Entry[] = [];
        for (const definition of definitions) {
          const entry = await this.ensure(yieldTurn, definition, request.sessionId ?? previous.instance.creatorSessionId, temporary);
          replacements.push(entry);
          if (definition.id !== previous.instance.definitionId) {
            entry.leases[temporary] = [temporary];
            this.syncConsumers(entry);
          }
        }
        const replacement = replacements[replacements.length - 1]!;
        this.validations.replaceInstance(previous.instance.id, replacement.instance.id);
        // Restore just the replaced generation. Dependencies may have gained or lost
        // independent leases while its child was warming up.
        replacement.leases = Object.fromEntries(Object.entries(leases).map(([consumer, roots]) => [
          consumer === `keepalive:${previous.instance.id}` ? `keepalive:${replacement.instance.id}` : consumer,
          roots.map(root => root === previous.instance.id ? replacement.instance.id : root),
        ]));
        // Dependencies recreated after an earlier stop have no snapshot of root leases.
        for (const entry of replacements) {
          if (request.sessionId === workspaceServiceOwner(replacement.instance.workspaceId)) {
            // A panel restart takes a workspace lease even for older, session-only
            // recipes. Archiving that original session must not shut down the replacement.
            entry.leases[request.sessionId] = [...new Set([...(entry.leases[request.sessionId] ?? []), replacement.instance.id])];
          }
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
        this.launches.delete(launch);
        launch.settled.release();
        if (!activeStatuses.has(previous.instance.status)) this.validations.releaseInstance(previous.instance.id);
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
    return this.transaction(async yieldTurn => {
      await this.waitForLaunch(yieldTurn, launch => launch.consumers.has(consumerId));
      const errors: string[] = [];
      const roots = new Set([...this.entries.values()].flatMap(entry => entry.leases[consumerId] ?? []));
      for (const root of roots) { try { await this.releaseRoot(consumerId, root); } catch (error) { errors.push(String(error)); } }
      if (errors.length) throw new ServiceFailure("cleanup-unconfirmed", errors.join("; "));
    });
  }
  async shutdown(): Promise<ManagedServiceResult<void>> {
    this.closing = true;
    this.closeController.abort();
    clearTimeout(this.terminalTimer); clearTimeout(this.logTimer); clearTimeout(this.healthTimer); clearTimeout(this.validationTimer);
    this.validations.clear();
    return this.transaction(async yieldTurn => {
      await this.waitForLaunch(yieldTurn, () => true);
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
        await this.terminateOwned(owned);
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
          await this.deps.coordinator.releaseServiceClaims?.([entry.instance.id]); delete entry.identity;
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
  private async ensure(yieldTurn: YieldTurn, def: ManagedServiceDefinition, sessionId: string, consumerId: string, interactiveProject = false): Promise<Entry> {
    // Another graph may have started this dependency while we were waiting for a
    // previous node. Only join its current child, never the rest of that graph.
    const peer = [...this.startups.values()].find(startup => startup.entry.instance.definitionId === def.id);
    if (peer) {
      await yieldTurn(peer.settled);
      if (peer.entry.instance.status !== "ready") throw new ServiceFailure("conflict",
        peer.entry.instance.error || "共享服务启动已结束，请核对后重试。", peer.entry.instance.id);
    }
    if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
    // Re-resolve every launch; a changed symlink cannot escape a previously saved path.
    const current = await this.validate(def);
    const panel = sessionId === workspaceServiceOwner(def.workspaceId);
    const key = JSON.stringify(current);
    const existing = [...this.entries.values()].find(entry => entry.instance.configurationKey === key && activeStatuses.has(entry.instance.status));
    if (existing) {
      if (existing.instance.status !== "ready" && !(existing.instance.ownership === "external" && ["unhealthy", "unknown"].includes(existing.instance.status))) throw new ServiceFailure("conflict", `Existing instance is ${existing.instance.status}; inspect it before replacement.`, existing.instance.id);
      if (!panel && (!def.trusted || def.sourcePolicy === "unknown") && !existing.leases[consumerId]) throw new ServiceFailure("conflict", "Untrusted services cannot be shared across consumers.", existing.instance.id);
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
    const cancel = new AbortController();
    const startup = latch();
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
        // A scanned project explicitly started in the panel retains a write
        // reservation on its repository, not on every sibling in the workspace.
        const scoped = (def.trusted && def.sourcePolicy === "codegen") || (panel && def.id.startsWith("project-service:"));
        entry.token = await this.deps.coordinator.begin({ ownerId: `service:${id}`, workspaceRoot: current.workspaceRoot,
          ...(scoped ? { paths: [current.repositoryPath] } : {}), kind: scoped ? "service" : "command" });
      }
      await this.deps.coordinator.pinCheckout(current.repositoryPath, id); entry.pinned = true;
      entry.instance.version = await this.deps.repositoryVersion?.(current.repositoryPath);
      if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
      this.startups.set(id, { entry, cancel, settled: startup.done });
      entry.instance.status = "starting"; this.persist(); this.emit();
      cancel.signal.throwIfAborted();
      entry.interactive = panel || interactiveProject;
      await yieldTurn(this.startChild(entry, current, cancel));
      cancel.signal.throwIfAborted();
      if (entry.instance.status !== "starting") throw new ServiceFailure("startup-failed", entry.instance.error ?? "Service exited during startup.", id);
      if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
      if (def.dependencies.some(dependency => ![...this.entries.values()].some(item =>
        item.instance.definitionId === dependency && item.instance.status === "ready")))
        throw new ServiceFailure("startup-failed", "依赖服务已停止或未就绪，请先检查依赖服务。", id);
      entry.instance.status = "ready"; this.startHealthMonitor(); this.persist(); this.emit(); return entry;
    } catch (error) {
      const cancelled = cancel.signal.aborted;
      if (cancelled) delete entry.instance.error;
      else entry.instance.error = error instanceof Error ? error.message : String(error);
      try { await this.stopEntry(entry, !cancelled); }
      catch (cleanup) {
        if (cleanup instanceof ServiceFailure && cleanup.code === "stop-timeout") throw cleanup;
        throw new ServiceFailure("cleanup-unconfirmed", `${entry.instance.error ?? "启动回滚未完成"} · ${String(cleanup)}`, id);
      }
      if (cancelled) throw cancel.signal.reason;
      if (error instanceof ServiceFailure) throw error;
      throw new ServiceFailure("startup-failed", entry.instance.error ?? "Service startup failed.", id);
    } finally {
      this.startups.delete(id);
      startup.release();
    }
  }
  private async startChild(entry: Entry, current: ManagedServiceDefinition, cancel: AbortController) {
    const { id } = entry.instance;
    // Session launch grants a terminal to the workspace UI only. The agent bridge
    // never exposes write/resize, and session ownership and trust are unchanged.
    const child = await this.deps.spawn(current, current.cwd!, entry.interactive); entry.process = child;
    entry.instance.processId = child.pid; entry.instance.pids = [child.pid];
    entry.identity = child.identity;
    child.output.on("data", (data: unknown) => {
      if (entry.process !== child) return;
      entry.instance.output = appendServiceOutput(entry.instance.output, String(data));
      if (entry.interactive && child.write) {
        this.observePrompt(entry, String(data));
        // Repaint selections promptly without persisting a new DB snapshot per keystroke.
        if (entry.promptSince !== undefined && !this.terminalTimer && !this.closing) {
          this.terminalTimer = setTimeout(() => { this.terminalTimer = undefined; if (!this.closing) this.emit(); }, 35);
        }
      }
      if (!this.logTimer && !this.closing) this.logTimer = setTimeout(() => { this.logTimer = undefined; this.persist(); this.emit(); }, 250);
    });
    const startup = new AbortController();
    const isCurrent = () => entry.process === child && !["stopping", "cleanup-unconfirmed"].includes(entry.instance.status);
    child.once("exit", (code: number | null) => {
      if (!isCurrent()) return;
      const starting = this.startups.has(id);
      const finished = !starting && code === 0 && !current.ports.length && !current.health;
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
    if (entry.identity) {
      entry.instance.pids = await inspectManagedProcesses([entry.identity]);
      this.persist();
    }
    // Cold builds, JVM initialization and migrations can easily exceed ten seconds.
    // Exits and cancellation wake the health poll immediately.
    const timeout = Math.min(DEFAULT_SERVICE_STARTUP_TIMEOUT_MS, Math.max(50, current.health?.timeoutMs ?? DEFAULT_SERVICE_STARTUP_TIMEOUT_MS));
    // Human selection should not consume the port health budget. Bound the grace
    // period so an unattended prompt cannot hold a reservation forever.
    const started = Date.now();
    const deadline = () => started + timeout + Math.min(maxPromptWait,
      (entry.promptTime ?? 0) + (entry.promptSince === undefined ? 0 : Date.now() - entry.promptSince));
    const signal = AbortSignal.any([this.closeController.signal, startup.signal, cancel.signal]);
    let healthy = false;
    do {
      cancel.signal.throwIfAborted();
      if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
      healthy = await this.deps.probe(current, Math.max(1, Math.min(750, deadline() - Date.now())));
      cancel.signal.throwIfAborted();
      if (this.closing) throw new ServiceFailure("conflict", "Service manager is shutting down.");
      if (healthy || entry.instance.status !== "starting") break;
      await sleep(Math.min(Math.max(10, current.health?.intervalMs ?? 100), Math.max(0, deadline() - Date.now())), undefined, { signal })
        .catch(error => { if (!startup.signal.aborted) throw error; });
      if (startup.signal.aborted) break;
    } while (Date.now() < deadline());
    if (entry.instance.status !== "starting") throw new ServiceFailure("startup-failed", entry.instance.error ?? "Service exited during startup.", id);
    if (!healthy) throw new ServiceFailure("health-timeout", `服务在 ${timeout / 1000} 秒内未就绪，请核对监听地址、端口和服务日志。`, id);
    try {
      await this.verifyOwnership(entry, current);
    } catch (cause) {
      // A busy host can time out during the OS socket snapshot even after TCP is ready.
      // Re-sample once. A proven foreign owner or denied inspection is never retried.
      const failure = cause as { killed?: boolean; code?: number | string; cmd?: string; stderr?: string; message?: string };
      const transient = failure.killed || failure.code === "ETIMEDOUT"
        || failure.message === "Listening PID verification timed out."
        || (failure.code === 1 && /^lsof /.test(failure.cmd ?? "") && !failure.stderr?.trim());
      if (!transient || cause instanceof ServiceFailure || signal.aborted || Date.now() + 150 >= deadline()) throw cause;
      await sleep(150, undefined, { signal });
      if (entry.instance.status !== "starting" || !await this.deps.probe(current, Math.min(750, Math.max(1, deadline() - Date.now())))) throw cause;
      signal.throwIfAborted();
      await this.verifyOwnership(entry, current);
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
    if (entry.identity) entry.instance.pids = await inspectManagedProcesses([entry.identity]);
  }
  private canControlExternal(entry: Entry): boolean {
    return !!this.deps.terminateObserved && !!entry.observation?.identity && !!entry.observation.pids.length
      && ["ready", "unhealthy"].includes(entry.instance.status);
  }
  private async terminateOwned(entries: Entry[], force = false): Promise<void> {
    const roots = entries.map(entry => entry.identity?.pgid ?? entry.process?.pid);
    if (roots.some(pid => !pid || !Number.isSafeInteger(pid) || pid <= 1)) throw new Error("缺少有效的服务进程身份");
    await this.deps.terminate(roots as number[], { force, identities: entries.flatMap(entry => entry.identity ?? []) });
  }
  private async stopExplicit(entry: Entry, preserveValidation = false, force = false): Promise<void> {
    const confirmation = entry.confirmation;
    delete entry.confirmation;
    if (force && (!confirmation || confirmation.expires < Date.now() || confirmation.observation !== entry.observation?.identity)) {
      throw new ServiceFailure("conflict", "请先正常停止当前实例，超时后再确认强制停止。", entry.instance.id);
    }
    if (!activeStatuses.has(entry.instance.status)) return;
    if (entry.instance.ownership === "external") {
      const terminateObserved = this.deps.terminateObserved;
      if (!this.canControlExternal(entry) || !entry.observation || !terminateObserved) throw new ServiceFailure("conflict", "This external service has no verified control path; stop it manually in its original terminal.", entry.instance.id);
      const definition = this.definitionsMap.get(entry.instance.definitionId);
      if (!definition) throw new ServiceFailure("not-found", "Service definition not found.");
      const current = await this.validate(definition);
      if (!current.trusted || current.sourcePolicy !== "runtime" || JSON.stringify(current) !== entry.instance.configurationKey) throw new ServiceFailure("conflict", "External service source must be revalidated before control.", entry.instance.id);
      try { await terminateObserved(current, clone(entry.observation), { force }); }
      catch (error) {
        if (error instanceof ManagedStopTimeout) this.rememberTimeout(entry, error);
        throw new ServiceFailure("cleanup-unconfirmed", error instanceof Error ? error.message : String(error), entry.instance.id);
      }
    } else if (!entry.process && entry.instance.status === "unknown" && !entry.identity) {
      // Legacy records have no birth witness. Inspect the recipe/listeners and old group, never signal a guessed PID.
      if (!this.deps.inspectRecovered) throw new ServiceFailure("conflict", "缺少服务启动凭据，未发送停止信号。", entry.instance.id);
      await this.assertRecoveredIdle(entry);
      await this.finishRecovered(entry);
      this.persist(); this.emit(); return;
    }
    await this.stopEntry(entry, false, preserveValidation, force);
  }
  private async stopEntry(entry: Entry, failed = false, preserveValidation = false, force = false): Promise<void> {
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
    if (entry.instance.status === "unknown" && !entry.identity) throw new ServiceFailure("conflict", "Recovered process identity is unverified; refusing to signal an old PID.", entry.instance.id);
    if (!activeStatuses.has(entry.instance.status)) return;
    entry.instance.status = "stopping"; this.persist(); this.emit();
    try {
      if (entry.process || entry.identity) await this.terminateOwned([entry], force);
      if (!entry.process && entry.identity) await this.assertRecoveredIdle(entry);
      if (entry.token) { await this.deps.coordinator.finish(entry.token, !failed); entry.token = undefined; }
      await this.deps.coordinator.releaseServiceClaims?.([entry.instance.id]);
      delete entry.identity; delete entry.confirmation;
      if (entry.pinned) { this.deps.coordinator.unpinCheckout(entry.instance.repositoryPath, entry.instance.id); entry.pinned = false; }
      entry.process = undefined; entry.instance.pids = []; entry.instance.stoppedAt = Date.now(); entry.instance.status = failed ? "failed" : "exited";
      if (!preserveValidation) this.validations.releaseInstance(entry.instance.id);
      entry.leases = {}; this.syncConsumers(entry);
      for (const consumer of directConsumers) await this.releaseRoot(consumer, entry.instance.id);
      this.persist(); this.emit();
    } catch (error) {
      entry.instance.status = "cleanup-unconfirmed";
      if (error instanceof ManagedStopTimeout) this.rememberTimeout(entry, error);
      entry.instance.error = error instanceof Error ? error.message : String(error); this.persist(); this.emit();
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
    if (entry.listeners && entry.process && instance.status === "ready" && entry.promptSince === undefined)
      instance.listeners = entry.listeners;
    if (entry.process?.write && entry.interactive
      && ["starting", "ready", "unhealthy"].includes(instance.status)) {
      instance.terminal = entry.promptSince === undefined ? "available" : "waiting";
    }
    instance.controllable = entry.instance.ownership !== "external" || this.canControlExternal(entry);
    const validation = this.validations.forInstance(entry.instance.id);
    if (validation) instance.validation = validation;
    return instance;
  }
  private infos(): ManagedServiceInstance[] { return [...this.entries.values()].map(entry => this.info(entry)); }
  private persist(entries = this.entries): void { this.deps.store?.save({ definitions: [...this.definitionsMap.values()], records: [...entries.values()].map(e => ({ instance: e.instance, leases: e.leases, identity: e.identity })) }); }
  private emit(): void { this.deps.broadcast?.(this.infos()); }
  private async refreshLauncherListeners() {
    const roots = [...this.entries.values()].flatMap(entry => {
      const identity = entry.identity;
      const instance = entry.instance;
      if (!entry.process || !identity || instance.ports.length || instance.status !== "ready"
          || entry.promptSince !== undefined || instance.ownership === "external") return [];
      const birth = identity.members.find(([pid]) => pid === identity.pgid)?.[1];
      return birth === undefined ? [] : [{ id: instance.id, pid: identity.pgid, birth, cwd: instance.cwd, entry }];
    });
    if (!roots.length) return;
    let found: ReturnType<typeof launcherListeners> | undefined;
    try {
      const listeners = await listWorkspaceListeners(roots.map(root => root.cwd));
      if (!this.closing && listeners.length) found = launcherListeners(roots, await serviceSnapshot("ancestry"), listeners);
    } catch { /* Visibility is optional. Clear stale evidence on a failed sample. */ }
    if (this.closing) return;
    let changed = false;
    for (const { entry, id } of roots) {
      if (this.entries.get(id) !== entry || !entry.process || entry.instance.status !== "ready") continue;
      const next = found?.get(id);
      if (next?.ports.join() === entry.listeners?.ports.join() && next?.pids.join() === entry.listeners?.pids.join()) continue;
      entry.listeners = next;
      changed = true;
    }
    if (changed) this.emit();
  }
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
      // Sample outside the mutation queue so stop and restart remain responsive.
      if (!this.closing) await this.refreshLauncherListeners();
      this.healthTimer = undefined;
      if ([...this.entries.values()].some(entry => activeStatuses.has(entry.instance.status))) this.startHealthMonitor();
    }, 5000);
    this.healthTimer.unref?.();
  }
}
