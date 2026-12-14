import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { resolve, sep } from "node:path";

import type { WorkIntegrationMemoryEntry, WorkIntegrationMemoryInput, WorkMemorySaveResult } from "@vela/shared";
import { MAX_WORK_MEMORY_ENTRIES } from "@vela/shared";

import { getDb } from "../model-db-connection";

/**
 * 飞书集成记忆：项目名 / 别名 / 工作目录 / 当前版本，按飞书账号隔离。
 * 存本机 SQLite（与 wi_items 同一套存储，不新建第二套），不进设置文件、不云同步，
 * 也不把记忆内容发给任何外部服务。
 *
 * 用途只有两个：自动推进时选目录（唯一命中才采用），以及把 currentVersion
 * 作为推进会话的上下文提示。绝不自动切分支、不改 git。
 */

const MAX_PROJECT_NAME = 80;
const MAX_ALIAS = 80;
const MAX_ALIASES = 20;
const MAX_VERSION = 80;

/**
 * 建表不做模块级缓存：调用频率低（用户操作记忆时才触发），
 * 而缓存会让测试/换库场景漏建表，收益不值这个风险。
 */
export function ensureWorkMemoryTable(): void {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS wi_memory (
      id TEXT PRIMARY KEY,
      owner_open_id TEXT NOT NULL,
      project_name TEXT NOT NULL,
      aliases TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      current_version TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wi_memory_owner ON wi_memory(owner_open_id, updated_at DESC);
  `);
}

interface MemoryRow {
  id: string;
  project_name: string;
  aliases: string;
  workspace_path: string;
  current_version: string | null;
  enabled: number;
}

function toEntry(row: MemoryRow): WorkIntegrationMemoryEntry {
  let aliases: string[] = [];
  try {
    const parsed = JSON.parse(row.aliases) as unknown;
    if (Array.isArray(parsed)) {
      aliases = parsed.filter((value): value is string => typeof value === "string");
    }
  } catch {
    aliases = [];
  }
  return {
    id: row.id,
    projectName: row.project_name,
    aliases,
    workspacePath: row.workspace_path,
    currentVersion: row.current_version,
    enabled: row.enabled === 1,
  };
}

export function listMemory(ownerOpenId: string): WorkIntegrationMemoryEntry[] {
  ensureWorkMemoryTable();
  const rows = getDb()
    .prepare("SELECT * FROM wi_memory WHERE owner_open_id = ? ORDER BY updated_at DESC")
    .all(ownerOpenId) as MemoryRow[];
  return rows.map(toEntry);
}

/** 只返回启用项；推进匹配用 */
export function listEnabledMemory(ownerOpenId: string): WorkIntegrationMemoryEntry[] {
  return listMemory(ownerOpenId).filter((entry) => entry.enabled);
}

/**
 * 别名归一化：小写、去空白与常见中英文标点。
 * 「Aptiv BI 大屏」「aptiv-bi 大屏。」视为同一个别名。
 */
export function normalizeProjectKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\u3000]+/g, "")
    .replace(/[，。、；：！？,.;:!?"'“”’()（）[\]【】<>《》\-_/\\]/g, "");
}

export type ProjectMemoryMatch =
  | { kind: "unique"; entry: WorkIntegrationMemoryEntry }
  | { kind: "ambiguous"; entries: WorkIntegrationMemoryEntry[] }
  | { kind: "none" };

/**
 * 目录提示 → 记忆条目：只有唯一命中才采用；多命中/无命中都不猜。
 * 命中范围 = projectName + aliases（enabled 条目）。
 */
export function matchProjectMemory(
  entries: WorkIntegrationMemoryEntry[],
  projectHint: string | null,
): ProjectMemoryMatch {
  const key = projectHint ? normalizeProjectKey(projectHint) : "";
  if (!key) {
    return { kind: "none" };
  }
  const hits = entries.filter((entry) => {
    if (!entry.enabled) {
      return false;
    }
    const keys = [entry.projectName, ...entry.aliases].map(normalizeProjectKey);
    return keys.includes(key);
  });
  if (!hits.length) {
    return { kind: "none" };
  }
  if (hits.length > 1) {
    return { kind: "ambiguous", entries: hits };
  }
  return { kind: "unique", entry: hits[0]! };
}

/**
 * 目录是否落在授权根目录之内（含相等）。
 * 用 resolve 后的路径比较，避免 `..` 绕过；根目录为空一律不授权。
 */
export function isWithinRoot(path: string, root: string | null): boolean {
  if (!root) {
    return false;
  }
  const target = resolve(path);
  const base = resolve(root);
  return target === base || target.startsWith(`${base}${sep}`);
}

function sanitizeAliases(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") {
      continue;
    }
    const alias = value.trim().slice(0, MAX_ALIAS);
    if (!alias) {
      continue;
    }
    const key = normalizeProjectKey(alias);
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(alias);
    if (out.length >= MAX_ALIASES) {
      break;
    }
  }
  return out;
}

/** 目录存在性判断（记忆保存与目录 token 解析共用） */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 新增/更新一条记忆。
 * 校验：项目名必填；workspacePath 必须是**已存在的目录**（不写入不存在的路径）；
 * 「是否在授权目录内」由 advance 侧再判一次（这里只保证路径真实存在）。
 */
export function saveMemory(
  ownerOpenId: string,
  input: WorkIntegrationMemoryInput,
): WorkMemorySaveResult {
  ensureWorkMemoryTable();
  const projectName = typeof input.projectName === "string" ? input.projectName.trim() : "";
  if (!projectName || projectName.length > MAX_PROJECT_NAME) {
    return { ok: false, error: "invalid_input" };
  }
  const rawPath = typeof input.workspacePath === "string" ? input.workspacePath.trim() : "";
  if (!rawPath) {
    return { ok: false, error: "invalid_input" };
  }
  const workspacePath = resolve(rawPath);
  if (!isDirectory(workspacePath)) {
    return { ok: false, error: "invalid_path" };
  }
  const version =
    typeof input.currentVersion === "string" && input.currentVersion.trim()
      ? input.currentVersion.trim().slice(0, MAX_VERSION)
      : null;
  const enabled = input.enabled !== false;
  const aliases = sanitizeAliases(input.aliases);
  const db = getDb();
  const now = Date.now();

  const existingId =
    typeof input.id === "string" && input.id
      ? ((
          db
            .prepare("SELECT id FROM wi_memory WHERE id = ? AND owner_open_id = ?")
            .get(input.id, ownerOpenId) as { id: string } | undefined
        )?.id ?? null)
      : null;
  if (input.id && !existingId) {
    return { ok: false, error: "invalid_input" };
  }

  if (existingId) {
    db.prepare(
      `UPDATE wi_memory SET project_name = ?, aliases = ?, workspace_path = ?,
         current_version = ?, enabled = ?, updated_at = ?
       WHERE id = ? AND owner_open_id = ?`,
    ).run(
      projectName,
      JSON.stringify(aliases),
      workspacePath,
      version,
      enabled ? 1 : 0,
      now,
      existingId,
      ownerOpenId,
    );
    const row = db.prepare("SELECT * FROM wi_memory WHERE id = ?").get(existingId) as MemoryRow;
    return { ok: true, entry: toEntry(row) };
  }

  const count = (
    db.prepare("SELECT COUNT(*) AS n FROM wi_memory WHERE owner_open_id = ?").get(ownerOpenId) as {
      n: number;
    }
  ).n;
  if (count >= MAX_WORK_MEMORY_ENTRIES) {
    return { ok: false, error: "limit" };
  }
  const id = randomUUID();
  db.prepare(
    `INSERT INTO wi_memory (id, owner_open_id, project_name, aliases, workspace_path,
       current_version, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    ownerOpenId,
    projectName,
    JSON.stringify(aliases),
    workspacePath,
    version,
    enabled ? 1 : 0,
    now,
    now,
  );
  const row = db.prepare("SELECT * FROM wi_memory WHERE id = ?").get(id) as MemoryRow;
  return { ok: true, entry: toEntry(row) };
}

/** 删除一条记忆；他人条目与不存在的 id 都返回 false */
export function removeMemory(ownerOpenId: string, id: string): boolean {
  ensureWorkMemoryTable();
  if (typeof id !== "string" || !id) {
    return false;
  }
  const result = getDb()
    .prepare("DELETE FROM wi_memory WHERE id = ? AND owner_open_id = ?")
    .run(id, ownerOpenId);
  return result.changes > 0;
}

/** 兼容旧测试调用：建表不再缓存，无需重置 */
export function resetWorkMemoryTableForTest(): void {
  // no-op
}
