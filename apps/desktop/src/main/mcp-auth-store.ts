import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { refreshAccessToken } from "@vela/mcp-client";
import type { McpOAuthRegistration, McpOAuthTokens } from "@vela/mcp-client";

import { decryptSecret, encryptSecret } from "./secret";
import { zenRoot } from "./zen-dir";

/**
 * MCP OAuth 凭据存储（~/.zen/mcp-auth.json）：access/refresh token 与 clientSecret 一律密文（aes:v1）。
 * 该文件含密钥，只允许本模块读写；config-sync 仅同步 zen-config.json / mcp.json，
 * 不读取此文件 —— 严禁把 mcp-auth.json 加入云同步或任何导出。
 */

interface EncryptedTokens {
  accessTokenEnc: string;
  refreshTokenEnc?: string;
  expiresAt?: number;
  scope?: string;
}

interface StoredRegistration {
  clientId: string;
  clientSecretEnc?: string;
  tokenEndpoint: string;
  resource?: string;
}

interface StoredAuthEntry {
  tokensEnc: EncryptedTokens;
  registration: StoredRegistration;
}

type McpAuthFile = Record<string, StoredAuthEntry>;

/** 提前 1 分钟视为过期，避免把将死的 token 注入 header 后请求途中失效 */
const TOKEN_REFRESH_MARGIN_MS = 60_000;
let authWrites = Promise.resolve();
const tokenLookups = new Map<string, { forced: boolean; promise: Promise<string | null> }>();

function mcpAuthFile(): string {
  return join(zenRoot(), "mcp-auth.json");
}

async function readAuthFile(): Promise<McpAuthFile> {
  try {
    const parsed: unknown = JSON.parse(await readFile(mcpAuthFile(), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as McpAuthFile;
  } catch {
    return {};
  }
}

async function writeAuthFile(data: McpAuthFile): Promise<void> {
  const file = mcpAuthFile();
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
}

/** Multiple OAuth completions/refreshes must merge against the latest file. */
function updateAuthFile(change: (data: McpAuthFile) => boolean): Promise<void> {
  const operation = authWrites.then(async () => {
    const data = await readAuthFile();
    if (change(data)) await writeAuthFile(data);
  });
  authWrites = operation.catch(() => undefined);
  return operation;
}

/** 读回解密后的凭据（save 的对称操作）；条目缺失、字段不全或密文损坏返回 null */
export async function readMcpAuthEntry(
  serverId: string,
): Promise<{ tokens: McpOAuthTokens; registration: McpOAuthRegistration } | null> {
  await authWrites;
  const entry = (await readAuthFile())[serverId];
  if (!entry?.tokensEnc?.accessTokenEnc || !entry.registration?.clientId || !entry.registration?.tokenEndpoint) {
    return null;
  }
  try {
    const tokens: McpOAuthTokens = { accessToken: await decryptSecret(entry.tokensEnc.accessTokenEnc) };
    if (entry.tokensEnc.refreshTokenEnc) {
      tokens.refreshToken = await decryptSecret(entry.tokensEnc.refreshTokenEnc);
    }
    if (entry.tokensEnc.expiresAt !== undefined) {
      tokens.expiresAt = entry.tokensEnc.expiresAt;
    }
    if (entry.tokensEnc.scope !== undefined) tokens.scope = entry.tokensEnc.scope;
    const registration: McpOAuthRegistration = {
      clientId: entry.registration.clientId,
      tokenEndpoint: entry.registration.tokenEndpoint,
    };
    if (entry.registration.clientSecretEnc) {
      registration.clientSecret = await decryptSecret(entry.registration.clientSecretEnc);
    }
    if (entry.registration.resource) {
      registration.resource = entry.registration.resource;
    }
    return { tokens, registration };
  } catch {
    return null;
  }
}

export async function saveMcpAuthEntry(
  serverId: string,
  tokens: McpOAuthTokens,
  registration: McpOAuthRegistration,
): Promise<void> {
  await persistMcpAuthEntry(serverId, tokens, registration);
}

async function persistMcpAuthEntry(
  serverId: string,
  tokens: McpOAuthTokens,
  registration: McpOAuthRegistration,
  expectedEntry?: string,
): Promise<boolean> {
  const tokensEnc: EncryptedTokens = { accessTokenEnc: await encryptSecret(tokens.accessToken) };
  if (tokens.refreshToken) {
    tokensEnc.refreshTokenEnc = await encryptSecret(tokens.refreshToken);
  }
  if (tokens.expiresAt !== undefined) {
    tokensEnc.expiresAt = tokens.expiresAt;
  }
  if (tokens.scope !== undefined) tokensEnc.scope = tokens.scope;
  const registrationStored: StoredRegistration = {
    clientId: registration.clientId,
    tokenEndpoint: registration.tokenEndpoint,
  };
  if (registration.clientSecret) {
    registrationStored.clientSecretEnc = await encryptSecret(registration.clientSecret);
  }
  if (registration.resource) {
    registrationStored.resource = registration.resource;
  }
  let saved = false;
  await updateAuthFile(data => {
    if (expectedEntry !== undefined && JSON.stringify(data[serverId] ?? null) !== expectedEntry) return false;
    data[serverId] = { tokensEnc, registration: registrationStored };
    saved = true;
    return true;
  });
  return saved;
}

export async function clearMcpAuthEntry(serverId: string): Promise<void> {
  await updateAuthFile(data => {
    if (!data[serverId]) return false;
    delete data[serverId];
    return true;
  });
}

/** 删除 ids 之外的凭据；服务被移除后调用，避免 ~/.zen/mcp-auth.json 残留孤儿密文 */
export async function clearMcpAuthExcept(ids: string[]): Promise<void> {
  const keep = new Set(ids);
  await updateAuthFile(data => {
    const stale = Object.keys(data).filter((id) => !keep.has(id));
    for (const id of stale) delete data[id];
    return stale.length > 0;
  });
}

/** 可用的 access token：未过期直接返回；过期则用 refresh token 续期并回写；任何失败返回 null 不抛 */
export function getValidAccessToken(serverId: string, options: { forceRefresh?: boolean } = {}): Promise<string | null> {
  const existing = tokenLookups.get(serverId);
  if (existing) {
    if (options.forceRefresh && !existing.forced) {
      return existing.promise.then(() => getValidAccessToken(serverId, options));
    }
    return existing.promise;
  }
  const promise = resolveAccessToken(serverId, options.forceRefresh === true).finally(() => {
    if (tokenLookups.get(serverId)?.promise === promise) tokenLookups.delete(serverId);
  });
  tokenLookups.set(serverId, { forced: options.forceRefresh === true, promise });
  return promise;
}

async function resolveAccessToken(serverId: string, forceRefresh: boolean): Promise<string | null> {
  await authWrites;
  const expectedEntry = JSON.stringify((await readAuthFile())[serverId] ?? null);
  const entry = await readMcpAuthEntry(serverId);
  if (!entry) {
    return null;
  }
  const { tokens, registration } = entry;
  const stillFresh = !tokens.expiresAt || tokens.expiresAt > Date.now() + TOKEN_REFRESH_MARGIN_MS;
  if (stillFresh && !forceRefresh) {
    return tokens.accessToken;
  }
  if (!tokens.refreshToken) {
    return null;
  }
  try {
    const received = await refreshAccessToken(registration, tokens.refreshToken);
    const refreshed = {
      ...received,
      refreshToken: received.refreshToken || tokens.refreshToken,
      scope: received.scope ?? tokens.scope,
    };
    const saved = await persistMcpAuthEntry(serverId, refreshed, registration, expectedEntry);
    // Removing/re-authorizing a server while renewal was in flight invalidates its old grant.
    if (!saved) return (await readMcpAuthEntry(serverId))?.tokens.accessToken ?? null;
    return refreshed.accessToken;
  } catch {
    return null;
  }
}
