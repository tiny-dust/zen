import { randomUUID } from "node:crypto";
import { basename } from "node:path";

import type { ModelMessage, PersistedModelHistory } from "@vela/agent-core";
import { type HistoryMessage, unpackHistoryMessage, encodeChatMessageMeta, isAgentFrameworkId, isLocalFrameworkId, isCliRuntimeId, normalizeSessionGoal, normalizeSessionMode, uuidv7 } from "@vela/shared";

import { getDb } from "./model-db-connection";

import type { ChatMessage, CliSessionBindingState, SessionCliBinding, SessionCliBindingMap, SessionGoal, SessionGoalRuntime, SessionMode, SessionRecord, TaskItem, Workspace, WorkspaceGroup } from "@vela/shared";

interface WorkspaceRow {
  id: string;
  name: string;
  path: string | null;
  kind: "workspace" | "common";
  pinned: number;
  archived: number;
  created_at: number;
}

interface SessionRow {
  id: string;
  title: string;
  workspace_id: string | null;
  draft: string;
  pinned: number;
  archived: number;
  user_id: string | null;
  model_provider_id: string | null;
  model_id: string | null;
  plan_model_provider_id: string | null;
  plan_model_id: string | null;
  act_model_provider_id: string | null;
  act_model_id: string | null;
  pair_mode: number;
  mode: string;
  goal_json: string | null;
  runtime_cli: string | null;
  agent_framework?: string | null;
  creation_source?: string | null;
  /** 归属的侧边对话 id：非空 = 侧聊的隐藏会话，不进侧栏/搜索结果 */
  side_chat_of: string | null;
  /** 外部 CLI 原生续聊绑定：按 CLI 分槽的 JSON，{ runtime: { sessionId, cwd, state } } */
  cli_session_bindings: string | null;
  created_at: number;
  updated_at: number;
}

interface MessageRow {
  id: string;
  role: ChatMessage["role"];
  content: string;
  reasoning: string | null;
  reasoning_ms: number | null;
  meta_json: string | null;
  created_at: number;
}

const COMMON_ID = "common";

/**
 * 会话归属（用户数据隔离）：user_id = GitHub 登录账号 login。
 * 登录用户只看得到自己的会话；未登录只看得到无主会话（user_id=''），
 * 换账号登录后互相看不到历史。无主会话由首个登录的账号收养。
 */
let currentUserId: string | null = null;

export function setCurrentUserId(userId: string | null): void {
  currentUserId = userId?.trim() || null;
}

export function getCurrentUserId(): string | null {
  return currentUserId;
}

function ownerSql(): string {
  return currentUserId ? "user_id = ?" : "user_id = ''";
}

function ownerParams(): string[] {
  return currentUserId ? [currentUserId] : [];
}

function toWorkspace(row: WorkspaceRow): Workspace {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    kind: row.kind,
    pinned: row.pinned === 1,
    archived: row.archived === 1,
    createdAt: row.created_at,
  };
}

function toSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    ...(row.creation_source === "lark" || row.creation_source === "automation" ? { source: row.creation_source } : {}),
    title: row.title,
    workspaceId: row.workspace_id,
    draft: row.draft ?? "",
    pinned: row.pinned === 1,
    archived: row.archived === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    modelProviderId: row.model_provider_id,
    modelId: row.model_id,
    planModelProviderId: row.plan_model_provider_id,
    planModelId: row.plan_model_id,
    actModelProviderId: row.act_model_provider_id,
    actModelId: row.act_model_id,
    pairMode: row.pair_mode === 1,
    mode: normalizeSessionMode(row.mode),
    goal: parseGoalJson(row.goal_json),
    ...(row.agent_framework ? { framework: row.agent_framework as SessionRecord["framework"] } : {}),
    runtimeCli: isCliRuntimeId(row.runtime_cli) ? row.runtime_cli : null,
    cliSession: toCliSessionBinding(row),
  };
}

const CLI_BINDING_STATES: readonly CliSessionBindingState[] = ["active", "stale", "invalid"];

function normalizeCliBindingState(value: unknown): CliSessionBindingState | null {
  return typeof value === "string" && (CLI_BINDING_STATES as readonly string[]).includes(value)
    ? (value as CliSessionBindingState)
    : null;
}

/**
 * cli_session_bindings 解析：key 是产生该厂商会话的 CLI，非法 key / 空 id 丢弃，
 * state 缺失/非法按 stale 处理——不把来路不明的绑定当成可续聊。
 * 脏 JSON（解析失败 / 非对象）按空处理，不能让旧库坏数据炸掉会话读取。
 */
function parseCliBindings(json: string | null): SessionCliBindingMap {
  if (!json) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const bindings: SessionCliBindingMap = {};
  for (const [key, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isCliRuntimeId(key)) {
      continue;
    }
    const slot = (raw ?? {}) as { sessionId?: unknown; cwd?: unknown; state?: unknown };
    const sessionId = typeof slot.sessionId === "string" ? slot.sessionId.trim() : "";
    if (!sessionId) {
      continue;
    }
    bindings[key] = {
      sessionId,
      runtime: key,
      cwd: typeof slot.cwd === "string" ? slot.cwd : "",
      state: normalizeCliBindingState(slot.state) ?? "stale",
    };
  }
  return bindings;
}

/** 落库形态只留厂商数据，runtime 由 key 表达 */
function serializeCliBindings(bindings: SessionCliBindingMap): string | null {
  const stored: Record<string, { sessionId: string; cwd: string; state: CliSessionBindingState }> = {};
  for (const [runtime, binding] of Object.entries(bindings)) {
    if (!binding) {
      continue;
    }
    stored[runtime] = { sessionId: binding.sessionId, cwd: binding.cwd, state: binding.state };
  }
  return Object.keys(stored).length ? JSON.stringify(stored) : null;
}

/** 会话记录上的 cliSession = 当前底座（runtime_cli）那一槽；没有底座或没有该槽则为 null */
function toCliSessionBinding(row: SessionRow): SessionCliBinding | null {
  if (!isCliRuntimeId(row.runtime_cli)) {
    return null;
  }
  return parseCliBindings(row.cli_session_bindings)[row.runtime_cli] ?? null;
}

/** goal_json 解析：脏数据（非法 JSON / 非法结构）一律按无目标处理 */
function parseGoalJson(json: string | null): SessionGoal | null {
  if (!json) {
    return null;
  }
  try {
    return normalizeSessionGoal(JSON.parse(json));
  } catch {
    return null;
  }
}

function historyMessage(row: MessageRow): HistoryMessage {
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    reasoning: row.reasoning ?? undefined,
    reasoningMs: row.reasoning_ms ?? undefined,
    metaJson: row.meta_json,
    createdAt: row.created_at,
  };
}

/** 旧库中只有飞书推进记录、任务锚点和执行记录指向专属会话。
 * 定时任务的目标和任务的来源会话可以由用户指定，不能据此推断创建者。 */
function addSessionSource(db: ReturnType<typeof getDb>): void {
  db.transaction(() => {
    db.exec("ALTER TABLE chat_sessions ADD COLUMN creation_source TEXT");
    for (const [table, column, source] of [
      ["wi_items", "session_id", "lark"],
      ["tasks", "anchor_session_id", "automation"],
      ["task_attempts", "session_id", "automation"],
    ] as const) {
      // 这些表按需建表，旧版 tasks 也可能还没有 anchor_session_id。
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some(col => col.name === column)) continue;
      db.prepare(`UPDATE chat_sessions SET creation_source = ?
        WHERE creation_source IS NULL AND id IN (SELECT ${column} FROM ${table} WHERE ${column} IS NOT NULL)`).run(source);
    }
  })();
}

/** 按连接补齐侧聊归属与创建来源，复用查询路径只需映射行数据。 */
const sessionColumnsReady = new WeakSet<object>();

function ensureSessionColumns(): ReturnType<typeof getDb> {
  const db = getDb();
  if (!sessionColumnsReady.has(db)) {
    const cols = db.prepare("PRAGMA table_info(chat_sessions)").all() as Array<{ name: string }>;
    if (!cols.some((col) => col.name === "side_chat_of")) {
      db.exec("ALTER TABLE chat_sessions ADD COLUMN side_chat_of TEXT");
    }
    if (!cols.some((col) => col.name === "creation_source")) addSessionSource(db);
    sessionColumnsReady.add(db);
  }
  return db;
}

/** 侧边对话的隐藏会话（不存在返回 undefined）：侧聊续写复用它，避免每轮新建会话 */
export function findSideChatSession(sideChatId: string): SessionRecord | undefined {
  const row = ensureSessionColumns()
    .prepare(`SELECT * FROM chat_sessions WHERE side_chat_of = ? AND ${ownerSql()}`)
    .get(sideChatId, ...ownerParams()) as SessionRow | undefined;
  return row ? toSession(row) : undefined;
}

/** 把会话标记为某条侧边对话的隐藏会话（它因此不出现在侧栏/搜索里） */
export function setSessionSideChatOf(id: string, sideChatId: string | null): void {
  ensureSessionColumns()
    .prepare("UPDATE chat_sessions SET side_chat_of = ? WHERE id = ?")
    .run(sideChatId, id);
}

/** 删除某条侧边对话的隐藏会话（连同其消息经 FK 级联清除） */
export function deleteSideChatSessions(sideChatId: string): void {
  ensureSessionColumns()
    .prepare("DELETE FROM chat_sessions WHERE side_chat_of = ?")
    .run(sideChatId);
}

/** 侧栏数据源：全部工作区（含归档与公共区）+ 当前用户可见的会话，置顶优先、按更新时间倒序 */
export function listWorkspaceGroups(): WorkspaceGroup[] {
  const db = ensureSessionColumns();
  // 登录后收养无主会话（升级前/未登录时创建的历史数据归首个登录账号）
  if (currentUserId) {
    db.prepare("UPDATE chat_sessions SET user_id = ? WHERE user_id = ''").run(currentUserId);
  }
  const workspaces = db
    .prepare("SELECT * FROM workspaces ORDER BY pinned DESC, created_at ASC")
    .all() as WorkspaceRow[];
  const sessions = db
    .prepare(
      `SELECT * FROM chat_sessions
       WHERE ${ownerSql()} AND (side_chat_of IS NULL OR side_chat_of = '')
       ORDER BY pinned DESC, updated_at DESC`,
    )
    .all(...ownerParams()) as SessionRow[];
  return workspaces.map((row) => ({
    ...toWorkspace(row),
    sessions: sessions.filter((item) => (item.workspace_id ?? COMMON_ID) === row.id).map(toSession),
  }));
}

/**
 * 全局会话搜索（侧栏）：标题与消息内容 LIKE 命中，跨公共区与全部工作区，
 * 沿用用户隔离口径；标题命中优先，其余按更新时间倒序。
 * SQLite LIKE 对 ASCII 默认大小写不敏感（中文无大小写概念，原样匹配）。
 */
export function searchSessions(query: string, limit = 50): SessionRecord[] {
  const trimmed = query.trim();
  if (!trimmed || !Number.isFinite(limit) || limit <= 0) {
    return [];
  }
  // 用户输入按字面匹配：转义 LIKE 通配符（% _ \）
  const pattern = `%${trimmed.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const rows = ensureSessionColumns()
    .prepare(
      `SELECT s.* FROM chat_sessions AS s
       WHERE s.${ownerSql()} AND (s.side_chat_of IS NULL OR s.side_chat_of = '') AND (
         s.title LIKE ? ESCAPE '\\' OR EXISTS (
           SELECT 1 FROM chat_messages AS m
           WHERE m.session_id = s.id AND m.content LIKE ? ESCAPE '\\'
         )
       )
       ORDER BY (s.title LIKE ? ESCAPE '\\') DESC, s.updated_at DESC
       LIMIT ?`,
    )
    .all(...ownerParams(), pattern, pattern, pattern, Math.floor(limit)) as SessionRow[];
  return rows.map(toSession);
}

/** 新建工作区：以所选目录的 basename 命名；同一目录只建一次 */
export function createWorkspace(path: string): Workspace {
  const db = getDb();
  const existing = db.prepare("SELECT * FROM workspaces WHERE path = ?").get(path) as
    | WorkspaceRow
    | undefined;
  if (existing) {
    return toWorkspace(existing);
  }
  const row: WorkspaceRow = {
    id: randomUUID(),
    name: basename(path),
    path,
    kind: "workspace",
    pinned: 0,
    archived: 0,
    created_at: Date.now(),
  };
  db.prepare(
    "INSERT INTO workspaces (id, name, path, kind, pinned, archived, created_at) VALUES (?, ?, ?, ?, 0, 0, ?)",
  ).run(row.id, row.name, row.path, row.kind, row.created_at);
  return toWorkspace(row);
}

export function setWorkspacePinned(id: string, pinned: boolean): void {
  if (id === COMMON_ID) {
    return;
  }
  getDb()
    .prepare("UPDATE workspaces SET pinned = ? WHERE id = ? AND kind = 'workspace'")
    .run(pinned ? 1 : 0, id);
}

export function setWorkspaceArchived(id: string, archived: boolean): void {
  if (id === COMMON_ID) {
    return;
  }
  getDb().prepare("UPDATE workspaces SET archived = ? WHERE id = ? AND kind = 'workspace'").run(
    archived ? 1 : 0,
    id,
  );
}

/** 工作区重命名：只改显示名，不改目录路径；公共区与不存在的工作区忽略 */
export function renameWorkspace(id: string, name: string): void {
  if (id === COMMON_ID || !name.trim()) {
    return;
  }
  getDb()
    .prepare("UPDATE workspaces SET name = ? WHERE id = ? AND kind = 'workspace'")
    .run(name.trim(), id);
}

/** 删除工作区；其下会话与消息经 FK ON DELETE CASCADE 一并清除 */
export function deleteWorkspace(id: string): void {
  getDb().prepare("DELETE FROM workspaces WHERE id = ? AND kind = 'workspace'").run(id);
}

export function getWorkspace(id: string | null | undefined): Workspace | undefined {
  if (!id) {
    return undefined;
  }
  const row = getDb().prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as
    | WorkspaceRow
    | undefined;
  return row ? toWorkspace(row) : undefined;
}

/** A workspace directory is shared by archived and side chats too. Read no chat contents. */
export function workspaceReconnectScope(id: string) {
  const db = getDb();
  const paths = db.prepare("SELECT path FROM workspaces WHERE id <> ? AND path IS NOT NULL").pluck().all(id) as string[];
  const sessionIds = db.prepare("SELECT id FROM chat_sessions WHERE workspace_id = ?").pluck().all(id) as string[];
  return { paths, sessionIds };
}

/** Compare-and-swap after the user finishes choosing a replacement folder. */
export function replaceWorkspacePath(id: string, expectedPath: string, path: string): boolean {
  return getDb().prepare(`
    UPDATE workspaces SET path = ?
    WHERE id = ? AND kind = 'workspace' AND path = ?
      AND NOT EXISTS (SELECT 1 FROM workspaces WHERE path = ?)
  `).run(path, id, expectedPath, path).changes === 1;
}

export function createSession(workspaceId: string | null, id?: string, source?: SessionRecord["source"]): SessionRecord {
  const db = ensureSessionColumns();
  const effective = workspaceId && getWorkspace(workspaceId) ? workspaceId : null;
  const row: SessionRow = {
    id: id?.trim() || uuidv7(),
    title: "新会话",
    workspace_id: effective === COMMON_ID ? null : effective,
    draft: "",
    pinned: 0,
    archived: 0,
    user_id: currentUserId ?? "",
    model_provider_id: null,
    model_id: null,
    plan_model_provider_id: null,
    plan_model_id: null,
    act_model_provider_id: null,
    act_model_id: null,
    pair_mode: 1,
    creation_source: source ?? null,
    mode: "interactive",
    goal_json: null,
    runtime_cli: null,
    side_chat_of: null,
    cli_session_bindings: null,
    created_at: Date.now(),
    updated_at: Date.now(),
  };
  // 指定 id 重复创建（补建竞态）不报错，返回既有记录
  db.prepare(
    `INSERT OR IGNORE INTO chat_sessions
     (id, title, workspace_id, draft, pinned, archived, user_id, pair_mode, creation_source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.title, row.workspace_id, row.draft, row.pinned, row.archived, row.user_id, row.pair_mode,
    row.creation_source, row.created_at, row.updated_at);
  const existing = db.prepare("SELECT * FROM chat_sessions WHERE id = ?").get(row.id) as
    | SessionRow
    | undefined;
  return existing ? toSession(existing) : toSession(row);
}

/** 会话迁移到其它工作区/公共区（composer 底栏选择器）；common 映射为无归属 */
export function setSessionWorkspace(id: string, workspaceId: string | null): void {
  const effective = workspaceId && getWorkspace(workspaceId) ? workspaceId : null;
  getDb()
    .prepare(
      `UPDATE chat_sessions SET workspace_id = ?, updated_at = ? WHERE id = ? AND ${ownerSql()}`,
    )
    .run(effective === COMMON_ID ? null : effective, Date.now(), id, ...ownerParams());
}

/** 会话级模型覆盖：为 null 时表示跟随全局默认模型（区别于 model_selection） */
export function setSessionModel(
  id: string,
  providerId: string | null,
  modelId: string | null,
): void {
  getDb()
    .prepare(
      `UPDATE chat_sessions SET model_provider_id = ?, model_id = ?, updated_at = ? WHERE id = ? AND ${ownerSql()}`,
    )
    .run(providerId || null, modelId || null, Date.now(), id, ...ownerParams());
}

/** 显式阶段模型与会话默认模型相互独立；清空任一阶段只影响该阶段。 */
export function setSessionPhaseModel(
  id: string,
  phase: "plan" | "act",
  providerId: string | null,
  modelId: string | null,
): void {
  const prefix = phase === "plan" ? "plan" : "act";
  getDb()
    .prepare(`UPDATE chat_sessions SET ${prefix}_model_provider_id = ?, ${prefix}_model_id = ?, updated_at = ? WHERE id = ? AND ${ownerSql()}`)
    .run(providerId && modelId ? providerId : null, providerId && modelId ? modelId : null, Date.now(), id, ...ownerParams());
}

/** P/A 双模型开关：关闭后阶段模型仍保留在库里，只是暂不参与选模 */
export function setSessionPairMode(id: string, enabled: boolean): void {
  getDb()
    .prepare(`UPDATE chat_sessions SET pair_mode = ?, updated_at = ? WHERE id = ? AND ${ownerSql()}`)
    .run(enabled ? 1 : 0, Date.now(), id, ...ownerParams());
}

/** 会话模式切换（interactive/plan/autopilot）；非法值忽略，不落库 */
export function setSessionMode(id: string, mode: SessionMode): void {
  if (!isSessionModeValue(mode)) {
    return;
  }
  getDb()
    .prepare(`UPDATE chat_sessions SET mode = ?, updated_at = ? WHERE id = ? AND ${ownerSql()}`)
    .run(mode, Date.now(), id, ...ownerParams());
}

function isSessionModeValue(value: unknown): value is SessionMode {
  return value === "interactive" || value === "plan" || value === "autopilot";
}

/** 会话底座切换：null = 回到 API 模型；非法值忽略，不落库 */
export function setSessionRuntimeCli(id: string, runtimeCli: string | null, framework: unknown = "vela"): void {
  if (!isAgentFrameworkId(framework) || (runtimeCli && framework !== "vela")) throw new Error("无效的运行框架");
  const next = runtimeCli === null || runtimeCli === "" ? null : runtimeCli;
  if (next !== null && !isCliRuntimeId(next)) {
    return;
  }
  const db = getDb();
  // Older imported databases may have the CLI column alone.
  if (!db.prepare("PRAGMA table_info(chat_sessions)").all().some((column) => (column as { name: string }).name === "agent_framework")) {
    db.exec("ALTER TABLE chat_sessions ADD COLUMN agent_framework TEXT");
  }
  db.prepare(`UPDATE chat_sessions SET runtime_cli = ?, agent_framework = ?, updated_at = ? WHERE id = ? AND ${ownerSql()}`)
    .run(next, framework === "vela" ? null : framework, Date.now(), id, ...ownerParams());
}

/**
 * 外部 CLI 原生续聊绑定：单列 cli_session_bindings 存按 CLI 分槽的 JSON
 * （{ claude: { sessionId, cwd, state }, codex: { ... } }），切回原 CLI 仍可续聊。
 * 旧库就地补列（只 ADD COLUMN，不重建表），与 side_chat_of 同样按连接缓存，
 * 换库（单测）自动重查；旧行补列后读出来是 NULL。
 */
const cliBindingColumnReady = new WeakSet<object>();

/** 写入绑定单槽的入参：state 按字符串收，落库前校验（脏输入不进库） */
export interface SessionCliBindingInput {
  sessionId: string;
  cwd?: string;
  state: string;
}

function ensureCliBindingColumn(): ReturnType<typeof getDb> {
  const db = getDb();
  if (!cliBindingColumnReady.has(db)) {
    const cols = db.prepare("PRAGMA table_info(chat_sessions)").all() as Array<{ name: string }>;
    if (!cols.some((col) => col.name === "cli_session_bindings")) {
      db.exec("ALTER TABLE chat_sessions ADD COLUMN cli_session_bindings TEXT");
    }
    cliBindingColumnReady.add(db);
  }
  return db;
}

/** 读当前用户可见会话的绑定列（不存在返回 undefined）；跨工作区/跨账号不可见 */
function readCliBindings(id: string): SessionCliBindingMap | undefined {
  if (typeof id !== "string" || !id.trim()) {
    return undefined;
  }
  const row = ensureCliBindingColumn()
    .prepare(`SELECT cli_session_bindings FROM chat_sessions WHERE id = ? AND ${ownerSql()}`)
    .get(id, ...ownerParams()) as { cli_session_bindings: string | null } | undefined;
  return row ? parseCliBindings(row.cli_session_bindings) : undefined;
}

/**
 * 读某会话全部 CLI 槽位（不存在返回空对象）；供 UI 一次展示所有可续聊底座。
 */
export function listSessionCliBindings(id: string): SessionCliBindingMap {
  return readCliBindings(id) ?? {};
}

/** 读指定 CLI 的绑定（不存在 / runtime 非法返回 null） */
export function getSessionCliBinding(id: string, runtime: string): SessionCliBinding | null {
  if (!isCliRuntimeId(runtime)) {
    return null;
  }
  return readCliBindings(id)?.[runtime] ?? null;
}

/** 在事务内读-改-写绑定 JSON：跨 CLI 槽位互不覆盖，且不会把并发写合并丢槽 */
function mutateCliBindings(
  id: string,
  mutate: (bindings: SessionCliBindingMap) => SessionCliBindingMap,
  touch: boolean,
): void {
  if (typeof id !== "string" || !id.trim()) {
    return;
  }
  const db = ensureCliBindingColumn();
  db.transaction(() => {
    const row = db
      .prepare(`SELECT cli_session_bindings FROM chat_sessions WHERE id = ? AND ${ownerSql()}`)
      .get(id, ...ownerParams()) as { cli_session_bindings: string | null } | undefined;
    if (!row) {
      return;
    }
    const next = mutate(parseCliBindings(row.cli_session_bindings));
    db.prepare(
      `UPDATE chat_sessions SET cli_session_bindings = ?${touch ? ", updated_at = ?" : ""} WHERE id = ? AND ${ownerSql()}`,
    ).run(
      serializeCliBindings(next),
      ...(touch ? [Date.now()] : []),
      id,
      ...ownerParams(),
    );
  })();
}

/**
 * 写入某 CLI 的绑定（首次执行成功后调用）：runtime 非法 / state 非法 / 空 sessionId
 * 一律不落库；只覆盖该 runtime 的槽位，其它 CLI 的绑定原样保留。
 */
export function setSessionCliBinding(
  id: string,
  runtime: string,
  binding: SessionCliBindingInput,
): void {
  const sessionId = binding?.sessionId?.trim();
  const state = normalizeCliBindingState(binding?.state);
  if (!sessionId || !state || !isCliRuntimeId(runtime)) {
    return;
  }
  mutateCliBindings(
    id,
    (bindings) => ({ ...bindings, [runtime]: { sessionId, runtime, cwd: binding.cwd ?? "", state } }),
    true,
  );
}

/** 只改指定 CLI 槽位的状态（stale = 续聊失败，invalid = cwd 变化）；该槽不存在时不写 */
export function markSessionCliBinding(
  id: string,
  runtime: string,
  state: CliSessionBindingState,
): void {
  const next = normalizeCliBindingState(state);
  if (!next || !isCliRuntimeId(runtime)) {
    return;
  }
  mutateCliBindings(
    id,
    (bindings) => {
      const current = bindings[runtime];
      return current ? { ...bindings, [runtime]: { ...current, state: next } } : bindings;
    },
    false,
  );
}

/**
 * 清除绑定：传 runtime 只清该 CLI 槽位（其它底座保持可续聊），不传则清空全部槽位。
 */
export function clearSessionCliBinding(id: string, runtime?: string): void {
  if (runtime !== undefined && !isCliRuntimeId(runtime)) {
    return;
  }
  mutateCliBindings(
    id,
    (bindings) => {
      if (runtime === undefined) {
        return {};
      }
      const next = { ...bindings };
      delete next[runtime];
      return next;
    },
    false,
  );
}

/**
 * 会话目标（Goals 目标模式）：文本 + 状态 + token 预算整体写入 goal_json。
 * goal 为 null / 空文本 / 非法结构时清空目标（normalizeSessionGoal 返回 null）。
 */
export function setSessionGoal(id: string, goal: SessionGoal | null): void {
  const normalized = normalizeSessionGoal(goal);
  const db = getDb();
  db.transaction(() => {
    const row = db
      .prepare(`SELECT goal_json FROM chat_sessions WHERE id = ? AND ${ownerSql()}`)
      .get(id, ...ownerParams()) as { goal_json: string | null } | undefined;
    if (!row) return;
    const previousText = parseGoalJson(row.goal_json)?.text;
    db.prepare(`UPDATE chat_sessions SET goal_json = ?, updated_at = ? WHERE id = ? AND ${ownerSql()}`)
      .run(normalized ? JSON.stringify(normalized) : null, Date.now(), id, ...ownerParams());
    if (!normalized) {
      db.prepare("DELETE FROM session_goal_runtime WHERE session_id = ?").run(id);
    } else if (previousText !== normalized.text) {
      db.prepare(
        `INSERT INTO session_goal_runtime (session_id, goal_text, total_tokens) VALUES (?, ?, 0)
         ON CONFLICT(session_id) DO UPDATE SET goal_text = excluded.goal_text, total_tokens = 0`,
      ).run(id, normalized.text);
    }
  })();
}

/** 目标用量属于当前目标文本；旧版目标没有用量行时从零开始。 */
export function getGoalRuntime(id: string): SessionGoalRuntime | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT goal_json FROM chat_sessions WHERE id = ? AND ${ownerSql()}`)
    .get(id, ...ownerParams()) as { goal_json: string | null } | undefined;
  const goal = parseGoalJson(row?.goal_json ?? null);
  if (!goal) return null;
  const runtime = db
    .prepare("SELECT goal_text, total_tokens FROM session_goal_runtime WHERE session_id = ?")
    .get(id) as { goal_text: string; total_tokens: number } | undefined;
  return {
    goalText: goal.text,
    totalTokens: runtime?.goal_text === goal.text ? runtime.total_tokens : 0,
  };
}

/** 只累计本轮开始时绑定的目标；目标中途替换或清除后忽略旧流事件。 */
export function recordGoalUsage(id: string, goalText: string, inputTokens: number, outputTokens: number): void {
  if (
    !Number.isSafeInteger(inputTokens) || inputTokens < 0 ||
    !Number.isSafeInteger(outputTokens) || outputTokens < 0
  ) return;
  const added = inputTokens + outputTokens;
  if (!Number.isSafeInteger(added) || added <= 0 || !goalText) return;
  const db = getDb();
  const row = db
    .prepare(`SELECT goal_json FROM chat_sessions WHERE id = ? AND ${ownerSql()}`)
    .get(id, ...ownerParams()) as { goal_json: string | null } | undefined;
  if (parseGoalJson(row?.goal_json ?? null)?.text !== goalText) return;
  db.prepare(
    `INSERT INTO session_goal_runtime (session_id, goal_text, total_tokens) VALUES (?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET total_tokens =
       CASE WHEN session_goal_runtime.goal_text = excluded.goal_text
         THEN session_goal_runtime.total_tokens + excluded.total_tokens
         ELSE excluded.total_tokens END,
       goal_text = excluded.goal_text`,
  ).run(id, goalText, added);
}

/** 服务与工作区只读归属信息，无需为每次操作解析整段消息。 */
export function getSessionRecord(id: string): SessionRecord | undefined {
  const row = ensureSessionColumns()
    .prepare(`SELECT * FROM chat_sessions WHERE id = ? AND ${ownerSql()}`)
    .get(id, ...ownerParams()) as SessionRow | undefined;
  return row ? toSession(row) : undefined;
}

/** 工作台只读快照沿用完整会话的归属校验、消息排序和元数据格式。 */
export function getSessionHistory(id: string) {
  const session = getSessionRecord(id);
  if (!session) return undefined;
  // created_at 毫秒级同值常见（用户消息与助手消息同毫秒落库），必须用 rowid 兜底
  // 保证读取顺序稳定 = 插入顺序，否则切换会话时消息顺序错乱、看起来像内容丢失
  const messages = getDb()
    .prepare("SELECT * FROM chat_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC")
    .all(id) as MessageRow[];
  return { session, messages: messages.map(historyMessage) };
}

export function getSession(id: string):
  | {
      session: SessionRecord;
      messages: ChatMessage[];
      taskLists: Array<{ version: number; items: TaskItem[]; createdAt: number }>;
    }
  | undefined {
  const history = getSessionHistory(id);
  if (!history) return undefined;
  return {
    session: history.session,
    messages: history.messages.map(unpackHistoryMessage),
    taskLists: loadTaskLists(id),
  };
}

/** 只校验会话归属；工作树状态查询无需读取整段聊天记录。 */
export function hasSession(id: string): boolean {
  return !!getDb()
    .prepare(`SELECT 1 FROM chat_sessions WHERE id = ? AND ${ownerSql()}`)
    .get(id, ...ownerParams());
}

/** 任务清单落库：同 version 覆盖（updateTasks 增量更新当前版） */
export function saveTaskList(sessionId: string, version: number, items: TaskItem[]): void {
  if (version <= 0) {
    return;
  }
  getDb()
    .prepare(
      `INSERT INTO session_task_lists (session_id, version, items_json, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id, version) DO UPDATE SET items_json = excluded.items_json`,
    )
    .run(sessionId, version, JSON.stringify(items), Date.now());
}

export function loadTaskLists(
  sessionId: string,
): Array<{ version: number; items: TaskItem[]; createdAt: number }> {
  const rows = getDb()
    .prepare(
      "SELECT version, items_json, created_at FROM session_task_lists WHERE session_id = ? ORDER BY version ASC",
    )
    .all(sessionId) as Array<{ version: number; items_json: string; created_at: number }>;
  const lists: Array<{ version: number; items: TaskItem[]; createdAt: number }> = [];
  for (const row of rows) {
    try {
      const items = JSON.parse(row.items_json) as TaskItem[];
      if (Array.isArray(items)) {
        lists.push({ version: row.version, items, createdAt: row.created_at });
      }
    } catch {
      // 忽略脏数据
    }
  }
  return lists;
}

export function renameSession(id: string, title: string): void {
  getDb()
    .prepare(`UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ? AND ${ownerSql()}`)
    .run(title, Date.now(), id, ...ownerParams());
}

/** 输入草稿随输随存（渲染层防抖调用），切会话回来可恢复 */
export function setSessionDraft(id: string, draft: string): void {
  getDb()
    .prepare(`UPDATE chat_sessions SET draft = ?, updated_at = ? WHERE id = ? AND ${ownerSql()}`)
    .run(draft, Date.now(), id, ...ownerParams());
}

export function setSessionPinned(id: string, pinned: boolean): void {
  getDb()
    .prepare(`UPDATE chat_sessions SET pinned = ? WHERE id = ? AND ${ownerSql()}`)
    .run(pinned ? 1 : 0, id, ...ownerParams());
}

export function setSessionArchived(id: string, archived: boolean): void {
  getDb()
    .prepare(`UPDATE chat_sessions SET archived = ? WHERE id = ? AND ${ownerSql()}`)
    .run(archived ? 1 : 0, id, ...ownerParams());
}

export function deleteSession(id: string): void {
  getDb()
    .prepare(`DELETE FROM chat_sessions WHERE id = ? AND ${ownerSql()}`)
    .run(id, ...ownerParams());
}

/** 首条消息后把「新会话」改成消息摘要，作为侧栏标题 */
export function ensureSessionTitle(id: string, title: string): void {
  getDb()
    .prepare(
      `UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ? AND title = '新会话' AND ${ownerSql()}`,
    )
    .run(title, Date.now(), id, ...ownerParams());
}

export function appendMessage(sessionId: string, message: ChatMessage): void {
  // 归属校验：非本人会话拒绝落库（防其他账号向其注入消息）
  const owned = getDb()
    .prepare(`SELECT 1 FROM chat_sessions WHERE id = ? AND ${ownerSql()}`)
    .get(sessionId, ...ownerParams());
  if (!owned) {
    return;
  }
  // parts 并入 meta_json 持久化，避免改表结构
  const meta = encodeChatMessageMeta(message);
  // 任务快照与压缩摘要卡同 id 反复写入（摘要滚动更新）：冲突时覆盖；
  // 其余消息 INSERT OR IGNORE 防重复
  const metaKind = message.meta as { kind?: string; toolName?: string } | undefined;
  const upsert =
    (message.role === "tool" && metaKind?.kind === "tasks") || metaKind?.toolName === "contextCompact";
  const sql = upsert
    ? `INSERT INTO chat_messages (id, session_id, role, content, reasoning, reasoning_ms, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, id) DO UPDATE SET content = excluded.content, meta_json = excluded.meta_json, created_at = excluded.created_at`
    : `INSERT OR IGNORE INTO chat_messages (id, session_id, role, content, reasoning, reasoning_ms, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
  getDb()
    .prepare(sql)
    .run(
      message.id,
      sessionId,
      message.role,
      message.content,
      message.reasoning ?? null,
      message.reasoningMs ?? null,
      meta ? JSON.stringify(meta) : null,
      message.createdAt,
    );
  getDb().prepare("UPDATE chat_sessions SET updated_at = ? WHERE id = ?").run(Date.now(), sessionId);
}

/** Plan 返回后只校准对应用户消息的 Auto 选择，避免覆盖附件、技能和同轮其他元数据。 */
export function updateSessionAutoRoute(
  sessionId: string,
  messageId: string,
  route: { framework: string; collaborationEnabled: boolean; [key: string]: unknown },
): void {
  if (!isLocalFrameworkId(route.framework) || typeof route.collaborationEnabled !== "boolean") return;
  const updated = "json_set(meta_json, '$.autoRoute', json(?), '$.framework', ?)";
  const meta = route.framework === "vela" ? `json_remove(${updated}, '$.framework')` : updated;
  getDb().prepare(
    `UPDATE chat_messages SET meta_json = ${meta}
     WHERE session_id = ? AND id = ? AND role = 'user'
       AND json_type(CASE WHEN json_valid(meta_json) THEN meta_json END, '$.autoRoute') = 'object'
       AND EXISTS (SELECT 1 FROM chat_sessions WHERE id = chat_messages.session_id AND ${ownerSql()})`,
  ).run(JSON.stringify(route), route.framework, sessionId, messageId, ...ownerParams());
}

/** 编辑插入/重试分叉：删除该时刻起的消息（含边界），保留更早轮次 */
export function trimMessagesFrom(sessionId: string, fromCreatedAt: number): void {
  const owned = getDb()
    .prepare(`SELECT 1 FROM chat_sessions WHERE id = ? AND ${ownerSql()}`)
    .get(sessionId, ...ownerParams());
  if (!owned) {
    return;
  }
  getDb()
    .prepare("DELETE FROM chat_messages WHERE session_id = ? AND created_at >= ?")
    .run(sessionId, fromCreatedAt);
  getDb().prepare("UPDATE chat_sessions SET updated_at = ? WHERE id = ?").run(Date.now(), sessionId);
}

/**
 * 模型历史（跨轮 prompt 缓存命中用）：读取持久化的全量 ModelMessage 与
 * instructions 增量。无任何记录返回 null（调用方回落 ChatTurn 兜底）。
 * 脏 JSON 行丢弃，顺序按 seq 升序。
 */
export function loadSessionModelHistory(sessionId: string): PersistedModelHistory | null {
  const db = getDb();
  const rows = db
    .prepare("SELECT message_json FROM session_model_messages WHERE session_id = ? ORDER BY seq ASC")
    .all(sessionId) as Array<{ message_json: string }>;
  const messages: ModelMessage[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.message_json) as ModelMessage;
      // 结构校验：非 ModelMessage 形状的脏行丢弃，不让坏数据炸掉下一次请求
      if (parsed && typeof parsed.role === "string" && "content" in parsed) {
        messages.push(parsed);
      }
    } catch {
      // 忽略脏数据
    }
  }
  if (messages.length === 0) {
    return null;
  }
  const instructionsRow = db
    .prepare("SELECT instructions FROM session_model_instructions WHERE session_id = ?")
    .get(sessionId) as { instructions: string | null } | undefined;
  return {
    messages,
    instructions: instructionsRow?.instructions ?? null,
  };
}

/** 模型历史增量落库：seq 从当前最大值续排（与请求前缀同构的 append-only） */
export function appendSessionModelHistory(sessionId: string, messages: ModelMessage[]): void {
  if (messages.length === 0) {
    return;
  }
  const db = getDb();
  const insert = db.prepare(
    "INSERT INTO session_model_messages (session_id, seq, message_json) VALUES (?, ?, ?)",
  );
  const appendTx = db.transaction(() => {
    const { maxSeq } = db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM session_model_messages WHERE session_id = ?")
      .get(sessionId) as { maxSeq: number };
    let seq = maxSeq;
    for (const message of messages) {
      seq += 1;
      insert.run(sessionId, seq, JSON.stringify(message));
    }
  });
  appendTx();
}

/** 模型历史整体重写（压缩/裁剪后基线重建）：删旧行按新序列重灌，instructions 同步覆盖 */
export function rewriteSessionModelHistory(sessionId: string, history: PersistedModelHistory): void {
  const db = getDb();
  const insert = db.prepare(
    "INSERT INTO session_model_messages (session_id, seq, message_json) VALUES (?, ?, ?)",
  );
  const rewriteTx = db.transaction(() => {
    db.prepare("DELETE FROM session_model_messages WHERE session_id = ?").run(sessionId);
    let seq = 0;
    for (const message of history.messages) {
      seq += 1;
      insert.run(sessionId, seq, JSON.stringify(message));
    }
    db.prepare(
      `INSERT INTO session_model_instructions (session_id, instructions) VALUES (?, ?)
       ON CONFLICT(session_id) DO UPDATE SET instructions = excluded.instructions`,
    ).run(sessionId, history.instructions ?? null);
  });
  rewriteTx();
}

/**
 * 模型历史整体清除（编辑插入/重试分叉后模型历史与展示历史分叉，无法按时间对齐，
 * 直接清空回落 ChatTurn 兜底；清空后下一轮 run 重建基线）。删除会话走 FK 级联，不经此。
 */
export function clearSessionModelHistory(sessionId: string): void {
  const db = getDb();
  const clearTx = db.transaction(() => {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_framework_state'").get()) {
      // A remote ticket can still be running after a local transcript edit.
      db.prepare("DELETE FROM session_framework_state WHERE session_id = ? AND json_extract(scope, '$[0]') <> ?")
        .run(sessionId, "deepseek-superagent");
    }
    db.prepare("DELETE FROM session_model_messages WHERE session_id = ?").run(sessionId);
    db.prepare("DELETE FROM session_model_instructions WHERE session_id = ?").run(sessionId);
  });
  clearTx();
}
