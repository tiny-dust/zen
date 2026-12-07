import { randomUUID } from "node:crypto";

import type {
  WorkCollectRun,
  WorkItem,
  WorkItemConfirmReason,
  WorkItemFilter,
  WorkItemKind,
  WorkItemSource,
  WorkItemStatus,
  WorkItemStatusGroup,
  WorkSourceStatus,
} from "@zen/shared";
import {
  canTransitionWorkItem,
  isWorkItemKind,
  isWorkItemStatusGroup,
  WORK_ITEM_ADVANCING_STATUSES,
} from "@zen/shared";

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
      kind TEXT,
      confirm_reason TEXT,
      deleted_at INTEGER,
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
  const itemColumns = db.prepare("PRAGMA table_info(wi_items)").all() as Array<{ name: string }>;
  const addItemColumn = (name: string, ddl: string): void => {
    if (!itemColumns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE wi_items ADD COLUMN ${name} ${ddl}`);
    }
  };
  // 老数据不按标题猜分类：kind 留空，界面显示「待分类」
  addItemColumn("kind", "TEXT");
  addItemColumn("confirm_reason", "TEXT");
  // 软删除：保留行本身就是去重键墓碑，下次扫描同一条消息不会立刻重建
  addItemColumn("deleted_at", "INTEGER");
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
  kind: string | null;
  confirm_reason: string | null;
  deleted_at: number | null;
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

/**
 * 「全部」的业务优先级（0 最高）：
 * 0 未操作（待确认 / 待分类 kind 为空）→ 1 待推进 todo → 2 推进中（advancing / waiting_user / failed）
 * → 3 已完成。done 一律排最后，即便它没有分类（用户已经操作过）。
 * 必须在 SQL 排序里算，LIMIT 截断前生效；同时作为手机端键集游标的排序键一并下发。
 */
const WORK_ITEM_PRIORITY_SQL = `CASE
    WHEN status = 'done' THEN 3
    WHEN status = 'pending_confirm' OR kind IS NULL THEN 0
    WHEN status = 'todo' THEN 1
    ELSE 2
  END`;
const WORK_ITEM_ORDER_SQL = `priority ASC, last_seen_at DESC, id ASC`;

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
 *
 * 分类与状态：
 * - 负责人不明（ownerSelf=false）或目标不清晰 → pending_confirm，并记录具体原因；
 * - 其余 → todo；日常任务（daily）同样只置 todo，是否推进由 advance.ts 的门禁决定。
 *
 * 已删除项（tombstone）：命中同一条 dedupe_key 时不恢复、不写来源，直接返回
 * skippedDeleted=true。依据是「用户删除是明确意图」，下一次扫描同一条飞书消息
 * 不应该把任务又变回来；要恢复只能由用户手动重新收集/新建。
 */
export function upsertItem(input: {
  ownerOpenId: string;
  draft: WorkItemDraft;
  sources: Array<Omit<WorkItemSource, "id">>;
  selfName: string | null;
  now?: number;
}): { itemId: string; created: boolean; skippedDeleted: boolean } {
  ensureWorkIntegrationTables();
  const db = getDb();
  const now = input.now ?? Date.now();
  const key = dedupeKeyOf(input.draft);
  const ownerSelf = input.draft.ownerSelf === true;
  const intentClear = input.draft.intentClear === true;
  const status: WorkItemStatus = ownerSelf && intentClear ? "todo" : "pending_confirm";
  const confirmReason: WorkItemConfirmReason | null =
    status === "pending_confirm" ? (ownerSelf ? "intent_unclear" : "owner_unknown") : null;

  const existing = db
    .prepare("SELECT id, deleted_at FROM wi_items WHERE owner_open_id = ? AND dedupe_key = ?")
    .get(input.ownerOpenId, key) as { id: string; deleted_at: number | null } | undefined;

  const itemId = existing?.id ?? randomUUID();
  if (existing) {
    if (existing.deleted_at !== null) {
      return { itemId, created: false, skippedDeleted: true };
    }
    db.prepare("UPDATE wi_items SET last_seen_at = ?, updated_at = ? WHERE id = ?").run(
      now,
      now,
      itemId,
    );
  } else {
    db.prepare(
      `INSERT INTO wi_items (id, owner_open_id, dedupe_key, title, goal, status, owner_name,
         due_at, project_hint, kind, confirm_reason, first_seen_at, last_seen_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      itemId,
      input.ownerOpenId,
      key,
      input.draft.title,
      input.draft.goal,
      status,
      input.draft.ownerName ?? (ownerSelf ? input.selfName : null),
      input.draft.dueAt,
      input.draft.projectHint,
      input.draft.kind,
      confirmReason,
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
  return { itemId, created: !existing, skippedDeleted: false };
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
      // minutes / link / project 各自保留语义；其余历史数据一律按对话摘录读
      kind:
        row.kind === "minutes"
          ? "minutes"
          : row.kind === "link"
            ? "link"
            : row.kind === "project"
              ? "project"
              : "chat",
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

/** 已删除项不出现在任何读路径（列表 / 详情 / 手机分页 / 推进） */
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
    kind: row.kind === "code" || row.kind === "daily" ? row.kind : null,
    confirmReason:
      row.confirm_reason === "owner_unknown" ||
      row.confirm_reason === "intent_unclear" ||
      row.confirm_reason === "kind_unclear"
        ? row.confirm_reason
        : null,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    sources,
  };
}

export function listItems(input: { ownerOpenId: string } & WorkItemFilter): WorkItem[] {
  ensureWorkIntegrationTables();
  const clauses = ["owner_open_id = ?", "deleted_at IS NULL"];
  const params: Array<string | number> = [input.ownerOpenId];
  // 状态筛选：接受状态分组（界面 Tab）或具体状态；"all" 不过滤
  if (input.status && input.status !== "all") {
    if (isWorkItemStatusGroup(input.status)) {
      if (input.status === "advancing") {
        clauses.push(
          `status IN (${WORK_ITEM_ADVANCING_STATUSES.map(() => "?").join(",")})`,
        );
        params.push(...WORK_ITEM_ADVANCING_STATUSES);
      } else {
        // pending_confirm / done 与具体状态同名，直接等值匹配
        clauses.push("status = ?");
        params.push(input.status);
      }
    } else {
      clauses.push("status = ?");
      params.push(input.status);
    }
  }
  if (input.kind) {
    if (input.kind === "unclassified") {
      clauses.push("kind IS NULL");
    } else {
      clauses.push("kind = ?");
      params.push(input.kind);
    }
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
  // 业务优先级在 SQL 里排序：先分组（未操作 → 待推进 → 推进中 → 已完成），
  // 同组内按最近一次收集时间倒序；否则 LIMIT 会先被时间挤掉，重要任务漏出列表。
  const rows = getDb()
    .prepare(
      `SELECT * FROM (
         SELECT wi_items.*, ${WORK_ITEM_PRIORITY_SQL} AS priority
         FROM wi_items WHERE ${clauses.join(" AND ")}
       )
       ORDER BY ${WORK_ITEM_ORDER_SQL} LIMIT ?`,
    )
    .all(...params, input.limit ?? 200) as ItemRow[];
  const sources = sourcesOf(rows.map((row) => row.id));
  return rows.map((row) => toItem(row, sources.get(row.id) ?? []));
}

/** 详情按 owner + id 直接查（不再从最近 1000 条里找，老任务也能查到）；他人/已删除任务返回 null */
export function getItem(ownerOpenId: string, id: string): WorkItem | null {
  ensureWorkIntegrationTables();
  const row = getDb()
    .prepare("SELECT * FROM wi_items WHERE owner_open_id = ? AND id = ? AND deleted_at IS NULL")
    .get(ownerOpenId, id) as ItemRow | undefined;
  if (!row) {
    return null;
  }
  return toItem(row, sourcesOf([row.id]).get(row.id) ?? []);
}

/** 手机端单页上限：手机上只做浏览，不需要更大的批 */
export const WORK_ITEMS_PAGE_MAX = 50;
const WORK_ITEMS_PAGE_DEFAULT = 20;

/**
 * 键集分页游标：base64url(JSON{v:2, r:优先级, t:last_seen_at, i:id})，不可猜也不代表任何权限。
 * r 是「全部」排序的第一排序键（分组序号），不带它翻页会跨组错位；
 * 旧版 {t,i} 游标不含 r，解码时按非法游标处理（调用方重拉第一页），不静默错序。
 */
function encodeCursor(priority: number, lastSeenAt: number, id: string): string {
  return Buffer.from(JSON.stringify({ v: 2, r: priority, t: lastSeenAt, i: id }), "utf8").toString(
    "base64url",
  );
}

function decodeCursor(raw: string): { priority: number; lastSeenAt: number; id: string } | null {
  if (!raw || raw.length > 512 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const value = parsed as { v?: unknown; r?: unknown; t?: unknown; i?: unknown };
    if (value.v !== 2) {
      return null;
    }
    if (typeof value.r !== "number" || !Number.isSafeInteger(value.r) || value.r < 0 || value.r > 3) {
      return null;
    }
    if (typeof value.t !== "number" || !Number.isSafeInteger(value.t) || value.t < 0) {
      return null;
    }
    if (typeof value.i !== "string" || !value.i || value.i.length > 128) {
      return null;
    }
    return { priority: value.r, lastSeenAt: value.t, id: value.i };
  } catch {
    return null;
  }
}

/**
 * 手机端只读分页：共用「全部」的业务优先级做键集分页（优先级 → last_seen_at DESC → id），
 * 避免深翻页与偏移漂移；分组筛选在 SQL 里做，翻页条件与排序键保持一致。
 * 非法游标返回 ok:false（调用方回可识别错误），不静默从头开始。
 */
export function listItemsPage(
  ownerOpenId: string,
  input: { cursor?: string; limit?: number; status?: WorkItemStatusGroup } = {},
):
  | { ok: true; items: WorkItem[]; nextCursor: string | null }
  | { ok: false; reason: "invalid_cursor" } {
  ensureWorkIntegrationTables();
  const limit = Math.min(
    WORK_ITEMS_PAGE_MAX,
    Math.max(1, Math.trunc(input.limit ?? WORK_ITEMS_PAGE_DEFAULT)),
  );
  const clauses = ["owner_open_id = ?", "deleted_at IS NULL"];
  const params: Array<string | number> = [ownerOpenId];
  if (input.status && input.status !== "all") {
    if (input.status === "advancing") {
      clauses.push(`status IN (${WORK_ITEM_ADVANCING_STATUSES.map(() => "?").join(",")})`);
      params.push(...WORK_ITEM_ADVANCING_STATUSES);
    } else {
      // todo / pending_confirm / done 与具体状态同名，直接等值匹配
      clauses.push("status = ?");
      params.push(input.status);
    }
  }
  let cursorClause = "1 = 1";
  if (input.cursor !== undefined) {
    const cursor = decodeCursor(input.cursor);
    if (!cursor) {
      return { ok: false, reason: "invalid_cursor" };
    }
    // 排序键是 (priority, last_seen_at DESC, id ASC)，翻页条件必须整组比较
    cursorClause = `(priority > ? OR (priority = ? AND last_seen_at < ?)
       OR (priority = ? AND last_seen_at = ? AND id > ?))`;
    params.push(cursor.priority, cursor.priority, cursor.lastSeenAt, cursor.priority, cursor.lastSeenAt, cursor.id);
  }
  // 多取一条用于判断是否还有下一页，返回时裁掉
  const rows = getDb()
    .prepare(
      `SELECT * FROM (
         SELECT wi_items.*, ${WORK_ITEM_PRIORITY_SQL} AS priority
         FROM wi_items WHERE ${clauses.join(" AND ")}
       ) WHERE ${cursorClause}
       ORDER BY ${WORK_ITEM_ORDER_SQL} LIMIT ?`,
    )
    .all(...params, limit + 1) as Array<ItemRow & { priority: number }>;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    rows.length > limit && last ? encodeCursor(last.priority, last.last_seen_at, last.id) : null;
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
    .prepare("SELECT * FROM wi_items WHERE id = ? AND owner_open_id = ? AND deleted_at IS NULL")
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
    // confirmReason 只在「待确认」期间有效：离开待确认就清掉，
    // 否则推进/完成后的卡片还会显示「负责人不明确」，看起来像状态没生效
    if (patch.status !== "pending_confirm") {
      sets.push("confirm_reason = NULL");
    }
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

/**
 * 人工纠正分类：只改本地收集项的 kind，不动状态、不动飞书数据。
 * 若原来的待确认原因就是「分类不明」，顺手清掉，避免界面继续显示旧原因。
 */
export function setItemKind(ownerOpenId: string, id: string, kind: WorkItemKind): WorkItem | null {
  ensureWorkIntegrationTables();
  // 渲染层传进来的值不信任：id 必须是字符串、kind 必须是枚举
  if (typeof id !== "string" || !id || !isWorkItemKind(kind)) {
    return null;
  }
  if (!getItem(ownerOpenId, id)) {
    return null;
  }
  getDb()
    .prepare(
      `UPDATE wi_items SET kind = ?, updated_at = ?,
         confirm_reason = CASE WHEN confirm_reason = 'kind_unclear' THEN NULL ELSE confirm_reason END
       WHERE id = ? AND owner_open_id = ? AND deleted_at IS NULL`,
    )
    .run(kind, Date.now(), id, ownerOpenId);
  return getItem(ownerOpenId, id);
}

/**
 * 软删除：保留行（及其 dedupe_key）作为墓碑，防止下次扫描同一条消息立刻重建。
 * 幂等：已删除再删仍返回 true；他人任务或不存在的 id 返回 false。
 * 不删除飞书原消息，也不删除来源摘录（只是不再出现在读路径里）。
 */
export function deleteItem(ownerOpenId: string, id: string): boolean {
  ensureWorkIntegrationTables();
  const db = getDb();
  const row = db
    .prepare("SELECT id, deleted_at FROM wi_items WHERE id = ? AND owner_open_id = ?")
    .get(id, ownerOpenId) as { id: string; deleted_at: number | null } | undefined;
  if (!row) {
    return false;
  }
  if (row.deleted_at === null) {
    const now = Date.now();
    db.prepare("UPDATE wi_items SET deleted_at = ?, updated_at = ? WHERE id = ?").run(
      now,
      now,
      id,
    );
  }
  return true;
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
  const base = "owner_open_id = ? AND status != 'done' AND deleted_at IS NULL";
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
        .prepare(
          "SELECT COUNT(*) AS n FROM wi_items WHERE owner_open_id = ? AND status = 'pending_confirm' AND deleted_at IS NULL",
        )
        .get(ownerOpenId) as { n: number }
    ).n,
    todo: (
      getDb()
        .prepare(
          "SELECT COUNT(*) AS n FROM wi_items WHERE owner_open_id = ? AND status = 'todo' AND deleted_at IS NULL",
        )
        .get(ownerOpenId) as { n: number }
    ).n,
  };
}

/** 测试用：重置模块级建表缓存 */
export function resetWorkIntegrationTablesForTest(): void {
  ensured = false;
}
