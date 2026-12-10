import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type Database from "better-sqlite3";
import { getDb } from "./model-db-connection";
import { getWorkspaceCoordinator, WorkspaceClaimConflict, WorkspaceCoordinator } from "./workspace-control";
import { canonical, inside, overlaps, repoAt } from "./workspace-repository-state";
import { discoverGitRepositories } from "./git-discovery";

const exec = promisify(execFile);
const MAX_ISOLATION_FILES = 20_000;
const MAX_BUFFERED_FILE_BYTES = 64 * 1024 * 1024;
interface IsolationRoute {
  id: string;
  ownerId: string;
  workspaceRoot: string;
  source: string;
  target: string;
  baseline: string;
  files: string[];
  completed: boolean;
  conflict?: string;
  /** Umbrella copy: repository subtrees reconcile using their own routes. */
  children?: string[];
  sourceBranch?: string;
  sourceHead?: string;
}
type FileState = { kind: "file" | "link"; bytes: Buffer; mode: number }
  | { kind: "large"; path: string; size: number; hash: string; mode: number };
export interface AutomaticIsolationResult { pending: string[]; conflicts: string[] }
export interface AutomaticWorkspaceState { sessionId: string; source: string; target: string; state: "working" | "pending" | "conflict"; error?: string }

async function git(cwd: string, args: string[]): Promise<string> {
  return (await exec("git", args, { cwd, windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024 })).stdout;
}
async function filesAt(root: string): Promise<string[]> {
  const names = (await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0").filter(Boolean);
  if (names.length > MAX_ISOLATION_FILES) throw new Error("仓库文件超过 20000 个，无法安全建立隔离基线");
  // Keep ignored runtime inputs such as .env, without sharing mutable dependency or build caches.
  const omittedDirectories = new Set([".git", "node_modules", ".pnpm-store", ".cache", ".next", ".nuxt", ".turbo", "dist", "build", "out", "release", "coverage", ".venv", "venv", "target"]);
  const ignored = (await git(root, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"])).split("\0").filter(Boolean);
  const append = async (name: string): Promise<void> => {
    const clean = name.replace(/\/$/, "");
    if (clean.split(/[\\/]/).some((part) => omittedDirectories.has(part))) return;
    const path = resolve(root, clean);
    if (!inside(root, path)) throw new Error("隔离文件路径超出仓库范围");
    const info = await lstat(path);
    if (info.isDirectory()) for (const child of await readdir(path)) await append(join(clean, child));
    else {
      names.push(clean);
      if (names.length > MAX_ISOLATION_FILES) throw new Error("仓库文件超过 20000 个，无法安全建立隔离基线");
    }
  };
  for (const name of ignored) await append(name);
  const files: string[] = [];
  for (const name of new Set(names)) {
    if (!inside(root, resolve(root, name)) || name === ".git" || name.startsWith(".git/")) throw new Error("Git 文件路径超出仓库范围");
    // Gitlinks and untracked nested repositories are directory entries, not file contents.
    if ((await lstat(resolve(root, name)).catch(() => null))?.isDirectory()) continue;
    files.push(name);
  }
  return files;
}
async function plainFiles(root: string, children: string[]): Promise<string[]> {
  const files: string[] = [];
  let directories = 0;
  const visit = async (path: string): Promise<void> => {
    directories++;
    if (directories > MAX_ISOLATION_FILES) throw new Error("工作区目录过多，无法安全建立隔离基线");
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if ([".git", "node_modules", ".pnpm-store", ".cache", "dist", "build", "out", "release", ".next", ".nuxt", ".turbo", ".venv", "venv", "target", "coverage"].includes(entry.name)) continue;
      const full = join(path, entry.name);
      if (children.some((child) => inside(resolve(root, child), full))) continue;
      if (entry.isDirectory()) await visit(full);
      else {
        files.push(relative(root, full));
        if (files.length > MAX_ISOLATION_FILES) throw new Error("工作区文件超过 20000 个，无法安全建立隔离基线");
      }
    }
  };
  await visit(root);
  return files;
}
async function streamedHash(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const before = await file.stat();
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await file.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error(`源文件正在变化，无法安全建立隔离基线：${path}`);
    }
    return hash.digest("hex");
  } finally { await file.close(); }
}
async function stateAt(root: string, name: string): Promise<FileState | null> {
  const path = resolve(root, name);
  if (!inside(root, path) || !inside(root, await canonical(dirname(path)))) throw new Error("隔离文件路径超出仓库范围");
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return { kind: "link", bytes: Buffer.from(await readlink(path)), mode: info.mode };
    if (!info.isFile()) throw new Error(`不能安全合并非文件路径：${name}`);
    if (info.size > MAX_BUFFERED_FILE_BYTES) return {
      kind: "large", path, size: info.size, hash: await streamedHash(path), mode: info.mode,
    };
    return { kind: "file", bytes: await readFile(path), mode: info.mode };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
function equal(a: FileState | null, b: FileState | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind || (a.mode & 0o111) !== (b.mode & 0o111)) return false;
  if (a.kind === "large" && b.kind === "large") return a.size === b.size && a.hash === b.hash;
  return a.kind !== "large" && b.kind !== "large" && a.bytes.equals(b.bytes);
}
function workspaceTarget(route: Pick<IsolationRoute, "source" | "target" | "workspaceRoot">): string {
  return resolve(route.target, relative(route.source, route.workspaceRoot));
}
async function isolatedState(state: FileState | null, source: string, target: string, root: string, name: string): Promise<FileState | null> {
  if (state?.kind !== "link") return state;
  const logicalTarget = resolve(dirname(join(source, name)), state.bytes.toString());
  if (!inside(root, logicalTarget) || !inside(root, await canonical(logicalTarget))) throw new Error(`符号链接指向工作区外，不能安全隔离：${name}`);
  const privateTarget = resolve(workspaceTarget({ source, target, workspaceRoot: root }), relative(root, logicalTarget));
  return { ...state, bytes: Buffer.from(relative(dirname(join(target, name)), privateTarget) || ".") };
}
async function routeState(route: IsolationRoute, location: "source" | "target" | "baseline", name: string): Promise<FileState | null> {
  const state = await stateAt(route[location], name);
  if (state?.kind !== "link") return state;
  let logicalTarget: string;
  if (location === "target") {
    const physicalTarget = resolve(dirname(join(route.target, name)), state.bytes.toString());
    const root = workspaceTarget(route);
    if (!inside(root, physicalTarget) || !inside(root, await canonical(physicalTarget))) throw new Error(`隔离符号链接越界：${name}`);
    logicalTarget = resolve(route.workspaceRoot, relative(root, physicalTarget));
  } else logicalTarget = resolve(dirname(join(route.source, name)), state.bytes.toString());
  if (!inside(route.workspaceRoot, logicalTarget)) throw new Error(`符号链接指向工作区外：${name}`);
  return { ...state, bytes: Buffer.from(logicalTarget) };
}
async function putState(root: string, name: string, state: FileState | null, expected?: FileState | null): Promise<void> {
  const path = resolve(root, name);
  if (!inside(root, path) || !inside(root, await canonical(dirname(path)))) throw new Error("隔离文件路径超出仓库范围");
  if (!state) {
    if (expected !== undefined && !equal(expected, await stateAt(root, name))) throw new Error(`源文件已变化：${name}`);
    await rm(path, { force: true }); return;
  }
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.zen-merge-${randomUUID()}`);
  try {
    if (state.kind === "link") {
      // Failed link creation (including Windows privilege errors) leaves the destination intact.
      await symlink(state.bytes.toString(), temporary);
    } else if (state.kind === "large") {
      // Keep full private/baseline copies while bounding memory for dumps and assets.
      // Verify the copied bytes before replacement, including concurrent source changes.
      await copyFile(state.path, temporary);
      if ((await lstat(temporary)).size !== state.size || await streamedHash(temporary) !== state.hash) {
        throw new Error(`源文件正在变化，无法安全复制：${name}`);
      }
      if (process.platform !== "win32") await chmod(temporary, state.mode & 0o777);
    } else {
      await writeFile(temporary, state.bytes, { flag: "wx" });
      if (process.platform !== "win32") await chmod(temporary, state.mode & 0o777);
    }
    // Large copies can take time; recheck the destination after staging, not only
    // before copying, so an editor's intervening change is never overwritten.
    if (expected !== undefined && !equal(expected, await stateAt(root, name))) throw new Error(`源文件已变化：${name}`);
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

/** One manager serializes allocation and source reconciliation across all sessions. */
export class AutomaticIsolationManager {
  private readonly routes: IsolationRoute[];
  private queue: Promise<unknown> = Promise.resolve();
  private readonly completing = new Map<string, { root: string; attempts: number }>();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private pendingRetryPasses = 0;
  constructor(private readonly coordinator: WorkspaceCoordinator, private readonly storageRoot: string, private readonly db?: Database.Database) {
    db?.exec("CREATE TABLE IF NOT EXISTS automatic_workspace_routes (id TEXT PRIMARY KEY, route_json TEXT NOT NULL)");
    this.routes = db ? (db.prepare("SELECT route_json FROM automatic_workspace_routes").all() as Array<{ route_json: string }>).map((row) => JSON.parse(row.route_json) as IsolationRoute) : [];
  }
  private atomic<T>(action: () => Promise<T>): Promise<T> {
    const task = this.queue.then(action);
    this.queue = task.catch(() => undefined);
    return task;
  }
  private save(route: IsolationRoute): void {
    this.db?.prepare("INSERT INTO automatic_workspace_routes(id,route_json) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET route_json=excluded.route_json").run(route.id, JSON.stringify(route));
  }
  private async containerFor(ownerId: string, root: string): Promise<string> {
    const existing = this.routes.find((route) => route.ownerId === ownerId && route.workspaceRoot === root);
    if (existing) return dirname(resolve(existing.target, relative(existing.source, root)));
    const storageRoot = await canonical(resolve(this.storageRoot));
    return join(storageRoot, `automatic-${createHash("sha256").update(`${ownerId}\0${root}`).digest("hex").slice(0, 16)}-${randomUUID()}`);
  }
  mappingsForOwner(ownerId: string): Array<{ source: string; target: string }> {
    return this.routes.filter((route) => route.ownerId === ownerId.split("::")[0]).map(({ source, target }) => ({ source, target }));
  }
  states(root: string): AutomaticWorkspaceState[] {
    return this.routes.filter((route) => route.workspaceRoot === root).map((route) => ({ sessionId: route.ownerId, source: route.source, target: route.target, state: route.conflict ? "conflict" : route.completed ? "pending" : "working", error: route.conflict }));
  }
  private scheduleRetry(): void {
    if (this.retryTimer || !this.hasRetryWork()) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.atomic(async () => {
        this.pendingRetryPasses++;
        for (const [ownerId, completion] of this.completing) {
          completion.attempts++;
          if (completion.attempts > 240) { this.completing.delete(ownerId); continue; }
          if (this.coordinator.hasActiveOperations(ownerId)) continue;
          await this.coordinator.releaseCompleted(ownerId);
          for (const route of this.routes) if (route.ownerId === ownerId && route.workspaceRoot === completion.root) { route.completed = true; this.save(route); }
          this.completing.delete(ownerId);
        }
        await this.reconcileCompleted(true);
      }).catch(() => undefined).finally(() => this.scheduleRetry());
    }, 1500);
    this.retryTimer.unref();
  }
  private async allocate(ownerId: string, root: string, source: string): Promise<IsolationRoute> {
    const id = randomUUID();
    const container = await this.containerFor(ownerId, root);
    const target = join(container, "checkout", relative(root, source));
    const baseline = join(container, "baselines", id);
    if (inside(source, target)) throw new Error("隔离目录不能位于源仓库内");
    await mkdir(dirname(target), { recursive: true });
    // Git's detached worktree has its own index. No source reset, stash, checkout or commit is performed.
    const head = await git(source, ["rev-parse", "--verify", "HEAD"]).catch(() => "");
    const sourceBranch = (await git(source, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim();
    if (head.trim()) await git(source, ["worktree", "add", "--detach", "--no-checkout", target, head.trim()]);
    else { await mkdir(target, { recursive: true }); await git(target, ["init", "-q"]); }
    await mkdir(baseline, { recursive: true });
    const files = await filesAt(source);
    for (const name of files) {
      const state = await stateAt(source, name);
      if (!equal(state, await stateAt(source, name))) throw new Error(`源文件正在变化，无法建立安全副本：${name}`);
      await putState(baseline, name, state);
      await putState(target, name, await isolatedState(state, source, target, root, name));
    }
    // Populate only the isolated index; source staged changes and its working files stay intact.
    if (head.trim()) await git(target, ["reset", "--mixed", "HEAD"]);
    const route: IsolationRoute = { id, ownerId, workspaceRoot: root, source, target, baseline, files, completed: false, sourceBranch, sourceHead: head.trim() };
    await this.assertSourceIdentity(route);
    this.routes.push(route);
    this.save(route);
    return route;
  }
  private async allocateUmbrella(ownerId: string, root: string): Promise<void> {
    const repositories = await discoverGitRepositories(root);
    for (const repo of repositories) {
      if (!this.routes.some((route) => route.ownerId === ownerId && route.workspaceRoot === root && route.source === repo.path)) await this.allocate(ownerId, root, repo.path);
    }
    const container = await this.containerFor(ownerId, root);
    const target = join(container, "checkout");
    if (inside(root, target)) throw new Error("隔离目录不能位于源工作区内");
    const id = randomUUID();
    const baseline = join(container, "baselines", id);
    const children = repositories.map((repo) => relative(root, repo.path));
    const files = await plainFiles(root, children);
    await mkdir(target, { recursive: true });
    await mkdir(baseline, { recursive: true });
    for (const name of files) {
      const state = await stateAt(root, name);
      if (!equal(state, await stateAt(root, name))) throw new Error(`源文件正在变化，无法建立安全副本：${name}`);
      await putState(baseline, name, state);
      await putState(target, name, await isolatedState(state, root, target, root, name));
    }
    const route: IsolationRoute = { id, ownerId, workspaceRoot: root, source: root, target, baseline, files, completed: false, children };
    this.routes.push(route);
    this.save(route);
  }
  bridge(rawOwnerId: string, workspaceRoot: string) {
    const ownerId = rawOwnerId.split("::")[0] ?? rawOwnerId;
    const tokens = new Set<string>();
    const routes = async () => {
      const root = await canonical(resolve(workspaceRoot));
      return this.routes.filter((route) => route.ownerId === ownerId && route.workspaceRoot === root).sort((a, b) => b.source.length - a.source.length);
    };
    const resolvePath = async (path: string): Promise<string> => {
      const root = await canonical(resolve(workspaceRoot));
      const target = await canonical(resolve(root, path));
      const mappings = await routes();
      const own = mappings.find((route) => inside(route.target, target));
      if (own) return target;
      if (!inside(root, target)) return target;
      const mapping = mappings.find((route) => inside(route.source, target));
      if (!mapping) return target;
      const mapped = resolve(mapping.target, relative(mapping.source, target));
      if (!inside(mapping.target, await canonical(mapped))) throw new Error("隔离文件路径超出仓库范围");
      return mapped;
    };
    const prepare = (paths?: string[], kind?: "file" | "command", options?: { authorizedExternal?: boolean }) => this.atomic(async () => {
      this.completing.delete(ownerId);
      if (!this.completing.size && this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
      const root = await canonical(resolve(workspaceRoot));
      const logical = paths?.length ? paths : [root];
      for (const path of logical) {
        let mapped = await resolvePath(path);
        const existing = (await routes()).find((route) => inside(route.target, mapped));
        if (existing) { existing.completed = false; existing.conflict = undefined; this.save(existing); continue; }
        const external = !inside(root, mapped);
        if (external && !options?.authorizedExternal) throw new Error("写入路径超出工作区范围");
        if (this.routes.some((route) => route.ownerId !== ownerId && overlaps(route.target, mapped))) {
          throw new Error("隔离目录属于其他会话，不能作为外部写入目标");
        }
        if (external) continue;
        try {
          const probe = await this.coordinator.begin({ ownerId, workspaceRoot: root, paths: [mapped], kind });
          await this.coordinator.finish(probe, false);
        } catch (error) {
          if (!(error instanceof WorkspaceClaimConflict)) throw error;
          const source = await repoAt(mapped);
          if (!source) await this.allocateUmbrella(ownerId, root);
          else if (inside(root, source)) await this.allocate(ownerId, root, source);
          else throw new Error("命令涉及工作区外的仓库，请指定具体仓库 cwd 后执行");
          mapped = await resolvePath(path);
        }
      }
      const mappedPaths = await Promise.all(logical.map(resolvePath));
      const ownRoutes = await routes();
      for (const route of ownRoutes) if (mappedPaths.some((path) => overlaps(route.target, path))) { route.completed = false; route.conflict = undefined; this.save(route); }
      const binding = ownRoutes.find((route) => mappedPaths.every((path) => inside(route.target, path)));
      if (!binding && mappedPaths.some((path) => ownRoutes.some((route) => inside(route.target, path)))) throw new Error("一次写入不能跨多个隔离仓库，请拆分操作");
      const request = { ownerId, workspaceRoot: binding?.target ?? root, paths: mappedPaths, kind, authorizedExternal: options?.authorizedExternal };
      const deadline = Date.now() + 2000;
      let token: string;
      for (;;) {
        try { token = await this.coordinator.begin(request); break; }
        catch (error) {
          const external = mappedPaths.some((path) => !inside(root, path));
          if (!external || !(error instanceof WorkspaceClaimConflict) || Date.now() >= deadline) throw error;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      tokens.add(token);
      this.scheduleRetry();
      return { token, paths: mappedPaths, cwd: kind === "command" ? mappedPaths[0] : undefined };
    });
    return {
      activate: (assertCurrent?: () => void) => this.atomic(async () => {
        assertCurrent?.();
        const currentRoutes = await routes();
        assertCurrent?.();
        this.completing.delete(ownerId);
        if (!this.completing.size && this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
        for (const route of currentRoutes) { route.completed = false; this.save(route); }
        this.scheduleRetry();
      }),
      resolvePath,
      prepare,
      begin: async (paths?: string[], kind?: "file" | "command", options?: { authorizedExternal?: boolean }) => (await prepare(paths, kind, options)).token,
      mappings: async () => (await routes()).map(({ source, target }) => ({ source, target })),
      finish: async (token: string, success: boolean, pendingPid?: number) => {
        if (!tokens.has(token)) throw new Error("写入授权不属于本会话");
        await this.coordinator.finish(token, success, pendingPid);
        tokens.delete(token);
      },
      abortPending: async () => {
        for (const token of [...tokens]) { await this.coordinator.finish(token, false); tokens.delete(token); }
      },
      complete: () => this.atomic(async (): Promise<AutomaticIsolationResult> => {
        this.pendingRetryPasses = 0;
        if (tokens.size || this.coordinator.hasActiveOperations(ownerId)) {
          this.completing.set(ownerId, { root: await canonical(resolve(workspaceRoot)), attempts: 0 });
          this.scheduleRetry();
          return { pending: [workspaceRoot], conflicts: [] };
        }
        this.completing.delete(ownerId);
        if (!this.completing.size && this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
        await this.coordinator.releaseCompleted(ownerId);
        for (const route of await routes()) { route.completed = true; this.save(route); }
        // A source owner's completion also unblocks already completed copies of other sessions.
        await this.reconcileCompleted();
        this.scheduleRetry();
        const remaining = await routes();
        return { pending: remaining.filter((route) => !route.conflict).map((route) => route.source), conflicts: remaining.filter((route) => route.conflict).map((route) => `${route.source}: ${route.conflict}；改动保留在 ${route.target}`) };
      }),
    };
  }
  private reconciliationGroups(skipConflicts: boolean): IsolationRoute[][] {
    const groups: IsolationRoute[][] = [];
    const seen = new Set<IsolationRoute>();
    for (const route of this.routes) {
      if (seen.has(route)) continue;
      const siblings = this.routes.filter((other) => other.ownerId === route.ownerId && other.workspaceRoot === route.workspaceRoot);
      const group = siblings.some((other) => other.children !== undefined) ? siblings : [route];
      for (const item of group) seen.add(item);
      if (group.every((item) => item.completed) && (!skipConflicts || group.every((item) => !item.conflict))) groups.push(group);
    }
    return groups;
  }
  private hasRetryWork(): boolean {
    return !!this.completing.size || (this.pendingRetryPasses < 240 && this.reconciliationGroups(true).length > 0);
  }
  private async reconcileCompleted(skipConflicts = false): Promise<void> {
    for (const group of this.reconciliationGroups(skipConflicts)) await this.reconcileGroup(group);
  }
  private async assertSourceIdentity(route: IsolationRoute): Promise<void> {
    if (route.children !== undefined) return;
    if (route.sourceBranch === undefined) throw new Error("缺少源分支基线，改动保留在工作副本中待核对");
    const branch = (await git(route.source, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim();
    if (branch !== route.sourceBranch) throw new Error("源仓库分支已变化，不能将旧分支改动合入当前分支");
    if (!branch) {
      const head = (await git(route.source, ["rev-parse", "--verify", "HEAD"]).catch(() => "")).trim();
      if (head !== route.sourceHead) throw new Error("源仓库游离 HEAD 已变化，改动保留在工作副本中");
    }
  }
  private async reconcileGroup(group: IsolationRoute[]): Promise<void> {
    const primary = group.find((route) => route.children !== undefined) ?? group[0];
    if (!primary || group.some((route) => this.coordinator.hasActiveOperationsAt(route.target))) return;
    let token: string;
    try {
      // An umbrella lease covers every source repository for the entire plan and apply phase.
      token = await this.coordinator.begin({ ownerId: primary.ownerId, workspaceRoot: primary.source, paths: [primary.source], kind: "command" });
    } catch (error) {
      if (error instanceof WorkspaceClaimConflict) return;
      primary.conflict = error instanceof Error ? error.message : String(error); this.save(primary); return;
    }
    let current = primary;
    try {
      const changes: Array<{ route: IsolationRoute; name: string; before: FileState | null; after: FileState | null }> = [];
      for (const route of group) {
        current = route;
        await this.assertSourceIdentity(route);
        const names = new Set([...route.files, ...await (route.children ? plainFiles(route.target, route.children) : filesAt(route.target))]);
        for (const name of names) {
          const base = await routeState(route, "baseline", name);
          const isolated = await routeState(route, "target", name);
          if (equal(base, isolated)) continue;
          const source = await routeState(route, "source", name);
          let after = isolated;
          if (!equal(base, source) && !equal(source, isolated)) {
            if (!base || !source || !isolated || base.kind !== "file" || source.kind !== "file" || isolated.kind !== "file" || [base, source, isolated].some((item) => item.bytes.includes(0))) throw new Error(`文件冲突：${name}`);
            const mergeRoot = `${route.baseline}.merge`;
            await mkdir(mergeRoot, { recursive: true });
            await writeFile(join(mergeRoot, "source"), source.bytes);
            await writeFile(join(mergeRoot, "base"), base.bytes);
            await writeFile(join(mergeRoot, "isolated"), isolated.bytes);
            try {
              const merged = await exec("git", ["merge-file", "-p", "source", "base", "isolated"], { cwd: mergeRoot, encoding: "buffer", windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024 });
              after = { ...isolated, mode: (isolated.mode & 0o111) === (base.mode & 0o111) ? source.mode : isolated.mode, bytes: merged.stdout };
            } catch { throw new Error(`文件冲突：${name}`); }
          }
          changes.push({ route, name, before: source, after });
        }
      }
      // Validate every repository before any write; retain the entire group on failure.
      for (const route of group) { current = route; await this.assertSourceIdentity(route); }
      for (const change of changes) {
        current = change.route;
        if (!equal(change.before, await routeState(change.route, "source", change.name))) throw new Error(`源文件已变化：${change.name}`);
      }
      for (const change of changes) { current = change.route; await putState(change.route.source, change.name, change.after, change.before); }
      // Preserve the original actor and evidence even when the source already
      // matches the private result, before removing the only persisted mappings.
      for (const route of group) {
        current = route;
        await this.coordinator.transferChanges(route.ownerId, route.target, route.source);
      }
      for (const route of group) {
        this.routes.splice(this.routes.indexOf(route), 1);
        this.db?.prepare("DELETE FROM automatic_workspace_routes WHERE id=?").run(route.id);
      }
    } catch (error) {
      current.conflict = error instanceof Error ? error.message : String(error);
      this.save(current);
    } finally {
      await this.coordinator.finish(token, true);
      await this.coordinator.releaseCompleted(primary.ownerId, primary.source);
    }
  }
}

let manager: AutomaticIsolationManager | undefined;
export function createAutomaticMutationBridge(ownerId: string, workspaceRoot: string) {
  manager ??= new AutomaticIsolationManager(getWorkspaceCoordinator(), join(homedir(), ".zen", "worktrees"), getDb());
  return manager.bridge(ownerId, workspaceRoot);
}

export function getSessionAutomaticMappings(ownerId: string): Array<{ source: string; target: string }> {
  manager ??= new AutomaticIsolationManager(getWorkspaceCoordinator(), join(homedir(), ".zen", "worktrees"), getDb());
  return manager.mappingsForOwner(ownerId);
}

export function getAutomaticWorkspaceStates(root: string): AutomaticWorkspaceState[] {
  manager ??= new AutomaticIsolationManager(getWorkspaceCoordinator(), join(homedir(), ".zen", "worktrees"), getDb());
  return manager.states(root);
}
