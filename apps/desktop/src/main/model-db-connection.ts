import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";

import Database from "better-sqlite3";
import { app } from "electron";

import { zenRoot } from "./zen-dir";

let db: Database.Database | null = null;

/** better-sqlite3 报库文件损坏的错误码（SqliteError.code） */
const CORRUPT_CODES = new Set(["SQLITE_CORRUPT", "SQLITE_NOTADB"]);

function isCorruptError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return (
    (typeof code === "string" && CORRUPT_CODES.has(code)) ||
    error.message.includes("malformed") ||
    error.message.includes("not a database")
  );
}

/**
 * SQLite 全部落在 ~/.zen/db（ADR-004 用户域）；应用更新/重装不丢数据。
 * 旧版本曾存在 userData/db/zen.sqlite（含 -wal/-shm），首次打开时整体搬迁过来。
 */
function dbPath(): string {
  const dir = join(zenRoot(), "db");
  mkdirSync(dir, { recursive: true });
  const target = join(dir, "zen.sqlite");
  const legacyDir = join(app.getPath("userData"), "db");
  const legacy = join(legacyDir, "zen.sqlite");
  if (existsSync(legacy) && !existsSync(target)) {
    try {
      // WAL 未合并时数据在 -wal 里，三件套一起搬才不丢
      renameSync(legacy, target);
      for (const suffix of ["-wal", "-shm"]) {
        const part = join(legacyDir, `zen.sqlite${suffix}`);
        if (existsSync(part)) {
          renameSync(part, join(dir, `zen.sqlite${suffix}`));
        }
      }
    } catch {
      // 搬迁失败（跨盘/占用）时保留旧库继续用旧文件，不阻塞启动
      return legacy;
    }
  }
  return target;
}

function migrate(conn: Database.Database) {
  conn.exec(`
    CREATE TABLE IF NOT EXISTS model_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL,
      base_url TEXT NOT NULL,
      api_key_enc TEXT NOT NULL,
      api_key_mask TEXT NOT NULL DEFAULT '',
      user_agent TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS provider_models (
      provider_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      custom INTEGER NOT NULL DEFAULT 0,
      capabilities_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (provider_id, id),
      FOREIGN KEY (provider_id) REFERENCES model_providers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS model_selection (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      provider_id TEXT,
      model_id TEXT
    );

    CREATE TABLE IF NOT EXISTS provider_model_usage (
      provider_id TEXT NOT NULL,
      account_key TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL,
      local_day TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_input_tokens INTEGER NOT NULL DEFAULT 0,
      usage_events INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (provider_id, account_key, model_id, local_day),
      FOREIGN KEY (provider_id) REFERENCES model_providers(id) ON DELETE CASCADE
    );

    -- 用量明细账（只追加）：供应商聚合表之外保留可追溯的单次记录，
    -- 关联会话；不设外键，供应商/模型被删也保留历史（账本用于复盘，不做级联清理）。
    CREATE TABLE IF NOT EXISTS usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      local_day TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      account_key TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL,
      session_id TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'api',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_input_tokens INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS usage_events_lookup
      ON usage_events (local_day, provider_id, model_id);

    CREATE TABLE IF NOT EXISTS catalog_models (
      model_key TEXT PRIMARY KEY,
      vendor TEXT NOT NULL,
      vendor_label TEXT NOT NULL,
      model_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      capabilities_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT,
      kind TEXT NOT NULL DEFAULT 'workspace',
      pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS session_worktrees (
      session_id TEXT PRIMARY KEY,
      project_path TEXT NOT NULL,
      repo_path TEXT NOT NULL,
      worktree_path TEXT NOT NULL UNIQUE,
      branch TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      reasoning TEXT,
      reasoning_ms INTEGER,
      meta_json TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, id),
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
    );

    -- SQLite 普通索引末尾隐含 rowid，同一毫秒的消息仍按插入顺序返回。
    CREATE INDEX IF NOT EXISTS chat_messages_session_created
      ON chat_messages(session_id, created_at);

    CREATE TABLE IF NOT EXISTS session_task_lists (
      session_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      items_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, version),
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS session_goal_runtime (
      session_id TEXT PRIMARY KEY,
      goal_text TEXT NOT NULL,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS session_model_messages (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      message_json TEXT NOT NULL,
      PRIMARY KEY (session_id, seq),
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS session_model_instructions (
      session_id TEXT NOT NULL PRIMARY KEY,
      instructions TEXT,
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS workflow_definitions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      current_version INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      owner_session_id TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS workflow_versions (
      workflow_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (workflow_id, version),
      FOREIGN KEY (workflow_id) REFERENCES workflow_definitions(id)
    );
    CREATE TABLE IF NOT EXISTS workflow_runs (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (workflow_id, version) REFERENCES workflow_versions(workflow_id, version),
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id)
    );
    CREATE TABLE IF NOT EXISTS workflow_journal (
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      step INTEGER NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('before', 'after', 'transition')),
      key TEXT,
      event_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (run_id, seq),
      UNIQUE (run_id, step, type),
      UNIQUE (key, type),
      FOREIGN KEY (run_id) REFERENCES workflow_runs(id)
    );
    CREATE TABLE IF NOT EXISTS workflow_outputs (
      key TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      output TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (run_id) REFERENCES workflow_runs(id)
    );
  `);

  const workflowCols = conn.prepare(`PRAGMA table_info(workflow_definitions)`).all() as Array<{ name: string }>;
  if (!workflowCols.some((col) => col.name === "owner_session_id")) {
    // Legacy definitions have no proven owner: leave them inaccessible rather than exposing them to another user.
    conn.exec(`ALTER TABLE workflow_definitions ADD COLUMN owner_session_id TEXT NOT NULL DEFAULT ''`);
  }

  // 早期本机用量只有供应商维度；旧数据留在空账号键，OAuth 账号不会误读它。
  const usageCols = conn.prepare(`PRAGMA table_info(provider_model_usage)`).all() as Array<{ name: string }>;
  if (!usageCols.some((col) => col.name === "account_key")) {
    conn.transaction(() => {
      conn.exec(`
        CREATE TABLE provider_model_usage_new (
          provider_id TEXT NOT NULL,
          account_key TEXT NOT NULL DEFAULT '',
          model_id TEXT NOT NULL,
          local_day TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cached_input_tokens INTEGER NOT NULL DEFAULT 0,
          usage_events INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (provider_id, account_key, model_id, local_day),
          FOREIGN KEY (provider_id) REFERENCES model_providers(id) ON DELETE CASCADE
        );
        INSERT INTO provider_model_usage_new
          (provider_id, account_key, model_id, local_day, input_tokens, output_tokens,
           cached_input_tokens, usage_events, updated_at)
        SELECT provider_id, '', model_id, local_day, input_tokens, output_tokens,
          cached_input_tokens, usage_events, updated_at
        FROM provider_model_usage;
        DROP TABLE provider_model_usage;
        ALTER TABLE provider_model_usage_new RENAME TO provider_model_usage;
      `);
    })();
  }

  // 公共区：内置工作区，不绑定目录，不可删除
  conn
    .prepare(
      `INSERT OR IGNORE INTO workspaces (id, name, path, kind, archived, created_at)
       VALUES ('common', '公共区', NULL, 'common', 0, ?)`,
    )
    .run(Date.now());

  const providerCols = conn.prepare(`PRAGMA table_info(model_providers)`).all() as Array<{
    name: string;
  }>;
  if (!providerCols.some((col) => col.name === "api_key_mask")) {
    conn.exec(`ALTER TABLE model_providers ADD COLUMN api_key_mask TEXT NOT NULL DEFAULT ''`);
  }
  if (!providerCols.some((col) => col.name === "user_agent")) {
    conn.exec(`ALTER TABLE model_providers ADD COLUMN user_agent TEXT`);
  }
  if (!providerCols.some((col) => col.name === "enabled")) {
    conn.exec(`ALTER TABLE model_providers ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1`);
  }
  // ChatGPT OAuth：认证模式 + 加密令牌（aes:v1）+ 落库时间
  if (!providerCols.some((col) => col.name === "auth_mode")) {
    conn.exec(`ALTER TABLE model_providers ADD COLUMN auth_mode TEXT`);
  }
  if (!providerCols.some((col) => col.name === "oauth_enc")) {
    conn.exec(`ALTER TABLE model_providers ADD COLUMN oauth_enc TEXT`);
  }
  if (!providerCols.some((col) => col.name === "oauth_updated_at")) {
    conn.exec(`ALTER TABLE model_providers ADD COLUMN oauth_updated_at INTEGER`);
  }

  const modelCols = conn.prepare(`PRAGMA table_info(provider_models)`).all() as Array<{
    name: string;
  }>;
  if (!modelCols.some((col) => col.name === "enabled")) {
    conn.exec(`ALTER TABLE provider_models ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1`);
  }
  if (!modelCols.some((col) => col.name === "custom")) {
    conn.exec(`ALTER TABLE provider_models ADD COLUMN custom INTEGER NOT NULL DEFAULT 0`);
  }

  // 目录发布日期（models.dev release_date）：列表按最新发布排序；旧库补列，空值排最后
  const catalogCols = conn.prepare(`PRAGMA table_info(catalog_models)`).all() as Array<{
    name: string;
  }>;
  if (!catalogCols.some((col) => col.name === "release_date")) {
    conn.exec(`ALTER TABLE catalog_models ADD COLUMN release_date TEXT`);
  }

  const workspaceCols = conn.prepare(`PRAGMA table_info(workspaces)`).all() as Array<{
    name: string;
  }>;
  if (!workspaceCols.some((col) => col.name === "pinned")) {
    conn.exec(`ALTER TABLE workspaces ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`);
  }

  const sessionCols = conn.prepare(`PRAGMA table_info(chat_sessions)`).all() as Array<{
    name: string;
  }>;
  if (sessionCols.length) {
    if (!sessionCols.some((col) => col.name === "draft")) {
      conn.exec(`ALTER TABLE chat_sessions ADD COLUMN draft TEXT NOT NULL DEFAULT ''`);
    }
    if (!sessionCols.some((col) => col.name === "pinned")) {
      conn.exec(`ALTER TABLE chat_sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`);
    }
    if (!sessionCols.some((col) => col.name === "archived")) {
      conn.exec(`ALTER TABLE chat_sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`);
    }
    // 会话归属：GitHub 登录账号（login）；'' = 无主（未登录创建/历史数据）
    if (!sessionCols.some((col) => col.name === "user_id")) {
      conn.exec(`ALTER TABLE chat_sessions ADD COLUMN user_id TEXT NOT NULL DEFAULT ''`);
    }
    // 会话级模型覆盖：独立于全局 model_selection，切会话时各自恢复
    if (!sessionCols.some((col) => col.name === "model_provider_id")) {
      conn.exec(`ALTER TABLE chat_sessions ADD COLUMN model_provider_id TEXT`);
    }
    if (!sessionCols.some((col) => col.name === "model_id")) {
      conn.exec(`ALTER TABLE chat_sessions ADD COLUMN model_id TEXT`);
    }
    // Plan / Act 独立模型；旧会话留空即沿用现有自动路由/默认模型
    for (const column of ["plan_model_provider_id", "plan_model_id", "act_model_provider_id", "act_model_id"]) {
      if (!sessionCols.some((col) => col.name === column)) {
        conn.exec(`ALTER TABLE chat_sessions ADD COLUMN ${column} TEXT`);
      }
    }
    // P/A 双模型开关：缺省 0（单模型），旧会话阶段模型配置保留但不生效
    if (!sessionCols.some((col) => col.name === "pair_mode")) {
      conn.exec(`ALTER TABLE chat_sessions ADD COLUMN pair_mode INTEGER NOT NULL DEFAULT 0`);
    }
    // 会话模式（interactive/plan/autopilot）：缺省 interactive，旧数据向后兼容
    if (!sessionCols.some((col) => col.name === "mode")) {
      conn.exec(
        `ALTER TABLE chat_sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'interactive'`,
      );
    }
    // 会话目标（Goals 目标模式）：文本 + 状态 + token 预算（JSON）；NULL = 未设定
    if (!sessionCols.some((col) => col.name === "goal_json")) {
      conn.exec(`ALTER TABLE chat_sessions ADD COLUMN goal_json TEXT`);
    }
    if (!sessionCols.some((col) => col.name === "agent_framework")) {
      conn.exec("ALTER TABLE chat_sessions ADD COLUMN agent_framework TEXT");
    }
    conn.exec(`CREATE TABLE IF NOT EXISTS session_framework_state (
      session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      scope TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(session_id, scope)
    )`);
    // 会话底座：'claude'/'codex' = 外部 CLI；NULL = 走 API 模型（旧会话默认，行为不变）
    if (!sessionCols.some((col) => col.name === "runtime_cli")) {
      conn.exec(`ALTER TABLE chat_sessions ADD COLUMN runtime_cli TEXT`);
    }
  }
}

/** 损坏库改名留档（zen.sqlite.corrupt-<时间戳>），供事后 sqlite3 .recover 手工抢救 */
function quarantineCorruptDb(target: string): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  renameSync(target, `${target}.corrupt-${stamp}`);
  for (const suffix of ["-wal", "-shm"]) {
    const part = `${target}${suffix}`;
    if (existsSync(part)) {
      renameSync(part, `${part}.corrupt-${stamp}`);
    }
  }
}

/** 打开并完成建表/迁移；打开成功但中途失败时先关连接再抛出 */
function openAndMigrate(path: string): Database.Database {
  const conn = new Database(path);
  try {
    conn.pragma("journal_mode = WAL");
    conn.pragma("foreign_keys = ON");
    migrate(conn);
  } catch (error) {
    conn.close();
    throw error;
  }
  return conn;
}

export function getDb(): Database.Database {
  if (db) {
    return db;
  }
  const target = dbPath();
  try {
    db = openAndMigrate(target);
  } catch (error) {
    // 库文件损坏（进程强杀/磁盘满等）时不能让启动静默中断：
    // 隔离损坏文件留档，重建空库继续；非损坏错误原样抛出。
    if (!isCorruptError(error)) {
      throw error;
    }
    quarantineCorruptDb(target);
    console.warn(`[zen] SQLite 库损坏，已隔离并重建空库: ${target}`, error);
    db = openAndMigrate(target);
  }
  return db;
}
