import { randomUUID } from "node:crypto";

import type {
  ProjectWorkItemKind,
  WorkCollectRun,
  WorkItem,
  WorkItemConfirmReason,
  WorkItemDateRange,
  WorkItemFilter,
  WorkItemKind,
  WorkItemOwner,
  WorkItemPlanDate,
  WorkItemSource,
  WorkItemStatus,
  WorkItemStatusGroup,
  WorkSourceStatus,
} from "@vela/shared";
import {
  canTransitionWorkItem,
  isProjectWorkItemKind,
  isWorkItemDateField,
  isWorkItemKind,
  isWorkItemStatusGroup,
  WORK_ITEM_ADVANCING_STATUSES,
  WORK_ITEM_UNHANDLED_STATUSES,
} from "@vela/shared";

import { getDb } from "../model-db-connection";
import { dedupeKeyOf, isSameTaskTitle } from "./extract";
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
      upstream_status TEXT,
      upstream_version TEXT,
      upstream_active INTEGER,
      project_kind TEXT,
      project_type_name TEXT,
      plan_version TEXT,
      owners TEXT,
      owner_self INTEGER,
      upstream_updated_at INTEGER,
      plan_start_at INTEGER,
      plan_end_at INTEGER,
      plan_dates TEXT,
      date_source TEXT,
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

    -- 停查补收进度：记录「已完整处理到哪个时间」，按飞书账号隔离。
    -- 只在整段收集（读取 + 整理 + 落库）全部成功后推进，失败不推进（见 catchup.ts）。
    CREATE TABLE IF NOT EXISTS wi_scan_progress (
      owner_open_id TEXT PRIMARY KEY,
      covered_until INTEGER NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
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
  // 跨轮「变更」的旧值摘要（标题/目标/截止日），只作可读记录
  addItemColumn("change_note", "TEXT");
  // 上游（飞书项目工单）快照：状态名 + 是否仍在允许状态内。
  // 只用于展示与「停止自动推进」，不代表本地完成（完成仍由用户确认）。
  addItemColumn("upstream_status", "TEXT");
  addItemColumn("upstream_version", "TEXT");
  addItemColumn("upstream_active", "INTEGER");
  // 飞书结构化类型（需求/缺陷/任务）与完整负责人、排期字段；旧数据保持 NULL（不猜分类）
  addItemColumn("project_kind", "TEXT");
  addItemColumn("project_type_name", "TEXT");
  addItemColumn("plan_version", "TEXT");
  addItemColumn("owners", "TEXT");
  addItemColumn("owner_self", "INTEGER");
  addItemColumn("upstream_updated_at", "INTEGER");
  addItemColumn("plan_start_at", "INTEGER");
  addItemColumn("plan_end_at", "INTEGER");
  addItemColumn("plan_dates", "TEXT");
  addItemColumn("date_source", "TEXT");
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
  change_note: string | null;
  upstream_status: string | null;
  upstream_version: string | null;
  upstream_active: number | null;
  project_kind: string | null;
  project_type_name: string | null;
  plan_version: string | null;
  owners: string | null;
  owner_self: number | null;
  upstream_updated_at: number | null;
  plan_start_at: number | null;
  plan_end_at: number | null;
  plan_dates: string | null;
  date_source: string | null;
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

/**
 * 状态分组 → SQL 条件（"all" 不过滤，返回 null）。
 * unhandled（待确认 ∪ 待推进）与 advancing（advancing/waiting_user/failed）是集合；
 * todo / pending_confirm / done 与具体状态同名，等值匹配。
 */
function statusGroupClause(
  group: WorkItemStatusGroup,
): { sql: string; params: WorkItemStatus[] } | null {
  if (group === "all") {
    return null;
  }
  if (group === "unhandled") {
    return {
      sql: `status IN (${WORK_ITEM_UNHANDLED_STATUSES.map(() => "?").join(",")}) AND (confirm_reason IS NULL OR confirm_reason != 'owner_unknown')`,
      params: WORK_ITEM_UNHANDLED_STATUSES,
    };
  }
  if (group === "advancing") {
    return {
      sql: `status IN (${WORK_ITEM_ADVANCING_STATUSES.map(() => "?").join(",")})`,
      params: WORK_ITEM_ADVANCING_STATUSES,
    };
  }
  return { sql: "status = ?", params: [group] };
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

/* ---------------- 停查补收进度（按账号隔离） ----------------
 * covered_until = 「已完整处理到哪个时间」。自动收集的窗口从它开始，
 * 不是固定回看 lookbackMinutes（那样停查期间的信息会被永久跳过）。
 */

/** 读进度；null 表示还没有记录（首次启用，用 lookbackMinutes 初始化） */
export function readScanProgress(ownerOpenId: string): number | null {
  ensureWorkIntegrationTables();
  const row = getDb()
    .prepare("SELECT covered_until FROM wi_scan_progress WHERE owner_open_id = ?")
    .get(ownerOpenId) as { covered_until: number } | undefined;
  return row && Number.isFinite(row.covered_until) ? row.covered_until : null;
}

/**
 * 推进进度：只允许向前（同一 tick 内多段顺序调用，乱序或重放都不会把进度改小）。
 * 调用方必须确认整段收集全部成功——失败推进就等于永久漏掉那段时间。
 */
export function writeScanProgress(ownerOpenId: string, coveredUntil: number): void {
  ensureWorkIntegrationTables();
  if (!Number.isFinite(coveredUntil)) {
    return;
  }
  getDb()
    .prepare(
      `INSERT INTO wi_scan_progress (owner_open_id, covered_until, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(owner_open_id) DO UPDATE SET
         covered_until = MAX(covered_until, excluded.covered_until),
         updated_at = excluded.updated_at`,
    )
    .run(ownerOpenId, Math.round(coveredUntil), Date.now());
}

/** 同源候选：来源里已经出现过同一条消息（kind + sourceId）的任务项，老的排前面 */
function sameSourceCandidates(
  ownerOpenId: string,
  sources: Array<Omit<WorkItemSource, "id">>,
): Array<{ id: string; title: string; deleted_at: number | null }> {
  if (!sources.length) {
    return [];
  }
  const statement = getDb().prepare(
    `SELECT i.id, i.title, i.deleted_at
     FROM wi_sources s JOIN wi_items i ON i.id = s.item_id
     WHERE i.owner_open_id = ? AND s.kind = ? AND s.source_id = ?
     ORDER BY i.first_seen_at ASC, i.id ASC`,
  );
  const found: Array<{ id: string; title: string; deleted_at: number | null }> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const rows = statement.all(ownerOpenId, source.kind, source.sourceId) as Array<{
      id: string;
      title: string;
      deleted_at: number | null;
    }>;
    for (const row of rows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        found.push(row);
      }
    }
  }
  return found;
}

/**
 * 跨轮召回：按「同会话 + 同发送者」找回少量已有任务，作为整理时的只读上下文。
 *
 * - 只召回当前账号、未删除、未完成的任务：已完成/已删除的事再来一次要新建，不能重开旧条；
 * - 同一次最多 8 条，按最近一次收集时间倒序（太旧的先让位）；
 * - 会话名与发送者必须同时对上，避免「同名的人在不同群里」串成一条。
 */
/**
 * 关联目标的校验：只认属于当前账号、未删除、未完成的任务。
 * 模型给的编号已由收集侧映射成真实 id，这里再按 owner 复核一次（不信任上游）；
 * 已完成/已删除返回 null → 走新建，不重开、不复活。
 */
function resolveRelatedItem(ownerOpenId: string, draft: WorkItemDraft): { id: string } | null {
  const ref = typeof draft.relatedItemId === "string" ? draft.relatedItemId.trim() : "";
  if (!ref || (draft.relation ?? "new") === "new") {
    return null;
  }
  const row = getDb()
    .prepare(
      `SELECT id FROM wi_items
       WHERE id = ? AND owner_open_id = ? AND deleted_at IS NULL AND status <> 'done'`,
    )
    .get(ref, ownerOpenId) as { id: string } | undefined;
  return row ?? null;
}

/* ---------------- 上游状态快照（飞书项目工单） ---------------- */

/** 上游离开允许状态时写进 blocked_reason 的可读原因前缀（状态名接在后面） */
const UPSTREAM_INACTIVE_PREFIX = "upstream_inactive";

function upstreamInactiveReasonOf(status: string | null): string {
  return status ? `${UPSTREAM_INACTIVE_PREFIX}:${status}` : UPSTREAM_INACTIVE_PREFIX;
}

/** 本轮读到的工单快照：状态名 + 是否仍在允许状态内 */
export interface UpstreamSnapshot {
  status: string | null;
  active: boolean;
  /** 工单关联版本（计划/实际/影响版本等）；读不到时保持旧值 */
  version?: string | null;
}

/**
 * 「变更」落库：覆盖标题 / 目标 / 截止日（状态、目录、会话一律不动），
 * 旧值摘要写进 changeNote，用户能看出这次改了什么。
 * 项目来源额外刷新上游状态快照（active 且旧原因是我们写的「已停推」时清掉）。
 */
function applyChangeFields(input: {
  itemId: string;
  draft: WorkItemDraft;
  ownerName: string | null;
  now: number;
  upstream?: UpstreamSnapshot;
}): void {
  const db = getDb();
  const row = db
    .prepare("SELECT title, goal, due_at FROM wi_items WHERE id = ?")
    .get(input.itemId) as { title: string; goal: string; due_at: number | null } | undefined;
  if (!row) {
    return;
  }
  const note = [
    `原标题：${row.title}`,
    `原目标：${row.goal}`,
    row.due_at ? `原截止：${new Date(row.due_at).toISOString().slice(0, 10)}` : null,
  ]
    .filter((line): line is string => Boolean(line))
    .join("；")
    .slice(0, 400);
  db.prepare(
    `UPDATE wi_items SET title = ?, goal = ?, due_at = COALESCE(?, due_at),
       owner_name = COALESCE(?, owner_name), change_note = ?, last_seen_at = ?, updated_at = ?,
       upstream_status = COALESCE(?, upstream_status),
       upstream_version = COALESCE(?, upstream_version),
       upstream_active = COALESCE(?, upstream_active),
       blocked_reason = CASE WHEN ? = 1 AND blocked_reason LIKE '${UPSTREAM_INACTIVE_PREFIX}%'
         THEN NULL ELSE blocked_reason
       END
     WHERE id = ?`,
  ).run(
    input.draft.title,
    input.draft.goal,
    input.draft.dueAt,
    input.ownerName,
    note,
    input.now,
    input.now,
    input.upstream ? input.upstream.status : null,
    input.upstream?.version ?? null,
    input.upstream ? (input.upstream.active ? 1 : 0) : null,
    // 只有「上游确实回到允许状态」时才清掉我们写的「已停推」原因
    input.upstream && input.upstream.active ? 1 : 0,
    input.itemId,
  );
}

function insertItemSources(
  itemId: string,
  sources: Array<Omit<WorkItemSource, "id">>,
  now: number,
): void {
  const insertSource = getDb().prepare(
    `INSERT INTO wi_sources (id, item_id, kind, source_id, source_name, author_name,
       sent_at, excerpt, url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(item_id, kind, source_id) DO UPDATE SET
       source_name = excluded.source_name,
       author_name = excluded.author_name,
       sent_at = COALESCE(excluded.sent_at, wi_sources.sent_at),
       excerpt = excluded.excerpt,
       url = COALESCE(excluded.url, wi_sources.url)`,
  );
  for (const source of sources) {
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
}

/**
 * 合并时的字段更新（不新建）：标题取本次识别结果，负责人取更完整的一次，
 * 目标 / 截止日 / 分类只补空；状态、目录、会话、阻塞原因一律不动——
 * 用户已有的推进进度不能因为又扫到同一条消息被重置。
 * 项目来源会顺带刷新上游状态快照；上游回到允许状态时清掉我们写的「已停推」原因。
 */
function updateMergedFields(input: {
  itemId: string;
  draft: WorkItemDraft;
  ownerName: string | null;
  confirmReason: WorkItemConfirmReason | null;
  now: number;
  upstream?: UpstreamSnapshot;
  /** 项目来源：上游标题/目标变化时同步刷新，而不是只补空 */
  refreshFields?: boolean;
}): void {
  getDb()
    .prepare(
      `UPDATE wi_items SET
         title = ?, owner_name = COALESCE(?, owner_name),
         goal = CASE WHEN goal = '' OR ? = 1 THEN ? ELSE goal END,
         due_at = COALESCE(due_at, ?), project_hint = COALESCE(project_hint, ?),
         kind = COALESCE(kind, ?),
         confirm_reason = CASE WHEN status = 'pending_confirm'
           THEN COALESCE(confirm_reason, ?) ELSE confirm_reason END,
         upstream_status = COALESCE(?, upstream_status),
         upstream_version = COALESCE(?, upstream_version),
         upstream_active = COALESCE(?, upstream_active),
         blocked_reason = CASE WHEN ? = 1 AND blocked_reason LIKE '${UPSTREAM_INACTIVE_PREFIX}%'
           THEN NULL ELSE blocked_reason
         END,
         last_seen_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      input.draft.title,
      input.ownerName,
      input.refreshFields ? 1 : 0,
      input.draft.goal,
      input.draft.dueAt,
      input.draft.projectHint,
      input.draft.kind,
      input.confirmReason,
      input.upstream ? input.upstream.status : null,
      input.upstream?.version ?? null,
      input.upstream ? (input.upstream.active ? 1 : 0) : null,
      // 只有「上游确实回到允许状态」时才清掉我们写的「已停推」原因
      input.upstream && input.upstream.active ? 1 : 0,
      input.now,
      input.now,
      input.itemId,
    );
}

/** 项目来源的幂等键前缀：一条工单的身份就是「哪张工单」，与标题无关 */
const PROJECT_DEDUPE_PREFIX = "project:";

/** 草稿里第一条项目来源（同一条工单 = 项目 + 类型 + ID，来自 projectWorkItemKey） */
function firstProjectSourceOf(
  sources: Array<Omit<WorkItemSource, "id">>,
): Omit<WorkItemSource, "id"> | null {
  return sources.find((source) => source.kind === "project") ?? null;
}

/**
 * 项目来源的任务项：身份优先于标题相似度。
 *
 * - 同一 `(kind='project', sourceId)` 永远落到同一条任务上：工单改名、负责人变化、截止日缺失
 *   都只更新原条目，**不新建**；判定不看标题、不依赖模型；
 * - 已删除（墓碑）命中时不复活、不重挂来源：删除是用户的明确意图；
 * - 已完成项不会被改回未完成：这里只刷新标题/目标/上游状态，状态机由用户操作与推进流程驱动；
 * - 新建时幂等键用 `project:<sourceId>`，与「归一化标题|截止日」键空间不冲突。
 */
function upsertProjectSourcedItem(input: {
  ownerOpenId: string;
  draft: WorkItemDraft;
  sources: Array<Omit<WorkItemSource, "id">>;
  source: Omit<WorkItemSource, "id">;
  ownerName: string | null;
  status: WorkItemStatus;
  confirmReason: WorkItemConfirmReason | null;
  upstream: UpstreamSnapshot;
  now: number;
}): { itemId: string; created: boolean; skippedDeleted: boolean; changed: boolean } {
  const db = getDb();
  const findByIdentity = db.prepare(
    `SELECT i.id, i.deleted_at FROM wi_sources s JOIN wi_items i ON i.id = s.item_id
     WHERE i.owner_open_id = ? AND s.kind = 'project' AND s.source_id = ?
     ORDER BY i.first_seen_at ASC, i.id ASC LIMIT 1`,
  );
  const existing = findByIdentity.get(input.ownerOpenId, input.source.sourceId) as
    | { id: string; deleted_at: number | null }
    | undefined;
  const changed = input.draft.relation === "change";

  const applyTo = (itemId: string): void => {
    const fields = {
      itemId,
      draft: input.draft,
      ownerName: input.ownerName,
      now: input.now,
      upstream: input.upstream,
    };
    if (changed) {
      applyChangeFields(fields);
    } else {
      // 同一工单的更新只刷新原任务：项目来源始终刷新标题/目标/上游状态/版本
      updateMergedFields({
        ...fields,
        confirmReason: input.confirmReason,
        refreshFields: true,
      });
    }
    insertItemSources(itemId, input.sources, input.now);
  };

  /** 同一工单命中已有任务时，是否有字段真的发生变化（用于统计 merged/changed） */
  const detectsChange = (itemId: string): boolean => {
    const row = getDb()
      .prepare(
        `SELECT title, goal, upstream_status, upstream_version FROM wi_items WHERE id = ?`,
      )
      .get(itemId) as
      | {
          title: string;
          goal: string;
          upstream_status: string | null;
          upstream_version: string | null;
        }
      | undefined;
    if (!row) {
      return false;
    }
    return (
      row.title !== input.draft.title ||
      row.goal !== input.draft.goal ||
      row.upstream_status !== input.upstream.status ||
      (input.upstream.version ?? null) !== null &&
        row.upstream_version !== input.upstream.version
    );
  };

  if (existing) {
    if (existing.deleted_at !== null) {
      return { itemId: existing.id, created: false, skippedDeleted: true, changed: false };
    }
    const didChange = changed || detectsChange(existing.id);
    applyTo(existing.id);
    return { itemId: existing.id, created: false, skippedDeleted: false, changed: didChange };
  }

  const dedupeKey = `${PROJECT_DEDUPE_PREFIX}${input.source.sourceId}`;
  const byKey = db
    .prepare("SELECT id, deleted_at FROM wi_items WHERE owner_open_id = ? AND dedupe_key = ?")
    .get(input.ownerOpenId, dedupeKey) as { id: string; deleted_at: number | null } | undefined;
  if (byKey) {
    if (byKey.deleted_at !== null) {
      return { itemId: byKey.id, created: false, skippedDeleted: true, changed: false };
    }
    const didChange = changed || detectsChange(byKey.id);
    applyTo(byKey.id);
    return { itemId: byKey.id, created: false, skippedDeleted: false, changed: didChange };
  }

  const itemId = randomUUID();
  db.prepare(
    `INSERT INTO wi_items (id, owner_open_id, dedupe_key, title, goal, status, owner_name,
       due_at, project_hint, kind, confirm_reason, upstream_status, upstream_version,
       upstream_active, first_seen_at, last_seen_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    itemId,
    input.ownerOpenId,
    dedupeKey,
    input.draft.title,
    input.draft.goal,
    input.status,
    input.ownerName,
    input.draft.dueAt,
    input.draft.projectHint,
    input.draft.kind,
    input.confirmReason,
    input.upstream.status,
    input.upstream.version ?? null,
    input.upstream.active ? 1 : 0,
    input.now,
    input.now,
    input.now,
    input.now,
  );
  insertItemSources(itemId, input.sources, input.now);
  return { itemId, created: true, skippedDeleted: false, changed: false };
}

/**
 * 落一条任务项。判定顺序：
 *
 * 0. 项目来源优先：草稿引用了飞书项目工单时，按 `(kind='project', sourceId)` 认身份——
 *    同一工单即使标题改了也只更新原条目，不新建、不复活已完成/已删除的条目。
 * 1. 同源优先于标题：同一 owner 下已有条目引用了相同 (kind, sourceId) 时，先看标题是否
 *    指向同一件事（isSameTaskTitle）。是 → 合并来源与字段，不新建；不是 → 同一条消息里的
 *    另一件事，照常新建。
 * 2. 没有来源（模型没给 sourceIndexes）或同源标题都不同：退回 dedupe_key（归一化标题 + 截止日）。
 *
 * 负责人不参与「是否新建」：两次识别一次是「未知」、一次识别出多人，同一条消息也只应该有一条任务；
 * 负责人只在合并时更新字段。
 *
 * 分类与状态（仅新建时决定）：
 * - 负责人不明（ownerSelf=false）或目标不清晰 → pending_confirm，并记录具体原因；
 * - 其余 → todo；日常任务（daily）同样只置 todo，是否推进由 advance.ts 的门禁决定。
 *
 * 已删除项（tombstone）：命中的是用户删过的条目时不恢复、不写来源，直接返回
 * skippedDeleted=true。依据是「用户删除是明确意图」，下一次扫描同一条飞书消息
 * 不应该把任务又变回来；要恢复只能由用户手动重新收集/新建。
 */
export function upsertItem(input: {
  ownerOpenId: string;
  draft: WorkItemDraft;
  sources: Array<Omit<WorkItemSource, "id">>;
  selfName: string | null;
  /** 草稿引用的项目工单当前状态（只有项目来源才有） */
  upstream?: UpstreamSnapshot;
  now?: number;
}): { itemId: string; created: boolean; skippedDeleted: boolean; changed: boolean } {
  ensureWorkIntegrationTables();
  const db = getDb();
  const now = input.now ?? Date.now();
  const ownerSelf = input.draft.ownerSelf === true;
  const intentClear = input.draft.intentClear === true;
  const status: WorkItemStatus = ownerSelf && intentClear ? "todo" : "pending_confirm";
  const confirmReason: WorkItemConfirmReason | null =
    status === "pending_confirm" ? (ownerSelf ? "intent_unclear" : "owner_unknown") : null;
  const ownerName = input.draft.ownerName ?? (ownerSelf ? input.selfName : null);

  // ⓪ 项目工单身份：同一条工单只更新原条目（标题/截止/上游状态），不新建、不看标题相似度。
  const projectSource = firstProjectSourceOf(input.sources);
  if (projectSource && input.upstream) {
    return upsertProjectSourcedItem({
      ownerOpenId: input.ownerOpenId,
      draft: input.draft,
      sources: input.sources,
      source: projectSource,
      ownerName,
      status,
      confirmReason,
      upstream: input.upstream,
      now,
    });
  }

  // ① 跨轮关联：模型指认了本轮召回过的已有任务时，按关系落到原任务上——
  //    supplement 合并来源并补空字段，change 覆盖标题/目标/截止日并留旧值摘要。
  //    仅同一个人不算理由：没有 relatedItemId 就继续走下面的标题判定。
  const related = resolveRelatedItem(input.ownerOpenId, input.draft);
  if (related) {
    const relation = input.draft.relation === "change" ? "change" : "supplement";
    if (relation === "change") {
      applyChangeFields({ itemId: related.id, draft: input.draft, ownerName, now });
    } else {
      updateMergedFields({ itemId: related.id, draft: input.draft, ownerName, confirmReason, now });
    }
    insertItemSources(related.id, input.sources, now);
    return {
      itemId: related.id,
      created: false,
      skippedDeleted: false,
      changed: relation === "change",
    };
  }

  // ② 同源：同一条消息已经落过任务，标题指向同一件事就合并（措辞、负责人变化都不算新任务）
  const candidates = sameSourceCandidates(input.ownerOpenId, input.sources);
  const sameTask = candidates.find((candidate) =>
    isSameTaskTitle(candidate.title, input.draft.title),
  );
  if (sameTask) {
    if (sameTask.deleted_at !== null) {
      return { itemId: sameTask.id, created: false, skippedDeleted: true, changed: false };
    }
    updateMergedFields({ itemId: sameTask.id, draft: input.draft, ownerName, confirmReason, now });
    insertItemSources(sameTask.id, input.sources, now);
    return { itemId: sameTask.id, created: false, skippedDeleted: false, changed: false };
  }

  // ③ 没有来源或同源标题都不同：按幂等键去重（无来源的草稿走这里，行为与修复前一致）
  const key = dedupeKeyOf(input.draft);
  const existing = db
    .prepare("SELECT id, deleted_at FROM wi_items WHERE owner_open_id = ? AND dedupe_key = ?")
    .get(input.ownerOpenId, key) as { id: string; deleted_at: number | null } | undefined;

  const itemId = existing?.id ?? randomUUID();
  if (existing) {
    if (existing.deleted_at !== null) {
      return { itemId, created: false, skippedDeleted: true, changed: false };
    }
    updateMergedFields({ itemId, draft: input.draft, ownerName, confirmReason, now });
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
      ownerName,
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

  insertItemSources(itemId, input.sources, now);
  return { itemId, created: !existing, skippedDeleted: false, changed: false };
}

/** 确定性入库：一张飞书工单 → 一条本地任务（不依赖模型；模型只做后续补充整理） */
export interface ProjectIngestInput {
  ownerOpenId: string;
  /** 项目工单来源键：projectKey|typeKey|id */
  key: string;
  title: string;
  projectKind: ProjectWorkItemKind;
  projectTypeName: string | null;
  owners: WorkItemOwner[];
  ownerSelf: boolean;
  status: string | null;
  active: boolean;
  version: string | null;
  planVersion: string | null;
  planDates: WorkItemPlanDate[];
  planStartAt: number | null;
  planEndAt: number | null;
  dueAt: number | null;
  dateSource: "schedule" | "due" | null;
  updatedAt: number | null;
  projectName: string | null;
  url: string;
  sourceName: string;
  excerpt: string;
  now: number;
}

export function ingestProjectWorkItem(input: ProjectIngestInput): {
  itemId: string;
  created: boolean;
  skippedDeleted: boolean;
  changed: boolean;
} {
  ensureWorkIntegrationTables();
  const db = getDb();
  const findByIdentity = db.prepare(
    `SELECT i.id, i.deleted_at FROM wi_sources s JOIN wi_items i ON i.id = s.item_id
     WHERE i.owner_open_id = ? AND s.kind = 'project' AND s.source_id = ?
     ORDER BY i.first_seen_at ASC, i.id ASC LIMIT 1`,
  );
  const bySource = findByIdentity.get(input.ownerOpenId, input.key) as
    | { id: string; deleted_at: number | null }
    | undefined;
  const dedupeKey = `${PROJECT_DEDUPE_PREFIX}${input.key}`;
  const byKey = db
    .prepare("SELECT id, deleted_at FROM wi_items WHERE owner_open_id = ? AND dedupe_key = ?")
    .get(input.ownerOpenId, dedupeKey) as { id: string; deleted_at: number | null } | undefined;
  const existing = bySource ?? byKey;
  const ownersJson = JSON.stringify(input.owners);
  const datesJson = JSON.stringify(input.planDates);
  const ownerName = input.owners.length
    ? input.owners.map((entry) => entry.name).join("、")
    : null;
  const goal = buildDeterministicGoal(input);
  const source: Omit<WorkItemSource, "id"> = {
    kind: "project",
    sourceId: input.key,
    sourceName: input.sourceName,
    authorName: ownerName,
    sentAt: input.updatedAt,
    excerpt: input.excerpt,
    url: input.url,
  };
  const inactiveReason = input.status
    ? `${UPSTREAM_INACTIVE_PREFIX}:${input.status}`
    : UPSTREAM_INACTIVE_PREFIX;

  if (existing) {
    if (existing.deleted_at !== null) {
      return { itemId: existing.id, created: false, skippedDeleted: true, changed: false };
    }
    const row = db
      .prepare(
        `SELECT title, goal, upstream_status, upstream_version, upstream_active,
                project_kind, project_type_name, plan_version, owners, owner_self,
                plan_start_at, plan_end_at, plan_dates, date_source, due_at, upstream_updated_at
         FROM wi_items WHERE id = ?`,
      )
      .get(existing.id) as
      | {
          title: string;
          goal: string;
          upstream_status: string | null;
          upstream_version: string | null;
          upstream_active: number | null;
          project_kind: string | null;
          project_type_name: string | null;
          plan_version: string | null;
          owners: string | null;
          owner_self: number | null;
          plan_start_at: number | null;
          plan_end_at: number | null;
          plan_dates: string | null;
          date_source: string | null;
          due_at: number | null;
          upstream_updated_at: number | null;
        }
      | undefined;
    if (!row) {
      return { itemId: existing.id, created: false, skippedDeleted: true, changed: false };
    }
    // blocked_reason 里我们写的「上游已停推」按新 active 状态维护；其它原因码不动
    const blockedRow = db
      .prepare("SELECT blocked_reason FROM wi_items WHERE id = ?")
      .get(existing.id) as { blocked_reason: string | null } | undefined;
    const blockedReason = input.active
      ? blockedRow?.blocked_reason?.startsWith(UPSTREAM_INACTIVE_PREFIX)
        ? null
        : (blockedRow?.blocked_reason ?? null)
      : (blockedRow?.blocked_reason ?? inactiveReason);
    db.prepare(
      `UPDATE wi_items SET
         title = ?, goal = CASE WHEN goal = '' THEN ? ELSE goal END,
         owner_name = COALESCE(?, owner_name),
         due_at = ?, project_hint = COALESCE(?, project_hint),
         upstream_status = ?, upstream_version = ?, upstream_active = ?,
         project_kind = ?, project_type_name = ?, plan_version = ?,
         owners = ?, owner_self = ?,
         upstream_updated_at = COALESCE(?, upstream_updated_at),
         plan_start_at = ?, plan_end_at = ?, plan_dates = ?, date_source = ?,
         blocked_reason = ?, last_seen_at = ?, updated_at = ?
       WHERE id = ? AND owner_open_id = ? AND deleted_at IS NULL`,
    ).run(
      input.title,
      goal,
      ownerName,
      input.dueAt,
      input.projectName,
      input.status,
      input.version,
      input.active ? 1 : 0,
      input.projectKind,
      input.projectTypeName,
      input.planVersion,
      ownersJson,
      input.ownerSelf ? 1 : 0,
      input.updatedAt,
      input.planStartAt,
      input.planEndAt,
      datesJson,
      input.dateSource,
      blockedReason,
      input.now,
      input.now,
      existing.id,
      input.ownerOpenId,
    );
    insertItemSources(existing.id, [source], input.now);
    const changed =
      row.title !== input.title ||
      row.upstream_status !== input.status ||
      row.upstream_version !== input.version ||
      row.project_kind !== input.projectKind ||
      row.project_type_name !== input.projectTypeName ||
      row.plan_version !== input.planVersion ||
      row.owners !== ownersJson ||
      row.plan_start_at !== input.planStartAt ||
      row.plan_end_at !== input.planEndAt ||
      row.plan_dates !== datesJson ||
      row.due_at !== input.dueAt ||
      (input.updatedAt !== null && row.upstream_updated_at !== input.updatedAt) ||
      row.owner_self !== (input.ownerSelf ? 1 : 0);
    return { itemId: existing.id, created: false, skippedDeleted: false, changed };
  }

  const itemId = randomUUID();
  db.prepare(
    `INSERT INTO wi_items (id, owner_open_id, dedupe_key, title, goal, status, owner_name,
       due_at, project_hint, kind, confirm_reason, upstream_status, upstream_version,
       upstream_active, project_kind, project_type_name, plan_version, owners, owner_self,
       upstream_updated_at, plan_start_at, plan_end_at, plan_dates, date_source,
       blocked_reason, first_seen_at, last_seen_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending_confirm', ?, ?, ?, NULL, 'intent_unclear', ?, ?, ?,
       ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    itemId,
    input.ownerOpenId,
    dedupeKey,
    input.title,
    goal,
    ownerName,
    input.dueAt,
    input.projectName,
    input.status,
    input.version,
    input.active ? 1 : 0,
    input.projectKind,
    input.projectTypeName,
    input.planVersion,
    ownersJson,
    input.ownerSelf ? 1 : 0,
    input.updatedAt,
    input.planStartAt,
    input.planEndAt,
    datesJson,
    input.dateSource,
    input.active ? null : inactiveReason,
    input.now,
    input.now,
    input.now,
    input.now,
  );
  insertItemSources(itemId, [source], input.now);
  return { itemId, created: true, skippedDeleted: false, changed: false };
}

/** 不用模型也能读的目标描述：只拼结构化事实，不凭空推断意图 */
function buildDeterministicGoal(input: ProjectIngestInput): string {
  const kindLabel =
    input.projectKind === "defect" ? "缺陷" : input.projectKind === "task" ? "任务" : "需求";
  const lines = [
    `处理飞书${kindLabel}：${input.title}`,
    input.status ? `当前状态：${input.status}` : null,
    input.version ? `关联版本：${input.version}` : null,
    input.planDates.length
      ? `排期：${input.planDates
          .map((entry) => {
            const d = new Date(entry.at);
            return `${entry.label}=${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
          })
          .join("、")}`
      : null,
    `工单链接：${input.url}`,
  ];
  return lines.filter((line): line is string => Boolean(line)).join("\n").slice(0, 600);
}

/**
 * 模型补充整理：只写非权威字段（goal / kind），并按可靠度把「等待整理」推进到 todo。
 * 标题、类型、负责人、状态、版本、日期仍以飞书为准；已有人工状态（done/advancing 等）不动。
 */
export function applyProjectEnrichment(input: {
  ownerOpenId: string;
  itemId: string;
  goal: string;
  kind: WorkItemKind | null;
  intentClear: boolean;
  now?: number;
}): boolean {
  ensureWorkIntegrationTables();
  const now = input.now ?? Date.now();
  const goal = input.goal.trim().slice(0, 600);
  const promote = input.intentClear && input.kind !== null;
  const result = getDb()
    .prepare(
      `UPDATE wi_items SET
         goal = CASE WHEN ? != '' THEN ? ELSE goal END,
         kind = COALESCE(?, kind),
         status = CASE WHEN status = 'pending_confirm' AND confirm_reason = 'intent_unclear' AND ? = 1
           THEN 'todo' ELSE status END,
         confirm_reason = CASE WHEN status = 'pending_confirm' AND confirm_reason = 'intent_unclear' AND ? = 1
           THEN NULL ELSE confirm_reason END,
         updated_at = ?
       WHERE id = ? AND owner_open_id = ? AND deleted_at IS NULL`,
    )
    .run(goal, goal, input.kind, promote ? 1 : 0, promote ? 1 : 0, now, input.itemId, input.ownerOpenId);
  return result.changes > 0;
}

/** 历史合并要读的列（比读路径多 dedupe_key / owner_open_id） */
interface MergeRow {
  id: string;
  owner_open_id: string;
  dedupe_key: string;
  title: string;
  goal: string;
  status: string;
  owner_name: string | null;
  due_at: number | null;
  project_hint: string | null;
  workspace_path: string | null;
  session_id: string | null;
  kind: string | null;
  confirm_reason: string | null;
  upstream_status: string | null;
  upstream_version: string | null;
  upstream_active: number | null;
  first_seen_at: number;
  last_seen_at: number;
}

/** 合并后的状态取更靠后的一步：用户已经点过完成/推进的那条不能被待确认盖回去 */
const MERGE_STATUS_RANK: Record<string, number> = {
  pending_confirm: 0,
  todo: 1,
  advancing: 2,
  waiting_user: 2,
  failed: 2,
  done: 3,
};

/** 负责人取更完整的一次：非空优先，都非空取更长的名单 */
function moreCompleteOwner(left: string | null, right: string | null): string | null {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  return right.length > left.length ? right : left;
}

/**
 * 把一条历史重复项并进保留项：来源整体搬过去，字段按「不丢用户操作」合并，然后删掉重复行。
 * 不删飞书消息，也不改保留项的 id（界面里已有的选择、目录、会话都还挂在它身上）。
 */
function mergeItemRowInto(survivorId: string, duplicateId: string): boolean {
  const db = getDb();
  const read = db.prepare("SELECT * FROM wi_items WHERE id = ?");
  const survivor = read.get(survivorId) as MergeRow | undefined;
  const duplicate = read.get(duplicateId) as MergeRow | undefined;
  if (!survivor || !duplicate) {
    return false;
  }
  const status =
    (MERGE_STATUS_RANK[duplicate.status] ?? 0) > (MERGE_STATUS_RANK[survivor.status] ?? 0)
      ? duplicate.status
      : survivor.status;
  // 标题取更长的那条：模型两次措辞里，长的通常保留了更多细节
  const title = duplicate.title.length > survivor.title.length ? duplicate.title : survivor.title;
  const dueAt = survivor.due_at ?? duplicate.due_at;
  // 目录与会话优先保留已有设置；只有保留项没有时才接重复项的，且会话必须与目录同源
  const workspacePath = survivor.workspace_path ?? duplicate.workspace_path;
  const sessionId =
    survivor.session_id ??
    (duplicate.workspace_path === workspacePath ? duplicate.session_id : null);
  // 上游快照优先保留已有值，缺失时用重复项的补上
  const upstreamStatus = survivor.upstream_status ?? duplicate.upstream_status;
  const upstreamVersion = survivor.upstream_version ?? duplicate.upstream_version;
  const upstreamActive = survivor.upstream_active ?? duplicate.upstream_active;
  // 幂等键换成新格式；被别人占用时保留原键，避免唯一索引冲突
  const nextKey = dedupeKeyOf({ title, dueAt });
  const keyTaken = db
    .prepare("SELECT 1 FROM wi_items WHERE owner_open_id = ? AND dedupe_key = ? AND id <> ?")
    .get(survivor.owner_open_id, nextKey, survivorId);
  db.prepare(
    `UPDATE wi_items SET title = ?, goal = ?, owner_name = ?, due_at = ?, project_hint = ?,
       status = ?, kind = ?, confirm_reason = ?, workspace_path = ?, session_id = ?,
       upstream_status = ?, upstream_version = ?, upstream_active = ?,
       dedupe_key = ?, first_seen_at = ?, last_seen_at = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    title,
    survivor.goal || duplicate.goal,
    moreCompleteOwner(survivor.owner_name, duplicate.owner_name),
    dueAt,
    survivor.project_hint ?? duplicate.project_hint,
    status,
    survivor.kind ?? duplicate.kind,
    status === "pending_confirm" ? (survivor.confirm_reason ?? duplicate.confirm_reason) : null,
    workspacePath,
    sessionId,
    upstreamStatus,
    upstreamVersion,
    upstreamActive,
    keyTaken ? survivor.dedupe_key : nextKey,
    Math.min(survivor.first_seen_at, duplicate.first_seen_at),
    Math.max(survivor.last_seen_at, duplicate.last_seen_at),
    Date.now(),
    survivorId,
  );
  // 来源搬过去：两边都有同一条来源时 UPDATE OR IGNORE 跳过，残留行随后删掉
  db.prepare("UPDATE OR IGNORE wi_sources SET item_id = ? WHERE item_id = ?").run(
    survivorId,
    duplicateId,
  );
  db.prepare("DELETE FROM wi_sources WHERE item_id = ?").run(duplicateId);
  db.prepare("DELETE FROM wi_items WHERE id = ?").run(duplicateId);
  return true;
}

/**
 * 历史重复清理：把同一 owner 下「来源相同 + 标题指向同一件事」但 dedupe_key 不同的任务合并。
 *
 * 只合并共享同一条 (kind, sourceId) 的条目——没有来源的条目不会被猜着合，
 * 同一条消息里的两件事也因标题差异大而保持分开。保留较老的一条（id 不变），
 * 来源并过去，用户改过的分类/状态与已有的目录、会话都留着。
 *
 * 幂等：已经合并过的不会再产生变化；由收集流程在结束时调用一次。
 */
export function mergeDuplicateItems(ownerOpenId: string): { merged: number } {
  ensureWorkIntegrationTables();
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT * FROM wi_items WHERE owner_open_id = ? AND deleted_at IS NULL
       ORDER BY first_seen_at ASC, id ASC`,
    )
    .all(ownerOpenId) as MergeRow[];
  if (rows.length < 2) {
    return { merged: 0 };
  }

  // 并查集：共享来源且标题指向同一件事的条目归为一组（允许通过多条来源串联）
  const parent = rows.map((_, index) => index);
  const find = (start: number): number => {
    let root = start;
    while (parent[root] !== root) {
      root = parent[root]!;
    }
    let cursor = start;
    while (parent[cursor] !== root) {
      const next = parent[cursor]!;
      parent[cursor] = root;
      cursor = next;
    }
    return root;
  };
  const union = (left: number, right: number): void => {
    const rootLeft = find(left);
    const rootRight = find(right);
    if (rootLeft !== rootRight) {
      parent[rootRight] = rootLeft;
    }
  };

  const sources = sourcesOf(rows.map((row) => row.id));
  const bySource = new Map<string, number[]>();
  rows.forEach((row, index) => {
    for (const source of sources.get(row.id) ?? []) {
      const sourceKey = `${source.kind}\u0000${source.sourceId}`;
      const group = bySource.get(sourceKey) ?? [];
      group.push(index);
      bySource.set(sourceKey, group);
    }
  });
  for (const group of bySource.values()) {
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        const left = rows[group[i]!]!;
        const right = rows[group[j]!]!;
        if (isSameTaskTitle(left.title, right.title)) {
          union(group[i]!, group[j]!);
        }
      }
    }
  }

  const clusters = new Map<number, number[]>();
  rows.forEach((_, index) => {
    const root = find(index);
    const members = clusters.get(root) ?? [];
    members.push(index);
    clusters.set(root, members);
  });

  let merged = 0;
  for (const members of clusters.values()) {
    if (members.length < 2) {
      continue;
    }
    // rows 已按 first_seen_at 升序：第一条就是较老、要保留的那条
    const survivorId = rows[members[0]!]!.id;
    for (const index of members.slice(1)) {
      if (mergeItemRowInto(survivorId, rows[index]!.id)) {
        merged += 1;
      }
    }
  }
  if (merged > 0) {
    // 只记条数，不记标题/正文，避免日志里出现用户内容
    console.info(`[work-integration] 合并同源重复任务 ${merged} 条`);
  }
  return { merged };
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
      // minutes / link / project 各自保留语义；其余历史数据按旧来源类别读取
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

function parseOwners(raw: string | null): WorkItemOwner[] | null {
  if (!raw) return null;
  try {
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return null;
    const out: WorkItemOwner[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as { key?: unknown; name?: unknown };
      const name = typeof rec.name === "string" ? rec.name.trim() : "";
      if (!name) continue;
      out.push({ key: typeof rec.key === "string" && rec.key ? rec.key : null, name });
    }
    return out;
  } catch {
    return null;
  }
}

function parsePlanDates(raw: string | null): WorkItemPlanDate[] | null {
  if (!raw) return null;
  try {
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return null;
    return list
      .filter((entry): entry is WorkItemPlanDate => {
        const rec = entry as { label?: unknown; at?: unknown } | null;
        return Boolean(rec) && typeof rec?.label === "string" && typeof rec?.at === "number" && Number.isFinite(rec.at);
      })
      .map((entry) => ({ ...entry }));
  } catch {
    return null;
  }
}

/** 筛选条件构建：列表与分页共用，避免两处各定义一套时间/分类口径 */
function buildItemWhere(input: { ownerOpenId: string } & Omit<WorkItemFilter, "limit">): {
  clauses: string[];
  params: Array<string | number>;
} {
  const clauses = ["owner_open_id = ?", "deleted_at IS NULL"];
  const params: Array<string | number> = [input.ownerOpenId];
  if (input.status) {
    if (isWorkItemStatusGroup(input.status)) {
      const group = statusGroupClause(input.status);
      if (group) {
        clauses.push(group.sql);
        params.push(...group.params);
      }
    } else {
      clauses.push("status = ?");
      params.push(input.status);
    }
  }
  if (input.excludeOwnerUnknown) {
    clauses.push("(confirm_reason IS NULL OR confirm_reason != 'owner_unknown')");
  }
  if (input.kind) {
    if (input.kind === "unclassified") {
      clauses.push("kind IS NULL");
    } else {
      clauses.push("kind = ?");
      params.push(input.kind);
    }
  }
  if (input.projectKind) {
    if (input.projectKind === "unclassified") {
      clauses.push("project_kind IS NULL");
    } else {
      clauses.push("project_kind = ?");
      params.push(input.projectKind);
    }
  }
  if (input.from !== undefined) {
    clauses.push("COALESCE(due_at, first_seen_at) >= ?");
    params.push(input.from);
  }
  if (input.to !== undefined) {
    clauses.push("COALESCE(due_at, first_seen_at) <= ?");
    params.push(input.to);
  }
  const range: WorkItemDateRange | undefined = input.dateRange;
  if (range && isWorkItemDateField(range.field)) {
    const field = range.field;
    const validRange =
      (range.from === undefined || Number.isFinite(range.from)) &&
      (range.toExclusive === undefined || Number.isFinite(range.toExclusive));
    if (validRange) {
      if (field === "schedule") {
        const startExpr = "COALESCE(plan_start_at, due_at)";
        const endExpr = "COALESCE(plan_end_at, plan_start_at, due_at)";
        clauses.push(`${startExpr} IS NOT NULL AND ${endExpr} IS NOT NULL`);
        if (range.from !== undefined) {
          clauses.push(`${endExpr} >= ?`);
          params.push(range.from);
        }
        if (range.toExclusive !== undefined) {
          clauses.push(`${startExpr} < ?`);
          params.push(range.toExclusive);
        }
      } else if (field === "upstreamUpdated") {
        clauses.push("upstream_updated_at IS NOT NULL");
        if (range.from !== undefined) {
          clauses.push("upstream_updated_at >= ?");
          params.push(range.from);
        }
        if (range.toExclusive !== undefined) {
          clauses.push("upstream_updated_at < ?");
          params.push(range.toExclusive);
        }
      } else {
        if (range.from !== undefined) {
          clauses.push("first_seen_at >= ?");
          params.push(range.from);
        }
        if (range.toExclusive !== undefined) {
          clauses.push("first_seen_at < ?");
          params.push(range.toExclusive);
        }
      }
    }
  }
  return { clauses, params };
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
    changeNote: row.change_note ?? null,
    // 上游快照：null 表示还没核对过（非项目来源或首次同步前），不代表已完成
    upstreamStatus: row.upstream_status,
    upstreamVersion: row.upstream_version ?? null,
    upstreamActive: row.upstream_active === null ? null : row.upstream_active === 1,
    projectKind: isProjectWorkItemKind(row.project_kind) ? row.project_kind : null,
    projectTypeName: row.project_type_name ?? null,
    planVersion: row.plan_version ?? null,
    owners: parseOwners(row.owners),
    ownerSelf: row.owner_self === null ? null : row.owner_self === 1,
    upstreamUpdatedAt: row.upstream_updated_at ?? null,
    planStartAt: row.plan_start_at ?? null,
    planEndAt: row.plan_end_at ?? null,
    planDates: parsePlanDates(row.plan_dates),
    dateSource: row.date_source === "schedule" || row.date_source === "due" ? row.date_source : null,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    sources,
  };
}

export function listItems(input: { ownerOpenId: string } & WorkItemFilter): WorkItem[] {
  ensureWorkIntegrationTables();
  const { clauses, params } = buildItemWhere(input);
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
  input: {
    cursor?: string;
    limit?: number;
    status?: WorkItemStatusGroup;
    projectKind?: WorkItemFilter["projectKind"];
    dateRange?: WorkItemDateRange;
  } = {},
):
  | { ok: true; items: WorkItem[]; nextCursor: string | null }
  | { ok: false; reason: "invalid_cursor" } {
  ensureWorkIntegrationTables();
  const limit = Math.min(
    WORK_ITEMS_PAGE_MAX,
    Math.max(1, Math.trunc(input.limit ?? WORK_ITEMS_PAGE_DEFAULT)),
  );
  // 分组 / 类型 / 时间口径与 listItems 共用同一套条件，在排序分页前生效
  const { clauses, params } = buildItemWhere({
    ownerOpenId,
    ...(input.status ? { status: input.status } : {}),
    ...(input.projectKind ? { projectKind: input.projectKind } : {}),
    ...(input.dateRange ? { dateRange: input.dateRange } : {}),
  });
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

/* ---------------- 已跟踪工单的上游同步 ---------------- */

/** 已跟踪的项目工单：身份来自来源键（projectKey|typeKey|workItemId） */
export interface TrackedProjectItem {
  itemId: string;
  status: WorkItemStatus;
  projectKey: string;
  typeKey: string;
  workItemId: string;
  upstreamStatus: string | null;
  upstreamActive: boolean | null;
}

/**
 * 列出需要核对上游状态的已跟踪工单：未删除、未完成（已完成是用户结论，不再复查），
 * 有界（默认 50 条）、最近更新的优先。来源键解析不出来的行直接跳过（不猜）。
 */
export function listTrackedProjectItems(ownerOpenId: string, limit = 50): TrackedProjectItem[] {
  ensureWorkIntegrationTables();
  const bounded = Math.min(200, Math.max(1, Math.trunc(limit)));
  const rows = getDb()
    .prepare(
      `SELECT i.id AS item_id, i.status AS item_status, i.upstream_status, i.upstream_active,
         s.source_id
       FROM wi_items i JOIN wi_sources s ON s.item_id = i.id AND s.kind = 'project'
       WHERE i.owner_open_id = ? AND i.deleted_at IS NULL AND i.status <> 'done'
       ORDER BY i.updated_at DESC, i.id ASC LIMIT ?`,
    )
    .all(ownerOpenId, bounded) as Array<{
    item_id: string;
    item_status: string;
    upstream_status: string | null;
    upstream_active: number | null;
    source_id: string;
  }>;
  const seen = new Set<string>();
  const items: TrackedProjectItem[] = [];
  for (const row of rows) {
    const [projectKey, typeKey, workItemId] = row.source_id.split("|");
    if (!projectKey || !typeKey || !workItemId) {
      continue;
    }
    const identity = `${row.item_id}\u0000${row.source_id}`;
    if (seen.has(identity)) {
      continue;
    }
    seen.add(identity);
    items.push({
      itemId: row.item_id,
      status: row.item_status as WorkItemStatus,
      projectKey,
      typeKey,
      workItemId,
      upstreamStatus: row.upstream_status,
      upstreamActive: row.upstream_active === null ? null : row.upstream_active === 1,
    });
  }
  return items;
}

/** 按项目工单来源键找当前账号已有任务的 id（用于给同一工单挂会议佐证，不新建任务） */
export function findItemIdByProjectSource(
  ownerOpenId: string,
  sourceId: string,
): string | null {
  ensureWorkIntegrationTables();
  const row = getDb()
    .prepare(
      `SELECT i.id FROM wi_sources s JOIN wi_items i ON i.id = s.item_id
       WHERE i.owner_open_id = ? AND i.deleted_at IS NULL
         AND s.kind = 'project' AND s.source_id = ?
       ORDER BY i.first_seen_at ASC, i.id ASC LIMIT 1`,
    )
    .get(ownerOpenId, sourceId) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * 给已有任务挂一条佐证来源（例如本人参加的会议纪要）。
 * 必须校验任务归属；同一来源重复挂载按唯一索引幂等更新，不会新建任务。
 */
export function attachItemEvidence(input: {
  ownerOpenId: string;
  itemId: string;
  source: Omit<WorkItemSource, "id">;
  now?: number;
}): boolean {
  ensureWorkIntegrationTables();
  const owned = getDb()
    .prepare(
      "SELECT 1 FROM wi_items WHERE id = ? AND owner_open_id = ? AND deleted_at IS NULL",
    )
    .get(input.itemId, input.ownerOpenId);
  if (!owned) {
    return false;
  }
  insertItemSources(input.itemId, [input.source], input.now ?? Date.now());
  return true;
}

/**
 * 写上游快照（同一任务项，不新建）。
 *
 * - 值没变就不写：避免每轮收集把 updated_at / last_seen_at 刷成「刚刚更新」；
 * - 离开允许状态：upstream_active=0，并把可读原因写进 blocked_reason（原本没有原因时才写），
 *   这样后续自动推进会跳过它，界面也能说明「上游已结束/已关闭」；
 * - 回到允许状态：清掉我们自己写的「已停推」原因，不动其它原因码；
 * - 不改进度：不取消会话、不改 status（完成仍由用户确认）。
 */
export function updateProjectUpstream(input: {
  ownerOpenId: string;
  itemId: string;
  status: string | null;
  active: boolean;
  /** 上游标题；只在非空且确实变化时写入 */
  title?: string | null;
  /** 上游版本；传 null 表示明确没有版本，undefined 表示本轮不更新 */
  version?: string | null;
  now?: number;
}): { changed: boolean } {
  ensureWorkIntegrationTables();
  const db = getDb();
  const row = db
    .prepare(
      `SELECT title, upstream_status, upstream_version, upstream_active, blocked_reason
       FROM wi_items WHERE id = ? AND owner_open_id = ? AND deleted_at IS NULL`,
    )
    .get(input.itemId, input.ownerOpenId) as
    | {
        title: string;
        upstream_status: string | null;
        upstream_version: string | null;
        upstream_active: number | null;
        blocked_reason: string | null;
      }
    | undefined;
  if (!row) {
    return { changed: false };
  }
  const upstreamTitle = typeof input.title === "string" ? input.title.trim().slice(0, 200) : "";
  const nextTitle = upstreamTitle || row.title;
  const nextActive = input.active ? 1 : 0;
  const nextBlocked = input.active
    ? row.blocked_reason?.startsWith(UPSTREAM_INACTIVE_PREFIX)
      ? null
      : row.blocked_reason
    : (row.blocked_reason ?? upstreamInactiveReasonOf(input.status));
  if (
    row.title === nextTitle &&
    row.upstream_status === input.status &&
    (input.version == null || row.upstream_version === input.version) &&
    row.upstream_active === nextActive &&
    row.blocked_reason === nextBlocked
  ) {
    return { changed: false };
  }
  db.prepare(
    `UPDATE wi_items SET title = ?, upstream_status = ?, upstream_version = COALESCE(?, upstream_version),
       upstream_active = ?, blocked_reason = ?,
       updated_at = ?
     WHERE id = ? AND owner_open_id = ? AND deleted_at IS NULL`,
  ).run(
    nextTitle,
    input.status,
    input.version ?? null,
    nextActive,
    nextBlocked,
    input.now ?? Date.now(),
    input.itemId,
    input.ownerOpenId,
  );
  return { changed: true };
}

/* ---------------- 自动推进的候选选取 ---------------- */

/** 每轮自动推进的上限：一次收集最多为几条未完成任务建会话（防止一次炸开） */
export const WORK_AUTO_ADVANCE_LIMIT = 5;

/**
 * 自动推进的候选：**所有**满足条件的未完成任务，不只是本轮新建的。
 *
 * 条件（顺序即优先级，最多 5 条、最近更新的优先）：
 * - 未删除、`kind = 'code'`（日常任务不建会话）；
 * - `status IN ('todo', 'failed')`：failed 只在不带 blocked_reason 时才重试，符合现有重试门禁；
 *   pending_confirm 不入选（自动推进本来就不接手，见 advance.ts 的门禁）；
 * - 没有会话（推进中 / 等待用户的任务不重复启动）；
 * - 没有 blocked_reason（目录、归属、上次失败等原因未清前不反复撞墙）；
 * - `upstream_active` 不是 0（上游已结束/已关闭/挂起的工单停止后续自动推进）。
 */
export function listAutoAdvanceCandidates(
  ownerOpenId: string,
  limit = WORK_AUTO_ADVANCE_LIMIT,
): Array<{ id: string; title: string }> {
  ensureWorkIntegrationTables();
  const bounded = Math.min(20, Math.max(1, Math.trunc(limit)));
  return getDb()
    .prepare(
      `SELECT id, title FROM wi_items
       WHERE owner_open_id = ? AND deleted_at IS NULL
         AND kind = 'code'
         AND status IN ('todo', 'failed')
         AND (owner_self IS NULL OR owner_self = 1)
         AND session_id IS NULL
         AND blocked_reason IS NULL
         AND (upstream_active IS NULL OR upstream_active <> 0)
         -- 只自动推进「飞书项目工单」来的任务：历史来源任务保留原状
         -- （可手动推进），但不再被自动接手。
         AND EXISTS (
           SELECT 1 FROM wi_sources s WHERE s.item_id = wi_items.id AND s.kind = 'project'
         )
       ORDER BY updated_at DESC, id ASC LIMIT ?`,
    )
    .all(ownerOpenId, bounded) as Array<{ id: string; title: string }>;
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
  /** 未处理 = 待确认 ∪ 待推进（与 unhandled 分组一致） */
  unhandled: number;
} {
  ensureWorkIntegrationTables();
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const startOfWeek = new Date(startOfDay);
  // 周一为一周起点
  const weekday = (startOfWeek.getDay() + 6) % 7;
  startOfWeek.setDate(startOfWeek.getDate() - weekday);
  // 用户要求：未确认负责人的任务不要统计，只统计跟我相关的任务、需求、缺陷等数据
  const base = "owner_open_id = ? AND status != 'done' AND deleted_at IS NULL AND (confirm_reason IS NULL OR confirm_reason != 'owner_unknown')";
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
          "SELECT COUNT(*) AS n FROM wi_items WHERE owner_open_id = ? AND status = 'pending_confirm' AND (confirm_reason IS NULL OR confirm_reason != 'owner_unknown') AND deleted_at IS NULL",
        )
        .get(ownerOpenId) as { n: number }
    ).n,
    todo: (
      getDb()
        .prepare(
          "SELECT COUNT(*) AS n FROM wi_items WHERE owner_open_id = ? AND status = 'todo' AND (confirm_reason IS NULL OR confirm_reason != 'owner_unknown') AND deleted_at IS NULL",
        )
        .get(ownerOpenId) as { n: number }
    ).n,
    // 未处理 Tab 的集合与 counts.unhandled 对齐：待确认 ∪ 待推进（排除未确认负责人的任务）
    unhandled: (
      getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM wi_items WHERE owner_open_id = ?
             AND status IN (${WORK_ITEM_UNHANDLED_STATUSES.map(() => "?").join(",")})
             AND (confirm_reason IS NULL OR confirm_reason != 'owner_unknown')
             AND deleted_at IS NULL`,
        )
        .get(ownerOpenId, ...WORK_ITEM_UNHANDLED_STATUSES) as { n: number }
    ).n,
  };
}

/** 测试用：重置模块级建表缓存 */
export function resetWorkIntegrationTablesForTest(): void {
  ensured = false;
}
