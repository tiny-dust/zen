import type {
  Discussion,
  DiscussionConclusion,
  DiscussionMember,
  DiscussionPost,
  DiscussionRoundSummary,
  DiscussionStatus,
} from "@vela/shared";

import { getDb } from "./model-db-connection";

/**
 * 讨论落库：与主会话同库（zen.sqlite），两张独立表。
 * - session_discussions：一场讨论一行（状态、成员快照、轮次、generation、结论 JSON）；
 * - discussion_posts：每轮每成员一条发言，失败也留痕。
 * 两张表都不写 session_model_messages，所以发言/结论不进主会话上下文。
 *
 * 迁移风格与 workspace-db 一致：只 CREATE TABLE IF NOT EXISTS，按连接缓存；
 * 唯一的状态修复是启动扫描（running/summarizing → interrupted，不自动重跑）。
 */

interface DiscussionRow {
  id: string;
  session_id: string;
  topic: string;
  status: string;
  host_id: string;
  members_json: string;
  rounds: number;
  completed_rounds: number;
  generation: number;
  conclusion_json: string | null;
  round_summaries_json: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

interface PostRow {
  id: string;
  discussion_id: string;
  round: number;
  member_id: string;
  member_name: string;
  status: string;
  text: string;
  error: string | null;
  truncated: number;
  created_at: number;
}

/** 列表一次最多回多少场讨论（历史只是回看，不需要无上限） */
export const DISCUSSION_LIST_LIMIT = 50;

const STATUSES: readonly DiscussionStatus[] = [
  "running",
  "summarizing",
  "completed",
  "summarized_early",
  "summary_failed",
  "failed",
  "cancelled",
  "interrupted",
];

/** 仍在跑的两种状态：并发闸门与启动扫描都只看它们 */
const ACTIVE_STATUSES: readonly DiscussionStatus[] = ["running", "summarizing"];

const schemaReady = new WeakSet<object>();

function db(): ReturnType<typeof getDb> {
  const conn = getDb();
  if (!schemaReady.has(conn)) {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS session_discussions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        topic TEXT NOT NULL,
        status TEXT NOT NULL,
        host_id TEXT NOT NULL,
        members_json TEXT NOT NULL,
        rounds INTEGER NOT NULL,
        completed_rounds INTEGER NOT NULL DEFAULT 0,
        generation INTEGER NOT NULL DEFAULT 0,
        conclusion_json TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER,
        FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS session_discussions_session
        ON session_discussions (session_id, created_at);

      CREATE TABLE IF NOT EXISTS discussion_posts (
        id TEXT PRIMARY KEY,
        discussion_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        member_id TEXT NOT NULL,
        member_name TEXT NOT NULL,
        status TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        error TEXT,
        truncated INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (discussion_id) REFERENCES session_discussions(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS discussion_posts_discussion
        ON discussion_posts (discussion_id, round);
    `);
    // 旧库增量升级：每轮结论须可在重启后重放。
    const columns = conn.prepare("PRAGMA table_info(session_discussions)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "round_summaries_json")) {
      conn.exec("ALTER TABLE session_discussions ADD COLUMN round_summaries_json TEXT");
    }
    schemaReady.add(conn);
  }
  return conn;
}

function toStatus(value: string): DiscussionStatus {
  return (STATUSES as readonly string[]).includes(value) ? (value as DiscussionStatus) : "failed";
}

/** 成员快照容错：非法条目丢弃（旧数据手改 / 专家记录损坏时不炸列表） */
function parseMembers(json: string): DiscussionMember[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const members: DiscussionMember[] = [];
  for (const item of parsed) {
    const value = item as Partial<DiscussionMember> | null;
    if (!value || typeof value.id !== "string" || typeof value.name !== "string") {
      continue;
    }
    members.push({
      id: value.id,
      name: value.name,
      ...(typeof value.role === "string" && value.role ? { role: value.role } : {}),
      ...(value.model && typeof value.model.providerId === "string" && typeof value.model.modelId === "string"
        ? { model: value.model } : {}),
    });
  }
  return members;
}

function parseConclusion(json: string | null): DiscussionConclusion | null {
  if (!json) {
    return null;
  }
  try {
    const parsed = JSON.parse(json) as DiscussionConclusion;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.consensus)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function parseRoundSummaries(json: string | null): DiscussionRoundSummary[] {
  if (!json) return [];
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is DiscussionRoundSummary =>
      typeof item?.round === "number" && typeof item?.summary === "string" && typeof item?.createdAt === "number");
  } catch { return []; }
}

function toPost(row: PostRow): DiscussionPost {
  return {
    id: row.id,
    round: row.round,
    memberId: row.member_id,
    memberName: row.member_name,
    status: row.status === "ok" ? "ok" : "failed",
    text: row.text,
    ...(row.error ? { error: row.error } : {}),
    ...(row.truncated === 1 ? { truncated: true } : {}),
    createdAt: row.created_at,
  };
}

function toDiscussion(row: DiscussionRow, posts: DiscussionPost[]): Discussion {
  return {
    id: row.id,
    sessionId: row.session_id,
    topic: row.topic,
    status: toStatus(row.status),
    hostId: row.host_id,
    members: parseMembers(row.members_json),
    rounds: row.rounds,
    completedRounds: row.completed_rounds,
    generation: row.generation,
    posts,
    roundSummaries: parseRoundSummaries(row.round_summaries_json),
    memberStates: [],
    conclusion: parseConclusion(row.conclusion_json),
    ...(row.error ? { error: row.error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.finished_at != null ? { finishedAt: row.finished_at } : {}),
  };
}

function loadPosts(discussionId: string): DiscussionPost[] {
  const rows = db()
    .prepare("SELECT * FROM discussion_posts WHERE discussion_id = ? ORDER BY created_at ASC, round ASC")
    .all(discussionId) as PostRow[];
  return rows.map(toPost);
}

/** 会话是否真实存在（外键前置校验，避免把 SQLite 报错透给渲染层） */
export function hasSession(sessionId: string): boolean {
  const row = db().prepare("SELECT id FROM chat_sessions WHERE id = ?").get(sessionId) as
    | { id: string }
    | undefined;
  return Boolean(row);
}

export function insertDiscussion(discussion: Discussion, now: number): void {
  db()
    .prepare(
      `INSERT INTO session_discussions
         (id, session_id, topic, status, host_id, members_json, rounds, completed_rounds,
          generation, conclusion_json, error, created_at, updated_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL)`,
    )
    .run(
      discussion.id,
      discussion.sessionId,
      discussion.topic,
      discussion.status,
      discussion.hostId,
      JSON.stringify(discussion.members),
      discussion.rounds,
      discussion.completedRounds,
      discussion.generation,
      now,
      now,
    );
}

export function getDiscussion(id: string): Discussion | undefined {
  const row = db().prepare("SELECT * FROM session_discussions WHERE id = ?").get(id) as
    | DiscussionRow
    | undefined;
  return row ? toDiscussion(row, loadPosts(row.id)) : undefined;
}

/** 按会话列出（新→旧）；历史只回看，取最近 DISCUSSION_LIST_LIMIT 场 */
export function listDiscussions(sessionId: string): Discussion[] {
  const rows = db()
    .prepare(
      "SELECT * FROM session_discussions WHERE session_id = ? ORDER BY created_at DESC LIMIT ?",
    )
    .all(sessionId, DISCUSSION_LIST_LIMIT) as DiscussionRow[];
  return rows.map((row) => toDiscussion(row, loadPosts(row.id)));
}

/** 全局仍在跑的讨论（并发闸门：每会话 1 个 + 全局 1 个） */
export function listActiveDiscussions(): Discussion[] {
  const rows = db()
    .prepare(
      `SELECT * FROM session_discussions
       WHERE status IN ('running', 'summarizing')
       ORDER BY created_at DESC`,
    )
    .all() as DiscussionRow[];
  return rows.map((row) => toDiscussion(row, []));
}

export interface DiscussionPatch {
  status?: DiscussionStatus;
  completedRounds?: number;
  conclusion?: DiscussionConclusion | null;
  roundSummaries?: DiscussionRoundSummary[];
  error?: string | null;
  finishedAt?: number | null;
  updatedAt?: number;
}

function applyPatch(id: string, patch: DiscussionPatch): void {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.status !== undefined) {
    sets.push("status = ?");
    params.push(patch.status);
  }
  if (patch.completedRounds !== undefined) {
    sets.push("completed_rounds = ?");
    params.push(patch.completedRounds);
  }
  if (patch.conclusion !== undefined) {
    sets.push("conclusion_json = ?");
    params.push(patch.conclusion ? JSON.stringify(patch.conclusion) : null);
  }
  if (patch.roundSummaries !== undefined) {
    sets.push("round_summaries_json = ?");
    params.push(JSON.stringify(patch.roundSummaries));
  }
  if (patch.error !== undefined) {
    sets.push("error = ?");
    params.push(patch.error);
  }
  if (patch.finishedAt !== undefined) {
    sets.push("finished_at = ?");
    params.push(patch.finishedAt);
  }
  sets.push("updated_at = ?");
  params.push(patch.updatedAt ?? Date.now());
  params.push(id);
  db()
    .prepare(`UPDATE session_discussions SET ${sets.join(", ")} WHERE id = ?`)
    .run(...params);
}

/**
 * 控制面写入（用户动作：取消 / 提前结束 / 重试总结）：换 generation 并改状态，
 * 不设守卫——它正是让上一代运行失效的动作。返回是否命中行。
 */
export function claimGeneration(
  id: string,
  generation: number,
  status: DiscussionStatus,
  now: number,
): boolean {
  const result = db()
    .prepare("UPDATE session_discussions SET generation = ?, status = ?, updated_at = ? WHERE id = ?")
    .run(generation, status, now, id);
  return result.changes > 0;
}

/**
 * 数据面守卫：只有 generation 相同且仍在进行中时才写。
 * 取消/提前结束/超时后迟到的模型结果在这里被拒绝，不会补发言、不会改状态。
 */
function isCurrentGeneration(discussionId: string, generation: number): boolean {
  const row = db()
    .prepare("SELECT generation, status FROM session_discussions WHERE id = ?")
    .get(discussionId) as { generation: number; status: string } | undefined;
  if (!row || row.generation !== generation) {
    return false;
  }
  return (ACTIVE_STATUSES as readonly string[]).includes(row.status);
}

export function insertPostsGuarded(
  discussionId: string,
  generation: number,
  posts: DiscussionPost[],
): boolean {
  if (posts.length === 0) {
    return isCurrentGeneration(discussionId, generation);
  }
  const conn = db();
  const insert = conn.prepare(
    `INSERT INTO discussion_posts
       (id, discussion_id, round, member_id, member_name, status, text, error, truncated, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const tx = conn.transaction((): boolean => {
    if (!isCurrentGeneration(discussionId, generation)) {
      return false;
    }
    for (const post of posts) {
      insert.run(
        post.id,
        discussionId,
        post.round,
        post.memberId,
        post.memberName,
        post.status,
        post.text,
        post.error ?? null,
        post.truncated ? 1 : 0,
        post.createdAt,
      );
    }
    return true;
  });
  return tx();
}

export function updateGuarded(
  discussionId: string,
  generation: number,
  patch: DiscussionPatch,
): boolean {
  if (!isCurrentGeneration(discussionId, generation)) {
    return false;
  }
  applyPatch(discussionId, patch);
  return true;
}

/**
 * 启动扫描：进程重启后仍在 running/summarizing 的讨论一律标 interrupted。
 * 只改状态，不重跑——重启时不恢复任何在途模型调用。
 */
export function markInterruptedDiscussions(now = Date.now()): number {
  const result = db()
    .prepare(
      `UPDATE session_discussions SET status = 'interrupted', updated_at = ?
       WHERE status IN ('running', 'summarizing')`,
    )
    .run(now);
  return result.changes;
}
