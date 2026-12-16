import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

import { decryptSecret, encryptSecret } from "../secret";
import { zenRoot } from "../zen-dir";

import type { StoredPasswordEntry } from "@vela/shared";

import type { ParsedPasswordRow } from "./import";

/**
 * 旧版无工作区的密码库只归公共区。各工作区使用独立文件，不扫描或复制旧条目。
 *
 * 来自用户手动导入的浏览器 CSV（Chrome/Edge 导出格式）。密码一律用 aes:v1 加密存盘，
 * 明文只在「复制密码」时按条解密返回，列表接口不带明文；文件权限 0600。
 */

interface StoredRow {
  id: string;
  /** 站点 origin（协议 + 主机 + 端口），用于按站点归组 */
  origin: string;
  /** 显示名：导入时 CSV 的 name，缺省取主机名 */
  title: string;
  username: string;
  /** aes:v1 密文 */
  passwordEnc: string;
  createdAt: number;
}

interface StoreFile {
  version: 1;
  entries: StoredRow[];
}

function storePath(scope: string): string {
  if (scope === "common") return join(zenRoot(), "browser-passwords.json");
  const key = createHash("sha256").update(scope).digest("hex");
  return join(zenRoot(), "browser-passwords", `${key}.json`);
}

function readStore(scope: string): StoreFile {
  const file = storePath(scope);
  if (!existsSync(file)) {
    return { version: 1, entries: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<StoreFile>;
    return {
      version: 1,
      entries: Array.isArray(parsed.entries) ? (parsed.entries as StoredRow[]) : [],
    };
  } catch {
    // 文件损坏按空库处理，不阻断导入
    return { version: 1, entries: [] };
  }
}

function writeStore(scope: string, data: StoreFile): void {
  writePrivateFile(storePath(scope), data);
}

function writePrivateFile(file: string, data: StoreFile | boolean): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(temp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows 无 POSIX 权限位，忽略
  }
}

/** 站点 origin：解析失败（非 http(s) 等）返回空串，导入时跳过 */
export function originFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "";
  }
}

function toEntry(row: StoredRow): StoredPasswordEntry {
  return {
    id: row.id,
    origin: row.origin,
    title: row.title,
    username: row.username,
    createdAt: row.createdAt,
  };
}

/** 列表（不含明文密码），最新导入在前 */
export function listStoredPasswords(scope = "common"): StoredPasswordEntry[] {
  return readStore(scope).entries.map(toEntry).sort((a, b) => b.createdAt - a.createdAt);
}

/** 浏览器提交表单后捕获到的凭据：只接受 HTTPS，同 origin + 用户名覆盖 */
export async function saveCapturedPassword(input: {
  url: string;
  username: string;
  password: string;
}, scope = "common"): Promise<"saved" | "insecure" | "empty" | "exists"> {
  const origin = originFromUrl(input.url);
  const username = input.username.trim();
  if (!origin.startsWith("https://") || !input.password) {
    return !origin.startsWith("https://") ? "insecure" : "empty";
  }
  const store = readStore(scope);
  const existing = store.entries.find(
    (entry) => entry.origin === origin && entry.username === username,
  );
  if (existing) {
    try {
      if ((await decryptSecret(existing.passwordEnc)) === input.password) {
        return "exists";
      }
    } catch {
      // 解密失败按「密码已变」处理，直接覆盖
    }
  }
  const host = new URL(input.url).host;
  await upsertPasswords([
    { url: input.url, name: existing?.title || host, username, password: input.password },
  ], scope);
  return "saved";
}

/**
 * 批量写入导入结果：同 origin + username 视为同一条（覆盖密码），其余新增。
 * 返回导入条数与被跳过的条数（URL 无法解析或字段缺失）。
 */
export async function upsertPasswords(
  rows: ParsedPasswordRow[],
  scope = "common",
): Promise<{ imported: number; skipped: number }> {
  const prepared: Array<Pick<StoredRow, "origin" | "username" | "title" | "passwordEnc">> = [];
  let imported = 0;
  let skipped = 0;
  const createdAt = Date.now();
  for (const row of rows) {
    const origin = originFromUrl(row.url);
    if (!origin || (!row.username && !row.password)) {
      skipped += 1;
      continue;
    }
    const passwordEnc = await encryptSecret(row.password);
    prepared.push({ origin, username: row.username, title: row.name, passwordEnc });
  }

  // 所有异步加密完成后再同步读、合并、原子写，避免并发导入覆盖较早已提交的更改。
  const store = readStore(scope);
  const index = new Map(store.entries.map((entry) => [`${entry.origin}|${entry.username}`, entry]));
  for (const { origin, username, title, passwordEnc } of prepared) {
    const key = `${origin}|${username}`;
    const existing = index.get(key);
    if (existing) {
      existing.passwordEnc = passwordEnc;
      existing.title = title || existing.title;
      imported += 1;
      continue;
    }
    const entry: StoredRow = {
      id: randomUUID(),
      origin,
      title: title || origin.replace(/^https?:\/\//, ""),
      username,
      passwordEnc,
      createdAt,
    };
    store.entries.push(entry);
    index.set(key, entry);
    imported += 1;
  }
  if (imported) {
    writeStore(scope, store);
  }
  return { imported, skipped };
}

/** 取单条明文密码（复制按钮触发）；id 不存在或解密失败返回 null */
export async function revealPassword(id: string, scope = "common"): Promise<string | null> {
  const row = readStore(scope).entries.find((entry) => entry.id === id);
  if (!row) {
    return null;
  }
  try {
    return await decryptSecret(row.passwordEnc);
  } catch {
    return null;
  }
}

/** 删除单条 */
export function removePassword(id: string, scope = "common"): boolean {
  const store = readStore(scope);
  const next = store.entries.filter((entry) => entry.id !== id);
  if (next.length === store.entries.length) {
    return false;
  }
  writeStore(scope, { ...store, entries: next });
  return true;
}

/** 清空密码库 */
export function clearPasswords(scope = "common"): void {
  writeStore(scope, { version: 1, entries: [] });
}

/** 偏好单独存放，不必为了应用启动或缩放调整读取密码库。无法读取偏好时禁用自动填充。 */
export function autofillPreference(scope: string, fallback: boolean): boolean {
  const file = storePath(scope) + ".autofill";
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8")) === true;
  } catch {
    return false;
  }
}

export function setAutofillPreference(scope: string, enabled: boolean): void {
  writePrivateFile(storePath(scope) + ".autofill", enabled);
}
