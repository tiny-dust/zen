import { randomUUID } from "node:crypto";

import type {
  WorkCollectRun,
  WorkItem,
  WorkItemSource,
  WorkItemStatus,
  WorkSourceStatus,
} from "@zen/shared";
import { canTransitionWorkItem } from "@zen/shared";

import { getDb } from "../model-db-connection";
import { dedupeKeyOf } from "./extract";
import type { WorkItemDraft } from "./extract";

const RUN_HISTORY_LIMIT = 200;

let ensured = false;

/**
 * 幂等建表：沿用仓库既有做法（scheduler.ts / tasks/store.ts 同为 ensureTable），
 * 不做破坏性迁移。owner_open_id 让换号后旧数据对新身份不可见。
 */
export function ensureWorkIntegrationTables(): void {
  if (ensured) {
    return;
  }
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS wi_runs (
      id TEXT PRIMARY KEY,
      owner_open_id TEXT NOT NULL,
      trigger TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      ok INTEGER NOT NULL DEFAULT 0,
      window_start INTEGER NOT NULL,
      window_end INTEGER NOT NULL,
      chat_count INTEGER NOT NULL DEFAULT 0,
      minutes_count INTEGER NOT NULL DEFAULT 0,
      messages_scanned INTEGER NOT NULL DEFAULT 0,
      items_new INTEGER NOT NULL DEFAULT 0,
      items_merged INTEGER NOT NULL DEFAULT 0,
      items_skipped INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      source_status TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_wi_runs_started ON wi_runs(owner_open_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS wi_items (
      id TEXT PRIMARY KEY,
      owner_open_id TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      title TEXT NOT NULL,
      goal TEXT NOT NULL,
      status TEXT NOT NULL,
      owner_name TEXT,
      due_at INTEGER,
      project_hint TEXT,
      workspace_path TEXT,
      session_id TEXT,
      blocked_reason TEXT,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_wi_items_dedupe ON wi_items(owner_open_id, dedupe_key);
    CREATE INDEX IF NOT EXISTS idx_wi_items_status ON wi_items(owner_open_id, status, due_at);

    CREATE TABLE IF NOT EXISTS wi_sources (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_name TEXT NOT NULL,
      author_name TEXT,
      sent_at INTEGER,
      excerpt TEXT NOT NULL,
      url TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_wi_sources_unique ON wi_sources(item_id, kind, source_id);
  `);
  // 已存在的库补列（CREATE TABLE IF NOT EXISTS 不会给老表加字段）
  const runColumns = db.prepare("PRAGMA table_info(wi_runs)").all() as Array<{ name: string }>;
  if (!runColumns.some((column) => column.name === "source_status")) {
    db.exec("ALTER TABLE wi_runs ADD COLUMN source_status TEXT");
  }
  ensured = true;
}

interface RunRow {
  id: string;
  trigger: string;
  started_at: number;
  finished_at: number | null;
  ok: number;
  window_start: number;
  window_end: number;
  chat_count: number;
  minutes_count: number;
  messages_scanned: number;
  items_new: number;
  items_merged: number;
  items_skipped: number;
  error: string | null;
  source_status: string | null;
}

interface ItemRow {
  id: string;
  title: string;
  goal: string;
  status: string;
  owner_name: string | null;
  due_at: number | null;
  project_hint: string | null;
  workspace_path: string | null;
  session_id: string | null;
  blocked_reason: string | null;
  first_seen_at: number;
  last_seen_at: number;
}

interface SourceRow {
  id: string;
  kind: string;
  source_id: string;
  source_name: string;
  author_name: string | null;
  sent_at: number | null;
  excerpt: string;
  url: string | null;
}

function toRun(row: RunRow): WorkCollectRun {
  return {
    id: row.id,
    trigger: row.trigger === "auto" ? "auto" : "manual",
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    ok: row.ok === 1,
    windowStart: row.window_start,
    windowEnd: row.window_end,
    chatCount: row.chat_count,
    minutesCount: row.minutes_count,
    messagesScanned: row.messages_scanned,
    itemsNew: row.items_new,
    itemsMerged: row.items_merged,
    itemsSkipped: row.items_skipped,
    error: row.error,
    sources: parseSourceStatus(row.source_status),
  };
}

/** 认识的历史状态值；新增来源结局时必须同步这里，否则老记录会被当成脏数据丢掉 */
const SOURCE_STATUSES: ReadonlySet<string> = new Set(["ok", "skipped", "denied", "failed"]);

/** 来源结局列是可选 JSON；损坏或缺失都按空列表处理，不影响读历史 */
function parseSourceStatus(raw: string | null): WorkSourceStatus[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (entry): entry is WorkSourceStatus =>
        !!entry &&
        typeof entry === "object" &&
        typeof (entry as WorkSourceStatus).id === "string" &&
        SOURCE_STATUSES.has((entry as WorkSourceStatus).status) &&
        typeof (entry as WorkSourceStatus).count === "number",
    );
  } catch {
    return [];
  }
}

export function startRun(input: {
  ownerOpenId: string;
  trigger: "auto" | "manual";
  windowStart: number;
  windowEnd: number;
}): string {
  ensureWorkIntegrationTables();
  const id = randomUUID();
  getDb()
    .prepare(
      `INSERT INTO wi_runs (id, owner_open_id, trigger, started_at, window_start, window_end)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, input.ownerOpenId, input.trigger, Date.now(), input.windowStart, input.windowEnd);
  return id;
}

export function finishRun(
  id: string,
  patch: Partial<Omit<WorkCollectRun, "id" | "trigger" | "startedAt">>,
): void {
  ensureWorkIntegrationTables();
  const db = getDb();
  db.prepare(
    `UPDATE wi_runs SET finished_at = ?, ok = ?, chat_count = ?, minutes_count = ?,
       messages_scanned = ?, items_new = ?, items_merged = ?, items_skipped = ?, error = ?,
       source_status = ?
     WHERE id = ?`,
  ).run(
    Date.now(),
    patch.ok ? 1 : 0,
    patch.chatCount ?? 0,
    patch.minutesCount ?? 0,
    patch.messagesScanned ?? 0,
    patch.itemsNew ?? 0,
    patch.itemsMerged ?? 0,
    patch.itemsSkipped ?? 0,
    patch.error ?? null,
    patch.sources?.length ? JSON.stringify(patch.sources) : null,
    id,
  );
  // 只裁本账号的历史：内层子查询也必须限定 owner，否则换号后会用全局最新记录当白名单，
  // 把另一个账号的老记录误删掉
  const owner = db.prepare("SELECT owner_open_id FROM wi_runs WHERE id = ?").get(id) as
    | { owner_open_id: string }
    | undefined;
  if (!owner) {
    return;
  }
  db.prepare(
    `DELETE FROM wi_runs WHERE owner_open_id = ?
       AND id NOT IN (
         SELECT id FROM wi_runs WHERE owner_open_id = ? ORDER BY started_at DESC LIMIT ?
       )`,
  ).run(owner.owner_open_id, owner.owner_open_id, RUN_HISTORY_LIMIT);
}

export function listRuns(ownerOpenId: string, limit = 50): WorkCollectRun[] {
  ensureWorkIntegrationTables();
  const rows = getDb()
    .prepare("SELECT * FROM wi_runs WHERE owner_open_id = ? ORDER BY started_at DESC LIMIT ?")
    .all(ownerOpenId, limit) as RunRow[];
  return rows.map(toRun);
}

export function lastRun(ownerOpenId: string): WorkCollectRun | null {
  return listRuns(ownerOpenId, 1)[0] ?? null;
}

/**
 * 落一条任务项：命中同 owner + 同 dedupe_key 时只合并来源与 last_seen_at，
 * 不新建、不覆盖已有状态（已完成的不会被新消息拉回待推进）。
 */
export function upsertItem(input: {
  ownerOpenId: string;
  draft: WorkItemDraft;
  sources: Array<Omit<WorkItemSource, "id">>;
  selfName: string | null;
  now?: number;
}): { itemId: string; created: boolean } {
  ensureWorkIntegrationTables();
  const db = getDb();
  const now = input.now ?? Date.now();
  const key = dedupeKeyOf(input.draft);
  // 负责人只有在自己名下、或用户明确承诺时才可执行；其余进待确认
  const status: WorkItemStatus = input.draft.ownerSelf ? "todo" : "pending_confirm";

  const existing = db
    .prepare("SELECT id FROM wi_items WHERE owner_open_id = ? AND dedupe_key = ?")
    .get(input.ownerOpenId, key) as { id: string } | undefined;

  const itemId = existing?.id ?? randomUUID();
  if (existing) {
    db.prepare("UPDATE wi_items SET last_seen_at = ?, updated_at = ? WHERE id = ?").run(
      now,
      now,
      itemId,
    );
  } else {
    db.prepare(
      `INSERT INTO wi_items (id, owner_open_id, dedupe_key, title, goal, status, owner_name,
         due_at, project_hint, first_seen_at, last_seen_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      itemId,
      input.ownerOpenId,
      key,
      input.draft.title,
      input.draft.goal,
      status,
      input.draft.ownerName ?? (input.draft.ownerSelf ? input.selfName : null),
      input.draft.dueAt,
      input.draft.projectHint,
      now,
      now,
      now,
      now,
    );
  }

  const insertSource = db.prepare(
    `INSERT OR IGNORE INTO wi_sources (id, item_id, kind, source_id, source_name, author_name,
       sent_at, excerpt, url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const source of input.sources) {
    insertSource.run(
      randomUUID(),
      itemId,
      source.kind,
      source.sourceId,
      source.sourceName,
      source.authorName,
      source.sentAt,
      source.excerpt,
      source.url,
      now,
    );
  }
  return { itemId, created: !existing };
}

function sourcesOf(itemIds: string[]): Map<string, WorkItemSource[]> {
  const map = new Map<string, WorkItemSource[]>();
  if (!itemIds.length) {
    return map;
  }
  const placeholders = itemIds.map(() => "?").join(",");
  const rows = getDb()
    .prepare(`SELECT * FROM wi_sources WHERE item_id IN (${placeholders}) ORDER BY sent_at ASC`)
    .all(...itemIds) as Array<SourceRow & { item_id: string }>;
  for (const row of rows) {
    const list = map.get(row.item_id) ?? [];
    list.push({
      id: row.id,
      kind: row.kind === "minutes" ? "minutes" : "chat",
      sourceId: row.source_id,
      sourceName: row.source_name,
      authorName: row.author_name,
      sentAt: row.sent_at,
      excerpt: row.excerpt,
      url: row.url,
    });
    map.set(row.item_id, list);
  }
  return map;
}

function toItem(row: ItemRow, sources: WorkItemSource[]): WorkItem {
  return {
    id: row.id,
    title: row.title,
    goal: row.goal,
    status: row.status as WorkItemStatus,
    ownerName: row.owner_name,
    dueAt: row.due_at,
    projectHint: row.project_hint,
    workspacePath: row.workspace_path,
    sessionId: row.session_id,
    blockedReason: row.blocked_reason,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    sources,
  };
}

export function listItems(input: {
  ownerOpenId: string;
  from?: number;
  to?: number;
  status?: WorkItemStatus;
  limit?: number;
}): WorkItem[] {
  ensureWorkIntegrationTables();
  const clauses = ["owner_open_id = ?"];
  const params: Array<string | number> = [input.ownerOpenId];
  if (input.status) {
    clauses.push("status = ?");
    params.push(input.status);
  }
  if (input.from !== undefined) {
    // 截止时间优先，无截止时间按首次采集时间归属
    clauses.push("COALESCE(due_at, first_seen_at) >= ?");
    params.push(input.from);
  }
  if (input.to !== undefined) {
    clauses.push("COALESCE(due_at, first_seen_at) <= ?");
    params.push(input.to);
  }
  const rows = getDb()
    .prepare(
      `SELECT * FROM wi_items WHERE ${clauses.join(" AND ")}
       ORDER BY COALESCE(due_at, first_seen_at) DESC LIMIT ?`,
    )
    .all(...params, input.limit ?? 200) as ItemRow[];
  const sources = sourcesOf(rows.map((row) => row.id));
  return rows.map((row) => toItem(row, sources.get(row.id) ?? []));
}

/** 详情按 owner + id 直接查（不再从最近 1000 条里找，老任务也能查到）；他人任务返回 null */
export function getItem(ownerOpenId: string, id: string): WorkItem | null {
  ensureWorkIntegrationTables();
  const row = getDb()
    .prepare("SELECT * FROM wi_items WHERE owner_open_id = ? AND id = ?")
    .get(ownerOpenId, id) as ItemRow | undefined;
  if (!row) {
    return null;
  }
  return toItem(row, sourcesOf([row.id]).get(row.id) ?? []);
}

/** 手机端单页上限：手机上只做浏览，不需要更大的批 */
export const WORK_ITEMS_PAGE_MAX = 50;
const WORK_ITEMS_PAGE_DEFAULT = 20;

/** 键集分页游标：base64url(JSON{t:last_seen_at, i:id})，不可猜也不代表任何权限 */
function encodeCursor(lastSeenAt: number, id: string): string {
  return Buffer.from(JSON.stringify({ t: lastSeenAt, i: id }), "utf8").toString("base64url");
}

function decodeCursor(raw: string): { lastSeenAt: number; id: string } | null {
  if (!raw || raw.length > 512 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const value = parsed as { t?: unknown; i?: unknown };
    if (typeof value.t !== "number" || !Number.isSafeInteger(value.t) || value.t < 0) {
      return null;
    }
    if (typeof value.i !== "string" || !value.i || value.i.length > 128) {
      return null;
    }
    return { lastSeenAt: value.t, id: value.i };
  } catch {
    return null;
  }
}

/**
 * 手机端只读分页：`last_seen_at DESC, id` 键集分页，避免深翻页与偏移漂移。
 * 非法游标返回 ok:false（调用方回可识别错误），不静默从头开始。
 */
export function listItemsPage(
  ownerOpenId: string,
  input: { cursor?: string; limit?: number } = {},
):
  | { ok: true; items: WorkItem[]; nextCursor: string | null }
  | { ok: false; reason: "invalid_cursor" } {
  ensureWorkIntegrationTables();
  const limit = Math.min(
    WORK_ITEMS_PAGE_MAX,
    Math.max(1, Math.trunc(input.limit ?? WORK_ITEMS_PAGE_DEFAULT)),
  );
  const clauses = ["owner_open_id = ?"];
  const params: Array<string | number> = [ownerOpenId];
  if (input.cursor !== undefined) {
    const cursor = decodeCursor(input.cursor);
    if (!cursor) {
      return { ok: false, reason: "invalid_cursor" };
    }
    clauses.push("(last_seen_at < ? OR (last_seen_at = ? AND id > ?))");
    params.push(cursor.lastSeenAt, cursor.lastSeenAt, cursor.id);
  }
  // 多取一条用于判断是否还有下一页，返回时裁掉
  const rows = getDb()
    .prepare(
      `SELECT * FROM wi_items WHERE ${clauses.join(" AND ")}
       ORDER BY last_seen_at DESC, id LIMIT ?`,
    )
    .all(...params, limit + 1) as ItemRow[];
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = rows.length > limit && last ? encodeCursor(last.last_seen_at, last.id) : null;
  const sources = sourcesOf(page.map((row) => row.id));
  return {
    ok: true,
    items: page.map((row) => toItem(row, sources.get(row.id) ?? [])),
    nextCursor,
  };
}

/** 状态迁移走白名单；非法迁移返回 null，调用方负责报原因 */
export function updateItem(
  ownerOpenId: string,
  id: string,
  patch: {
    status?: WorkItemStatus;
    workspacePath?: string | null;
    sessionId?: string | null;
    blockedReason?: string | null;
  },
): WorkItem | null {
  ensureWorkIntegrationTables();
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM wi_items WHERE id = ? AND owner_open_id = ?")
    .get(id, ownerOpenId) as ItemRow | undefined;
  if (!row) {
    return null;
  }
  if (patch.status && !canTransitionWorkItem(row.status as WorkItemStatus, patch.status)) {
    return null;
  }
  const sets: string[] = ["updated_at = ?"];
  const params: Array<string | number | null> = [Date.now()];
  if (patch.status !== undefined) {
    sets.push("status = ?");
    params.push(patch.status);
  }
  if (patch.workspacePath !== undefined) {
    sets.push("workspace_path = ?");
    params.push(patch.workspacePath);
  }
  if (patch.sessionId !== undefined) {
    sets.push("session_id = ?");
    params.push(patch.sessionId);
  }
  if (patch.blockedReason !== undefined) {
    sets.push("blocked_reason = ?");
    params.push(patch.blockedReason);
  }
  params.push(id);
  db.prepare(`UPDATE wi_items SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  return getItem(ownerOpenId, id);
}

export function countItems(ownerOpenId: string, now = Date.now()): {
  today: number;
  week: number;
  pendingConfirm: number;
  todo: number;
} {
  ensureWorkIntegrationTables();
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const startOfWeek = new Date(startOfDay);
  // 周一为一周起点
  const weekday = (startOfWeek.getDay() + 6) % 7;
  startOfWeek.setDate(startOfWeek.getDate() - weekday);
  const base = "owner_open_id = ? AND status != 'done'";
  const count = (extra: string, ...params: number[]) =>
    (
      getDb()
        .prepare(`SELECT COUNT(*) AS n FROM wi_items WHERE ${base} AND ${extra}`)
        .get(ownerOpenId, ...params) as { n: number }
    ).n;
  return {
    today: count("COALESCE(due_at, first_seen_at) >= ?", startOfDay.getTime()),
    week: count("COALESCE(due_at, first_seen_at) >= ?", startOfWeek.getTime()),
    pendingConfirm: (
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM wi_items WHERE owner_open_id = ? AND status = 'pending_confirm'")
        .get(ownerOpenId) as { n: number }
    ).n,
    todo: (
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM wi_items WHERE owner_open_id = ? AND status = 'todo'")
        .get(ownerOpenId) as { n: number }
    ).n,
  };
}

/** 测试用：重置模块级建表缓存 */
export function resetWorkIntegrationTablesForTest(): void {
  ensured = false;
}
