import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Codex 模型目录有客户端版本门槛；无本地版本提示时使用此兼容基线。 */
export const CODEX_CLIENT_VERSION = "0.171.0";

function stableVersionParts(value: string): number[] | null {
  if (value.length > 32 || value.trim() !== value || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) {
    return null;
  }
  const parts = value.split(".").map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

/** 只采纳缓存的正式客户端版本提示，模型与账号权限仍以在线目录为准。 */
export async function resolveCodexClientVersion(): Promise<string> {
  try {
    const root = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
    const data: unknown = JSON.parse(await readFile(join(root, "models_cache.json"), "utf8"));
    if (!data || typeof data !== "object" || !("client_version" in data) || typeof data.client_version !== "string") {
      return CODEX_CLIENT_VERSION;
    }
    const version = data.client_version;
    const parts = stableVersionParts(version);
    if (!parts) return CODEX_CLIENT_VERSION;
    const baseline = CODEX_CLIENT_VERSION.split(".").map(Number);
    for (const [index, minimum] of baseline.entries()) {
      const part = parts[index];
      if (part === undefined) return CODEX_CLIENT_VERSION;
      if (part > minimum) return version;
      if (part < minimum) return CODEX_CLIENT_VERSION;
    }
  } catch {
    // 可选缓存缺失、不可读或正在被 CLI 重写时，仍可用内置版本在线刷新。
  }
  return CODEX_CLIENT_VERSION;
}
