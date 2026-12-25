import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";
import {
  canonical,
  overlaps,
  inside,
  repoAt,
  snapshot,
  repositoryId,
} from "./workspace-repository-state";
import type { RepoSnapshot } from "./workspace-repository-state";
import type { WorkspaceOverview, WorkspaceChangeRecord } from "@vela/shared";
import { discoverGitRepositories } from "./git-discovery";
import { execFileAsync } from "./git-exec";
import type {
  RepositoryClaim,
  WorkspaceControlStore,
} from "./workspace-control-store";

export interface MutationRequest {
  ownerId: string;
  workspaceRoot: string;
  paths?: string[];
  kind?: "file" | "command" | "git" | "branch" | "history" | "service";
  /** Internal tool execution has already passed the application approval policy. */
  authorizedExternal?: boolean;
}
interface MutationTicket {
  id: string;
  request: MutationRequest;
  root: string;
  scopes: string[];
  existing: Set<string>;
  before: RepoSnapshot[];
  targets: string[];
}

export class WorkspaceClaimConflict extends Error {
  constructor(readonly repositoryPath: string, ownerId: string, recoveryRequired?: boolean) {
    super(`仓库 ${basename(repositoryPath)} 由会话 ${ownerId} 占用${recoveryRequired ? "，上次执行需先核对并交接" : ""}`);
  }
}

/** One main-process coordinator. Every grant is checked atomically before effects begin. */
export class WorkspaceCoordinator {
  private readonly claims = new Map<string, RepositoryClaim>();
  private readonly tickets = new Map<string, MutationTicket>();
  private readonly pins = new Map<string, Set<string>>();
  private readonly pinAliases = new Map<string, string>();
  private readonly records: WorkspaceChangeRecord[];
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly store?: WorkspaceControlStore,
    private readonly readTimeoutMs = 20_000,
  ) {
    for (const claim of store?.claims() ?? [])
      this.claims.set(claim.path, claim);
    this.records = store?.changes() ?? [];
  }
  private atomic<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => undefined);
    return result;
  }
  private async readPhase<T>(action: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        action(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  "仓库状态核对超时，请检查目录或Git；未授予新的写入权限",
                ),
              ),
            this.readTimeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  private save(claim: RepositoryClaim): void {
    this.store?.putClaim(claim);
    this.claims.set(claim.path, claim);
  }
  private remove(path: string): void {
    this.store?.deleteClaim(path);
    this.claims.delete(path);
  }

  begin(request: MutationRequest): Promise<string> {
    return this.atomic(async () => {
      // Preparation is read-only. If it times out, its late result has no path to
      // commit a grant, and unrelated requests can continue through the queue.
      const { root, targets, scopes, before, existing } = await this.readPhase(
        async () => {
          request = {
            ...request,
            ownerId: request.ownerId?.split("::")[0] ?? "",
          };
          if (!request.ownerId?.trim() || !request.workspaceRoot?.trim())
            throw new Error("缺少会话或工作区身份");
          const root = await canonical(resolve(request.workspaceRoot));
          const targets = await Promise.all(
            (request.paths ?? []).map((path) => canonical(resolve(root, path))),
          );
          if (targets.some((path) => !inside(root, path)) && !request.authorizedExternal)
            throw new Error("写入路径超出工作区范围");
          const broad = !targets.length;
          const repos = broad ? await discoverGitRepositories(root) : [];
          const scopes = broad
            ? [root]
            : [
                ...new Set(
                  await Promise.all(
                    targets.map(async (path) => inside(root, path) ? (await repoAt(path)) ?? root : path),
                  ),
                ),
              ];
          for (const scope of scopes)
            for (const claim of this.claims.values()) {
              if (overlaps(scope, claim.path)) {
                const isManualIdleOverride =
                  request.ownerId === "manual" &&
                  request.kind !== "command" &&
                  // Between tool calls, uncommitted agent edits still belong to the session.
                  // Manual Git operations may reconcile them, a file write must not replace them.
                  !(request.kind === "file" && claim.dirtyOwned) &&
                  claim.activeOperations === 0 &&
                  !claim.recoveryRequired;
                if (!isManualIdleOverride && (claim.ownerId !== request.ownerId || claim.recoveryRequired)) {
                  throw new WorkspaceClaimConflict(claim.path, claim.ownerId, claim.recoveryRequired);
                }
              }
            }
          const versionChange =
            request.kind === "branch" || request.kind === "history";
          for (const ticket of this.tickets.values()) {
            const otherVersionChange =
              ticket.request.kind === "branch" ||
              ticket.request.kind === "history";
            if (
              (versionChange || otherVersionChange) &&
              scopes.some((scope) =>
                ticket.scopes.some((other) => overlaps(scope, other)),
              )
            )
              throw new Error("仓库仍有执行中的写入或版本切换，请稍后重试");
          }
          if (
            request.kind === "branch" ||
            request.kind === "history"
          ) {
            for (const [path, ids] of this.pins)
              if (scopes.some((scope) => overlaps(scope, path)) && ids.size)
                throw new Error(
                  `仓库仍被服务 ${[...ids].join(", ")} 使用，请先停止服务`,
                );
          }
          const paths = [
            ...new Set(
              broad
                ? repos.map((repo) => repo.path)
                : (await Promise.all(targets.map(async (path) => {
                    const repo = await repoAt(path);
                    if (repo) return [repo];
                    if (inside(root, path) && request.kind === "command" && (await stat(path).catch(() => null))?.isDirectory())
                      return (await discoverGitRepositories(path)).map((item) => item.path);
                    return [];
                  }))).flat(),
            ),
          ];
          const before: RepoSnapshot[] = [];
          for (const path of paths) before.push(await snapshot(path, targets));
          if (
            request.kind === "branch" &&
            before.some((repo) => repo.dirtyFiles.length)
          )
            throw new Error("仓库有未处理改动，不能切换分支");
          const existing = new Set(
            scopes.filter((scope) => this.claims.has(scope)),
          );
          return { root, targets, scopes, before, existing };
        },
      );
      const id = randomUUID();
      for (const path of scopes) {
        const previous = this.claims.get(path);
        this.save({
          path,
          ownerId: request.ownerId,
          activeOperations: (previous?.activeOperations ?? 0) + 1,
          dirtyOwned: previous?.dirtyOwned,
        });
      }
      this.tickets.set(id, {
        id,
        request: { ...request, ownerId: request.ownerId.split("::")[0]! },
        root,
        scopes,
        existing,
        before,
        targets,
      });
      return id;
    });
  }

  finish(token: string, success: boolean, pendingPid?: number): Promise<void> {
    if (pendingPid && Number.isSafeInteger(pendingPid) && pendingPid > 1) {
      // Legacy background commands retain their authorization in main after the worker returns.
      const known = new Set<number>([pendingPid]);
      const poll = async () => {
        if (!this.tickets.has(token)) return;
        try {
          const { probeAgentCommandPids } = await import("@vela/tools-terminal");
          if (!(await probeAgentCommandPids(pendingPid, known)).length) {
            await this.finish(token, success);
            return;
          }
        } catch {
          /* Unknown process state must keep the grant, never pretend safe release. */
        }
        const timer = setTimeout(() => void poll(), 1500);
        timer.unref();
      };
      void poll();
      return Promise.resolve();
    }
    return this.atomic(async () => {
      const ticket = this.tickets.get(token);
      if (!ticket) return;
      const afterByPath = await this.readPhase(async () => {
        const states = new Map<string, RepoSnapshot & { committedPaths?: string[] }>();
        for (const before of ticket.before) {
          const present = (
            await stat(before.path).catch(() => null)
          )?.isDirectory();
          states.set(
            before.path,
            present
              ? await snapshot(before.path, ticket.targets)
              : {
                  ...before,
                  dirtyFiles: [],
                  hashes: new Map(
                    [...before.hashes.keys()].map((path) => [path, "missing"]),
                  ),
                },
          );
          const after = states.get(before.path);
          if (after?.head && after.head !== before.head) {
            const args = before.head
              ? ["diff", "--name-only", "-z", before.head, after.head, "--"]
              : ["ls-tree", "-r", "--name-only", "-z", after.head];
            const { stdout } = await execFileAsync("git", args, {
              cwd: before.path, timeout: 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
            });
            after.committedPaths = stdout.split("\0").filter(Boolean);
          }
        }
        return states;
      });
      const changedRepos = new Set<string>();
      for (const before of ticket.before) {
        const after = afterByPath.get(before.path)!;
        const paths = new Set([
          ...before.hashes.keys(),
          ...after.hashes.keys(),
          ...(after.committedPaths ?? []),
        ]);
        const committed = new Set(after.committedPaths);
        for (const path of paths) {
          const old = before.hashes.get(path),
            next = after.hashes.get(path);
          if (!committed.has(path) && (old === next || (!old && !after.dirtyFiles.includes(path))))
            continue;
          // A clean target hash differs from "not dirty" only when it actually changed.
          if (!committed.has(path) && !next && !before.dirtyFiles.includes(path)) continue;
          changedRepos.add(before.path);
          {
            const knownFile = ticket.request.kind === "file" && success;
            const record: WorkspaceChangeRecord = {
              id: randomUUID(),
              sessionId: ticket.request.ownerId,
              repositoryId: repositoryId(before.path),
              repositoryName: basename(before.path),
              repositoryPath: before.path,
              path,
              branch: before.branch,
              head: before.head,
              source: knownFile ? "file" : "command",
              certainty: knownFile ? "confirmed" : "observed",
              at: Date.now(),
            };
            this.store?.addChange(record);
            this.records.unshift(record);
          }
        }
        if (
          after.dirtyFiles.length &&
          changedRepos.has(before.path) &&
          !ticket.scopes.includes(before.path) &&
          (!ticket.request.authorizedExternal || inside(ticket.root, before.path))
        ) {
          const old = this.claims.get(before.path);
          this.save({
            path: before.path,
            ownerId: ticket.request.ownerId,
            activeOperations: old?.activeOperations ?? 0,
            dirtyOwned: true,
          });
        } else if (after.dirtyFiles.length && changedRepos.has(before.path)) {
          const claim = this.claims.get(before.path);
          if (claim) this.save({ ...claim, dirtyOwned: true });
        }
      }
      for (const scope of ticket.scopes) {
        const claim = this.claims.get(scope);
        if (!claim) continue;
        const activeOperations = Math.max(0, claim.activeOperations - 1);
        const dirty = (afterByPath.get(scope)?.dirtyFiles.length ?? 0) > 0;
        if (!activeOperations && ticket.request.authorizedExternal && !inside(ticket.root, scope)) this.remove(scope);
        else if (
          !activeOperations &&
          ((!claim.dirtyOwned &&
            !changedRepos.has(scope) &&
            !ticket.existing.has(scope)) ||
            !dirty)
        )
          this.remove(scope);
        else this.save({ ...claim, activeOperations });
      }
      this.tickets.delete(token);
    });
  }

  /** Only called for an exact, terminal generation by the host service manager. A
   * command can touch several repositories; keep every file and its change log. */
  releaseServiceClaims(instanceIds: readonly string[]): Promise<void> {
    return this.atomic(async () => {
      const owners = new Set(instanceIds.map(id => `service:${id}`));
      for (const ticket of this.tickets.values()) owners.delete(ticket.request.ownerId);
      for (const claim of this.claims.values()) {
        if (claim.activeOperations) owners.delete(claim.ownerId);
      }
      for (const claim of this.claims.values()) {
        if (owners.has(claim.ownerId)) this.remove(claim.path);
      }
    });
  }

  release(ownerId: string, repoPath?: string): Promise<void> {
    return this.releaseClaims(ownerId, repoPath, true);
  }
  /** Automatic completion cannot prove that an interrupted process tree stopped. */
  releaseCompleted(ownerId: string, repoPath?: string): Promise<void> {
    return this.releaseClaims(ownerId, repoPath, false);
  }
  private releaseClaims(ownerId: string, repoPath: string | undefined, includeRecovery: boolean): Promise<void> {
    return this.atomic(async () => {
      const target = repoPath ? await canonical(resolve(repoPath)) : undefined;
      const matches = [...this.claims.values()].filter(
        (claim) =>
          claim.ownerId === ownerId &&
          (includeRecovery || !claim.recoveryRequired) &&
          (!target || overlaps(target, claim.path)),
      );
      if (matches.some((claim) => claim.activeOperations > 0))
        throw new Error("仍有执行中的操作，不能交接写入权");
      for (const claim of matches) this.remove(claim.path);
    });
  }
  hasActiveOperations(ownerId: string): boolean {
    return [...this.claims.values()].some(
      (claim) => claim.ownerId === ownerId && claim.activeOperations > 0,
    );
  }
  hasActiveOperationsAt(path: string): boolean {
    return [...this.claims.values()].some((claim) => claim.activeOperations > 0 && overlaps(path, claim.path));
  }
  pinCheckout(path: string, id: string): Promise<void> {
    return this.atomic(async () => {
      const key = await canonical(path);
      if (
        [...this.tickets.values()].some(
          (ticket) =>
            (ticket.request.kind === "branch" ||
              ticket.request.kind === "history") &&
            ticket.scopes.some((scope) => overlaps(scope, key)),
        )
      )
        throw new Error("仓库正在切换版本，请稍后启动服务");
      this.pinAliases.set(resolve(path), key);
      const set = this.pins.get(key) ?? new Set<string>();
      set.add(id);
      this.pins.set(key, set);
    });
  }
  unpinCheckout(path: string, id: string): void {
    this.pins
      .get(this.pinAliases.get(resolve(path)) ?? resolve(path))
      ?.delete(id);
  }
  /** Retain the actor and actual private history after a successful merge retires its route. */
  transferChanges(ownerId: string, targetPath: string, sourcePath: string): Promise<void> {
    return this.atomic(async () => {
      const target = await canonical(targetPath);
      const source = await canonical(sourcePath);
      const changes = this.records.filter((record) => record.sessionId === ownerId);
      for (const record of changes) {
        // Older records are identifiable for an exact Git-root route as well.
        const path = record.repositoryPath ?? (record.repositoryId === repositoryId(target) ? target : undefined);
        if (!path || !inside(target, path)) continue;
        const mapped = await canonical(resolve(source, relative(target, path)));
        if (!inside(source, mapped) || mapped !== await repoAt(mapped)) continue;
        const id = `${record.id}:source:${repositoryId(mapped)}`;
        if (this.records.some((existing) => existing.id === id)) continue;
        const transferred: WorkspaceChangeRecord = {
          ...record, id, repositoryId: repositoryId(mapped),
          repositoryPath: mapped, repositoryName: basename(mapped),
        };
        delete transferred.executionPath;
        this.store?.addChange(transferred);
        this.records.unshift(transferred);
      }
    });
  }
  async overview(
    workspaceId: string,
    rootPath: string,
    sessionId?: string,
  ): Promise<WorkspaceOverview> {
    return this.readPhase(async () => {
      const root = await canonical(rootPath);
      const sessionRecords = sessionId === undefined
        ? this.records
        : this.records.filter((record) => record.sessionId === sessionId);
      const touchedIds = new Set(sessionRecords.map((record) => record.repositoryId));
      // Old persisted records lack a canonical path; only those need discovery.
      const candidates = sessionId === undefined || sessionRecords.some((record) => !record.repositoryPath)
        ? await discoverGitRepositories(root)
        : [];
      if (sessionId !== undefined) {
        const paths = new Set(sessionRecords.flatMap((record) => record.repositoryPath ? [record.repositoryPath] : []));
        for (const path of paths) {
          if (!overlaps(root, path)) continue;
          const real = await canonical(path);
          if (!overlaps(root, real) || real !== await repoAt(real)) continue;
          if (!inside(root, real) && real !== await repoAt(root)) continue;
          if (!candidates.some((repo) => repo.path === real)) candidates.push({
            path: real, name: basename(real), relativePath: relative(root, real) || ".",
          });
        }
      }
      const repositories: WorkspaceOverview["repositories"] = [];
      for (const repo of candidates.sort((a, b) => a.relativePath.localeCompare(b.relativePath))) {
        if (sessionId !== undefined && !touchedIds.has(repositoryId(repo.path))) continue;
        const claim = [...this.claims.values()].find((item) =>
          overlaps(item.path, repo.path),
        );
        try {
          const state = await snapshot(repo.path);
          repositories.push({
            id: repositoryId(repo.path),
            ...repo,
            branch: state.branch,
            head: state.head,
            dirtyFiles: state.dirtyFiles,
            ownerId: claim?.ownerId,
            activeOperations: claim?.activeOperations ?? 0,
            pinnedServices: [...(this.pins.get(repo.path) ?? [])],
          });
        } catch (error) {
          repositories.push({
            id: repositoryId(repo.path),
            ...repo,
            branch: "",
            head: "",
            dirtyFiles: [],
            ownerId: claim?.ownerId,
            activeOperations: claim?.activeOperations ?? 0,
            pinnedServices: [],
            error: error instanceof Error ? error.message : "Git状态不可用",
          });
        }
      }
      const ids = new Set(repositories.map((repo) => repo.id));
      return {
        workspaceId,
        root,
        repositories,
        changes: this.records.filter(
          (record) =>
            ids.has(record.repositoryId) &&
            (!sessionId || record.sessionId === sessionId),
        ),
        sessions: [],
      };
    });
  }
}

let singleton: WorkspaceCoordinator | undefined;
export function getWorkspaceCoordinator(): WorkspaceCoordinator {
  if (!singleton) {
    // Lazy dependency keeps the coordinator usable in utility-free unit tests.
    singleton = new WorkspaceCoordinator(runtimeStore());
  }
  return singleton;
}
import { getDb } from "./model-db-connection";
import { SqliteWorkspaceControlStore } from "./workspace-control-store";
function runtimeStore(): SqliteWorkspaceControlStore {
  return new SqliteWorkspaceControlStore(getDb());
}
export function createMutationBridge(ownerId: string, workspaceRoot: string) {
  const tokens = new Set<string>();
  return {
    async begin(paths?: string[], kind?: "file" | "command"): Promise<string> {
      const token = await getWorkspaceCoordinator().begin({
        ownerId: ownerId.split("::")[0]!,
        workspaceRoot,
        paths,
        kind,
      });
      tokens.add(token);
      return token;
    },
    async finish(
      token: string,
      success: boolean,
      pendingPid?: number,
    ): Promise<void> {
      if (!tokens.has(token)) throw new Error("写入授权不属于本会话");
      await getWorkspaceCoordinator().finish(token, success, pendingPid);
      tokens.delete(token);
    },
    async abortPending(): Promise<void> {
      // Called by the host only after worker exit, command cleanup and host effects settle.
      for (const token of [...tokens]) {
        await getWorkspaceCoordinator().finish(token, false);
        tokens.delete(token);
      }
    },
  };
}
export async function withWorkspaceMutation<T>(
  request: MutationRequest,
  action: () => T | Promise<T>,
): Promise<T> {
  const coordinator = getWorkspaceCoordinator();
  const token = await coordinator.begin(request);
  let success = false;
  try {
    const result = await action();
    success = true;
    return result;
  } finally {
    await coordinator.finish(token, success);
  }
}
