import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { getDb } from "../model-db-connection";
import { discoverGitRepositoriesDetailed } from "../git-discovery";
import { isWithinRoot, listEnabledMemory, matchProjectMemory } from "./memory";
import { readWorkIntegrationSettings } from "./settings";
import type {
  WorkRepositoryItemLink,
  WorkRepositoryMemory,
  WorkRepositoryScanState,
  WorkRepositorySummary,
  WorkRepositoryUpdateInput,
} from "@vela/shared";

const execFileAsync = promisify(execFile);
const GIT_QUERY_TIMEOUT_MS = 4_000;
const SCAN_CACHE_MS = 10 * 60_000;

const scanSeq = new Map<string, number>();
const inFlight = new Map<string, Promise<WorkRepositoryMemory>>();

function ensureTables(): void {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS wi_repositories (
      id TEXT PRIMARY KEY,
      owner_open_id TEXT NOT NULL,
      path TEXT NOT NULL,
      authorized_root TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      name TEXT NOT NULL,
      branch TEXT,
      head TEXT,
      tag TEXT,
      last_commit_at INTEGER,
      first_scanned_at INTEGER NOT NULL,
      last_scanned_at INTEGER NOT NULL,
      available INTEGER NOT NULL DEFAULT 1,
      ignored INTEGER NOT NULL DEFAULT 0,
      scan_complete INTEGER NOT NULL DEFAULT 1,
      scan_note TEXT,
      UNIQUE(owner_open_id, path)
    );
    CREATE INDEX IF NOT EXISTS idx_wi_repositories_owner ON wi_repositories(owner_open_id);
    CREATE TABLE IF NOT EXISTS wi_repository_items (
      owner_open_id TEXT NOT NULL,
      repository_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      basis TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      linked_at INTEGER NOT NULL,
      confirmed_at INTEGER NOT NULL,
      PRIMARY KEY (owner_open_id, repository_id, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_wi_repository_items_item ON wi_repository_items(owner_open_id, item_id);
    CREATE TABLE IF NOT EXISTS wi_repository_scan (
      owner_open_id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      scanned_at INTEGER,
      note TEXT
    );
  `);
}

async function gitText(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout: GIT_QUERY_TIMEOUT_MS,
    maxBuffer: 256 * 1024,
  });
  return stdout.trim();
}

async function gitFacts(repoPath: string): Promise<{
  branch: string | null;
  head: string | null;
  tag: string | null;
  lastCommitAt: number | null;
}> {
  const [branch, head, tag, commit] = await Promise.all([
    gitText(repoPath, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => null),
    gitText(repoPath, ["rev-parse", "--short", "HEAD"]).catch(() => null),
    gitText(repoPath, ["describe", "--tags", "--exact-match"]).catch(() => null),
    gitText(repoPath, ["log", "-1", "--format=%ct"]).catch(() => null),
  ]);
  const seconds = commit ? Number(commit) : NaN;
  return {
    branch: branch || null,
    head: head || null,
    tag: tag || null,
    lastCommitAt: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null,
  };
}

async function mapLimited<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await run(items[index]!);
    }
  });
  await Promise.all(workers);
  return out;
}

interface RepoRow {
  id: string;
  owner_open_id: string;
  path: string;
  authorized_root: string;
  relative_path: string;
  name: string;
  branch: string | null;
  head: string | null;
  tag: string | null;
  last_commit_at: number | null;
  first_scanned_at: number;
  last_scanned_at: number;
  available: number;
  ignored: number;
  scan_complete: number;
  scan_note: string | null;
}

interface LinkRow {
  repository_id: string;
  item_id: string;
  basis: string;
  enabled: number;
  linked_at: number;
  confirmed_at: number;
  title: string | null;
  status: string | null;
  project_kind: string | null;
  plan_version: string | null;
  plan_start_at: number | null;
  plan_end_at: number | null;
}

function toSummary(row: RepoRow): WorkRepositorySummary {
  return {
    id: row.id,
    path: row.path,
    relativePath: row.relative_path,
    name: row.name,
    branch: row.branch,
    head: row.head,
    tag: row.tag,
    lastCommitAt: row.last_commit_at,
    firstScannedAt: row.first_scanned_at,
    lastScannedAt: row.last_scanned_at,
    available: row.available === 1,
    ignored: row.ignored === 1,
    scanComplete: row.scan_complete === 1,
    scanNote: row.scan_note,
  };
}

/** 当前账号的自动仓库记忆：仓库事实 + 与工单的关联（版本/排期实时取自工单最新值） */
export function listRepositoryMemory(ownerOpenId: string): WorkRepositoryMemory {
  ensureTables();
  const db = getDb();
  const repos = db
    .prepare("SELECT * FROM wi_repositories WHERE owner_open_id = ? ORDER BY relative_path ASC")
    .all(ownerOpenId) as RepoRow[];
  const links = db
    .prepare(
      `SELECT l.repository_id, l.item_id, l.basis, l.enabled, l.linked_at, l.confirmed_at,
              i.title, i.status, i.project_kind, i.plan_version, i.plan_start_at, i.plan_end_at
       FROM wi_repository_items l
       LEFT JOIN wi_items i ON i.id = l.item_id AND i.owner_open_id = l.owner_open_id
       WHERE l.owner_open_id = ? AND (i.id IS NULL OR i.deleted_at IS NULL)
       ORDER BY l.confirmed_at DESC`,
    )
    .all(ownerOpenId) as LinkRow[];
  const scan = db
    .prepare("SELECT state, scanned_at, note FROM wi_repository_scan WHERE owner_open_id = ?")
    .get(ownerOpenId) as
    | { state: string; scanned_at: number | null; note: string | null }
    | undefined;
  const scanState = (["complete", "limited", "cancelled", "failed"] as WorkRepositoryScanState[]).includes(
    scan?.state as WorkRepositoryScanState,
  )
    ? (scan!.state as WorkRepositoryScanState)
    : "complete";
  return {
    repositories: repos.map(toSummary),
    links: links.map((row) => ({
      repositoryId: row.repository_id,
      itemId: row.item_id,
      title: row.title ?? "",
      status: (row.status ?? "todo") as WorkRepositoryItemLink["status"],
      projectKind:
        row.project_kind === "requirement" || row.project_kind === "defect" || row.project_kind === "task"
          ? row.project_kind
          : null,
      planVersion: row.plan_version ?? null,
      planStartAt: row.plan_start_at ?? null,
      planEndAt: row.plan_end_at ?? null,
      basis: (["workspace", "memory", "history", "manual"] as const).includes(
        row.basis as WorkRepositoryItemLink["basis"],
      )
        ? (row.basis as WorkRepositoryItemLink["basis"])
        : "workspace",
      enabled: row.enabled === 1,
      linkedAt: row.linked_at,
      confirmedAt: row.confirmed_at,
    })),
    scan: { state: scanState, scannedAt: scan?.scanned_at ?? null, note: scan?.note ?? null },
  };
}

/** 真实路径规范化；路径尚不存在时规范化最近的已存在祖先再拼回剩余部分 */
function canonicalPath(path: string): string {
  let current = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      rest.push(basename(current));
      current = parent;
    }
  }
}

function findContainingRepo(repos: RepoRow[], candidatePath: string): RepoRow | null {
  let best: RepoRow | null = null;
  for (const repo of repos) {
    if (!isWithinRoot(candidatePath, repo.path)) continue;
    if (!best || repo.path.length > best.path.length) best = repo;
  }
  return best;
}

/** 把明确选择的工单工作目录关联到对应授权仓库（工单级，不泛化到整个项目空间） */
export function linkItemWorkspace(ownerOpenId: string, itemId: string, workspacePath: string): void {
  ensureTables();
  try {
    const candidate = canonicalPath(workspacePath);
    const db = getDb();
    const repos = db
      .prepare("SELECT * FROM wi_repositories WHERE owner_open_id = ? AND available = 1 AND ignored = 0")
      .all(ownerOpenId) as RepoRow[];
    const repo = findContainingRepo(repos, candidate);
    if (!repo) return;
    const now = Date.now();
    db.prepare(
      `INSERT INTO wi_repository_items (owner_open_id, repository_id, item_id, basis, enabled, linked_at, confirmed_at)
       VALUES (?, ?, ?, 'workspace', 1, ?, ?)
       ON CONFLICT(owner_open_id, repository_id, item_id) DO UPDATE SET
         basis = excluded.basis, enabled = 1, confirmed_at = excluded.confirmed_at`,
    ).run(ownerOpenId, repo.id, itemId, now, now);
  } catch {
    // 关联失败不阻断工单目录保存
  }
}

/** 用户纠正仓库关联 / 忽略仓库（只操作当前账号） */
export function updateRepositoryMemory(ownerOpenId: string, input: WorkRepositoryUpdateInput): boolean {
  ensureTables();
  const db = getDb();
  const repo = db
    .prepare("SELECT id FROM wi_repositories WHERE id = ? AND owner_open_id = ?")
    .get(input.repositoryId ?? "", ownerOpenId) as { id: string } | undefined;
  if (!repo) return false;
  const now = Date.now();
  if (input.ignored !== undefined) {
    db.prepare("UPDATE wi_repositories SET ignored = ? WHERE id = ? AND owner_open_id = ?").run(
      input.ignored ? 1 : 0,
      repo.id,
      ownerOpenId,
    );
  }
  if (input.itemId && input.linked !== undefined) {
    const item = db
      .prepare("SELECT id FROM wi_items WHERE id = ? AND owner_open_id = ? AND deleted_at IS NULL")
      .get(input.itemId, ownerOpenId) as { id: string } | undefined;
    if (!item) return false;
    if (input.linked) {
      db.prepare(
        `INSERT INTO wi_repository_items (owner_open_id, repository_id, item_id, basis, enabled, linked_at, confirmed_at)
         VALUES (?, ?, ?, 'manual', 1, ?, ?)
         ON CONFLICT(owner_open_id, repository_id, item_id) DO UPDATE SET
           basis = 'manual', enabled = 1, confirmed_at = excluded.confirmed_at`,
      ).run(ownerOpenId, repo.id, input.itemId, now, now);
    } else {
      db.prepare(
        "UPDATE wi_repository_items SET enabled = 0, confirmed_at = ? WHERE owner_open_id = ? AND repository_id = ? AND item_id = ?",
      ).run(now, ownerOpenId, repo.id, input.itemId);
    }
  }
  return true;
}

/**
 * 扫描当前账号已授权工作根并刷新仓库事实与工单关联。
 * - 只读 git，不切分支、不改任何仓库；
 * - 扫描 incomplete/取消/失败时保留旧仓库事实，不把未出现的仓库标成已移除；
 * - 切换工作根时旧扫描结果按序号丢弃，不写到新根状态。
 */
export async function refreshRepositoryMemory(
  ownerOpenId: string,
  options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<WorkRepositoryMemory> {
  ensureTables();
  const root = readWorkIntegrationSettings().workspacePath;
  if (!root) {
    return listRepositoryMemory(ownerOpenId);
  }
  const seq = (scanSeq.get(ownerOpenId) ?? 0) + 1;
  scanSeq.set(ownerOpenId, seq);
  const db = getDb();
  const now = Date.now();
  let realRoot: string;
  try {
    realRoot = await realpath(resolve(root));
    if (!(await stat(realRoot)).isDirectory()) throw new Error("not_directory");
  } catch (error) {
    db.prepare(
      `INSERT INTO wi_repository_scan (owner_open_id, state, scanned_at, note)
       VALUES (?, 'failed', ?, ?)
       ON CONFLICT(owner_open_id) DO UPDATE SET state = 'failed', scanned_at = excluded.scanned_at, note = excluded.note`,
    ).run(ownerOpenId, now, error instanceof Error ? error.message.slice(0, 80) : "invalid_root");
    return listRepositoryMemory(ownerOpenId);
  }

  let reports: Array<{
    path: string;
    relativePath: string;
    name: string;
    branch: string | null;
    head: string | null;
    tag: string | null;
    lastCommitAt: number | null;
  }> = [];
  let state: WorkRepositoryScanState = "complete";
  let note: string | null = null;
  try {
    const found = await discoverGitRepositoriesDetailed(realRoot, options.signal);
    state = found.state;
    const candidates = found.repositories
      .map((repo) => ({ ...repo, real: resolve(repo.path) }))
      .filter((repo) => isWithinRoot(repo.real, realRoot));
    reports = await mapLimited(candidates, 4, async (repo) => {
      let real = repo.real;
      try {
        real = await realpath(repo.path);
      } catch {
        // 用已知路径兜底
      }
      const facts = await gitFacts(real);
      return {
        path: real,
        relativePath: relative(realRoot, real) || ".",
        name: basename(real) || repo.name,
        ...facts,
      };
    });
  } catch (error) {
    if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
      state = "cancelled";
      note = "cancelled";
    } else {
      state = "failed";
      note = error instanceof Error ? error.message.slice(0, 120) : "scan_failed";
    }
  }

  // 扫描期间切换了工作根 / 发起了新扫描：丢弃旧结果
  if (scanSeq.get(ownerOpenId) !== seq) {
    return listRepositoryMemory(ownerOpenId);
  }
  if (readWorkIntegrationSettings().workspacePath !== root) {
    return listRepositoryMemory(ownerOpenId);
  }

  const complete = state === "complete";
  const upsert = db.prepare(
    `INSERT INTO wi_repositories (id, owner_open_id, path, authorized_root, relative_path, name, branch, head, tag,
       last_commit_at, first_scanned_at, last_scanned_at, available, ignored, scan_complete, scan_note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)
     ON CONFLICT(owner_open_id, path) DO UPDATE SET
       authorized_root = excluded.authorized_root,
       relative_path = excluded.relative_path,
       name = excluded.name,
       branch = excluded.branch,
       head = excluded.head,
       tag = excluded.tag,
       last_commit_at = excluded.last_commit_at,
       last_scanned_at = excluded.last_scanned_at,
       available = 1,
       scan_complete = excluded.scan_complete,
       scan_note = excluded.scan_note`,
  );
  const seenPaths = new Set<string>();
  if (complete || state === "limited") {
    for (const repo of reports) {
      seenPaths.add(repo.path);
      const existing = db
        .prepare("SELECT id, first_scanned_at FROM wi_repositories WHERE owner_open_id = ? AND path = ?")
        .get(ownerOpenId, repo.path) as { id: string; first_scanned_at: number } | undefined;
      const id = existing?.id ?? `${ownerOpenId}:${repo.path}`;
      upsert.run(
        id,
        ownerOpenId,
        repo.path,
        realRoot,
        repo.relativePath,
        repo.name,
        repo.branch,
        repo.head,
        repo.tag,
        repo.lastCommitAt,
        existing?.first_scanned_at ?? now,
        now,
        complete ? 1 : 0,
        complete ? null : state === "limited" ? "scan_limit_reached" : note,
      );
    }
  }
  if (complete) {
    // 扫描完整时，本轮未出现的旧仓库标为不可用（保留历史，不硬删）
    const rows = db
      .prepare("SELECT id, path FROM wi_repositories WHERE owner_open_id = ?")
      .all(ownerOpenId) as Array<{ id: string; path: string }>;
    const mark = db.prepare("UPDATE wi_repositories SET available = 0, last_scanned_at = ? WHERE id = ?");
    for (const row of rows) {
      if (!seenPaths.has(row.path)) mark.run(now, row.id);
    }
  }

  // 自动关联：工单明确选择的目录 / 已启用手工项目名或别名唯一命中
  if (state === "complete" || state === "limited") {
    const repos = (db
      .prepare("SELECT * FROM wi_repositories WHERE owner_open_id = ? AND available = 1 AND ignored = 0")
      .all(ownerOpenId) as RepoRow[]);
    if (repos.length) {
      const items = db
        .prepare(
          `SELECT id, workspace_path, project_hint FROM wi_items
           WHERE owner_open_id = ? AND deleted_at IS NULL`,
        )
        .all(ownerOpenId) as Array<{ id: string; workspace_path: string | null; project_hint: string | null }>;
      const memories = listEnabledMemory(ownerOpenId);
      const insertLink = db.prepare(
        `INSERT OR IGNORE INTO wi_repository_items
           (owner_open_id, repository_id, item_id, basis, enabled, linked_at, confirmed_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`,
      );
      for (const item of items) {
        let candidate: string | null = null;
        let basis: "workspace" | "memory" = "workspace";
        if (item.workspace_path) {
          candidate = canonicalPath(item.workspace_path);
        } else {
          const match = matchProjectMemory(memories, item.project_hint);
          if (match.kind === "unique") {
            candidate = canonicalPath(match.entry.workspacePath);
            basis = "memory";
          }
        }
        if (!candidate) continue;
        const repo = findContainingRepo(repos, candidate);
        if (!repo) continue;
        insertLink.run(ownerOpenId, repo.id, item.id, basis, now, now);
      }
    }
  }

  db.prepare(
    `INSERT INTO wi_repository_scan (owner_open_id, state, scanned_at, note)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(owner_open_id) DO UPDATE SET state = excluded.state, scanned_at = excluded.scanned_at, note = excluded.note`,
  ).run(ownerOpenId, state, now, note);

  return listRepositoryMemory(ownerOpenId);
}

/**
 * 只按现有仓库事实刷新工单关联（不重新扫描目录）：收集新增工单或保存手工记忆后调用。
 * INSERT OR IGNORE 保证用户取消/忽略的关联不被重新打开。
 */
export function syncRepositoryLinks(ownerOpenId: string): void {
  ensureTables();
  const db = getDb();
  const repos = db
    .prepare("SELECT * FROM wi_repositories WHERE owner_open_id = ? AND available = 1 AND ignored = 0")
    .all(ownerOpenId) as RepoRow[];
  if (!repos.length) return;
  const now = Date.now();
  const items = db
    .prepare(
      `SELECT id, workspace_path, project_hint FROM wi_items
       WHERE owner_open_id = ? AND deleted_at IS NULL`,
    )
    .all(ownerOpenId) as Array<{ id: string; workspace_path: string | null; project_hint: string | null }>;
  const memories = listEnabledMemory(ownerOpenId);
  const insertLink = db.prepare(
    `INSERT OR IGNORE INTO wi_repository_items
       (owner_open_id, repository_id, item_id, basis, enabled, linked_at, confirmed_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
  );
  for (const item of items) {
    let candidate: string | null = null;
    let basis: "workspace" | "memory" = "workspace";
    if (item.workspace_path) {
      candidate = item.workspace_path;
    } else {
      const match = matchProjectMemory(memories, item.project_hint);
      if (match.kind === "unique") {
        candidate = match.entry.workspacePath;
        basis = "memory";
      }
    }
    if (!candidate) continue;
    const repo = findContainingRepo(repos, canonicalPath(candidate));
    if (!repo) continue;
    insertLink.run(ownerOpenId, repo.id, item.id, basis, now, now);
  }
}

/** 缓存间隔内的自动刷新：同一账号并发调用复用同一个扫描 Promise */
export function maybeRefreshRepositoryMemory(
  ownerOpenId: string,
  maxAgeMs = SCAN_CACHE_MS,
): Promise<WorkRepositoryMemory> | null {
  ensureTables();
  const root = readWorkIntegrationSettings().workspacePath;
  if (!root) return null;
  const scan = getDb()
    .prepare("SELECT scanned_at FROM wi_repository_scan WHERE owner_open_id = ?")
    .get(ownerOpenId) as { scanned_at: number | null } | undefined;
  const existing = inFlight.get(ownerOpenId);
  if (existing) return existing;
  if (scan?.scanned_at && Date.now() - scan.scanned_at < maxAgeMs) {
    return null;
  }
  const task = refreshRepositoryMemory(ownerOpenId).finally(() => {
    if (inFlight.get(ownerOpenId) === task) inFlight.delete(ownerOpenId);
  });
  inFlight.set(ownerOpenId, task);
  return task;
}

/** 供推进提示词使用的当前工单关联仓库摘要（只读） */
export function repositoryContextForItem(ownerOpenId: string, itemId: string): string[] {
  const memory = listRepositoryMemory(ownerOpenId);
  const repoById = new Map(memory.repositories.map((repo) => [repo.id, repo]));
  const lines: string[] = [];
  for (const link of memory.links) {
    if (link.itemId !== itemId || !link.enabled) continue;
    const repo = repoById.get(link.repositoryId);
    if (!repo) continue;
    lines.push(
      `关联仓库=${repo.relativePath}（分支=${repo.branch ?? "未知"}，HEAD=${repo.head ?? "未知"}，精确标签=${repo.tag ?? "无"}）`,
    );
    lines.push(
      `工单计划版本=${link.planVersion ?? "未知"}；工单排期=${formatRange(link.planStartAt, link.planEndAt)}`,
    );
  }
  return [...new Set(lines)].slice(0, 8);
}

function formatRange(start: number | null, end: number | null): string {
  const day = (at: number) => {
    const d = new Date(at);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  if (start != null && end != null) return `${day(start)} ~ ${day(end)}`;
  if (start != null) return day(start);
  if (end != null) return day(end);
  return "未排期";
}

export function resetRepositoryMemoryForTest(): void {
  scanSeq.clear();
  inFlight.clear();
}
