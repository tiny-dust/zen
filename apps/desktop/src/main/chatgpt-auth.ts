import { createHash, randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import { AddressInfo } from "node:net";

import { shell } from "electron";

import { getDb } from "./model-db-connection";
import { decryptSecret, encryptSecret } from "./secret";
import { parseIdTokenClaims, verifyChatGptIdToken } from "./chatgpt-oauth-validation";

import { CODEX_API_BASE_URL, type ChatGptAuthStatus } from "@vela/shared";

export { CODEX_API_BASE_URL };

/**
 * ChatGPT / Codex 授权，两套客户端并存：
 * - zen：Zen 自己动态注册的客户端 + 本地回环自动回调（需要组织开通账号计划权限）；
 * - codex：Codex CLI 公共客户端 + 浏览器授权后手动粘贴回调地址（个人账号即可）。
 */

const OAUTH_ISSUER = "https://auth.openai.com";
const OAUTH_AUTHORIZE_URL = `${OAUTH_ISSUER}/api/accounts/authorize`;
const OAUTH_TOKEN_URL = `${OAUTH_ISSUER}/api/accounts/oauth/token`;
const OAUTH_RESOURCE = "https://api.openai.com/v1";
const OAUTH_SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const REGISTRATION_CLIENT_ID = "dynamic_agent_client";
const CALLBACK_PORT = 1455;

/**
 * Codex CLI 公共客户端：OpenAI 已为它放行个人 ChatGPT 账号，
 * 不需要组织（workspace）管理员开通权限。
 */
export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_AUTHORIZE_URL = `${OAUTH_ISSUER}/oauth/authorize`;
const CODEX_TOKEN_URL = `${OAUTH_ISSUER}/oauth/token`;
const CODEX_SCOPE = "openid profile email offline_access api.connectors.read api.connectors.invoke";
const CODEX_ORIGINATOR = "codex_cli_rs";
/** 授权链接生成后 10 分钟内可粘贴回调 */
const CODEX_PENDING_TTL_MS = 10 * 60_000;

/** access_token 到期前 5 分钟内触发刷新 */
const REFRESH_MARGIN_MS = 5 * 60_000;
/** 本地回调服务整体超时（浏览器一直不回来则放弃） */
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const OAUTH_FETCH_TIMEOUT_MS = 15_000;
const TERMINAL_REFRESH_ERRORS = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

export type ChatGptAuthProfile = "zen" | "codex";

interface ChatGptCredentials {
  accessToken: string;
  accountId?: string;
  profile: ChatGptAuthProfile;
}

interface StoredTokens {
  /** 授权出自哪个客户端：zen = Zen 自注册，codex = Codex CLI 公共客户端 */
  profile: ChatGptAuthProfile;
  clientId: string;
  subject: string;
  scopes: string[];
  hostId: string;
  accessToken: string;
  refreshToken: string;
  idToken: string;
  /** access_token 过期时间（ms epoch；由 expires_at claim 推出，未知为 0） */
  expiresAt: number;
  email?: string;
  accountId?: string;
  planType?: string;
}

interface OAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string | { code?: string };
  error_description?: string;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export { parseIdTokenClaims } from "./chatgpt-oauth-validation";

function scopesFrom(value: string | undefined): string[] {
  return value?.split(/\s+/).filter(Boolean) ?? [];
}

function profileOf(clientId: string, saved?: unknown): ChatGptAuthProfile {
  if (saved === "codex" || saved === "zen") return saved;
  return clientId === CODEX_CLIENT_ID ? "codex" : "zen";
}

/** 两套客户端的权限门槛不同：Zen 客户端要账号计划直用权限，Codex 客户端要 connectors 权限 */
function isAuthorized(profile: ChatGptAuthProfile, scopes: string[]): boolean {
  return profile === "codex"
    ? scopes.includes("api.connectors.invoke")
    : scopes.includes("chatgpt.tokens.use.direct");
}

function hostId(): string {
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS chatgpt_oauth_host (id INTEGER PRIMARY KEY CHECK (id = 1), host_id TEXT NOT NULL)`);
  const row = db.prepare("SELECT host_id FROM chatgpt_oauth_host WHERE id = 1").get() as { host_id: string } | undefined;
  if (row) return row.host_id;
  const generated = `urn:uuid:${randomUUID()}`;
  db.prepare("INSERT OR IGNORE INTO chatgpt_oauth_host (id, host_id) VALUES (1, ?)").run(generated);
  const saved = db.prepare("SELECT host_id FROM chatgpt_oauth_host WHERE id = 1").get() as { host_id: string };
  return saved.host_id;
}

// ---------- 令牌存取（model_providers 行） ----------

function readTokensRow(providerId: string): { authMode: string | null; oauthEnc: string | null } {
  const row = getDb()
    .prepare(`SELECT auth_mode AS authMode, oauth_enc AS oauthEnc FROM model_providers WHERE id = ?`)
    .get(providerId) as { authMode: string | null; oauthEnc: string | null } | undefined;
  return row ?? { authMode: null, oauthEnc: null };
}

async function saveTokens(providerId: string, tokens: StoredTokens, previous: string | null = null): Promise<boolean> {
  const enc = await encryptSecret(JSON.stringify(tokens));
  const result = getDb()
    .prepare(
      `UPDATE model_providers
       SET auth_mode = 'chatgpt-oauth', oauth_enc = ?, oauth_updated_at = ?, updated_at = ?
       WHERE id = ? AND (? IS NULL OR (auth_mode = 'chatgpt-oauth' AND oauth_enc = ?))`,
    )
    .run(enc, Date.now(), Date.now(), providerId, previous, previous);
  return result.changes > 0;
}

async function loadTokens(providerId: string, row = readTokensRow(providerId)): Promise<StoredTokens | null> {
  if (!row?.oauthEnc) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(await decryptSecret(row.oauthEnc));
    if (!parsed || typeof parsed !== "object") return null;
    const tokens = parsed as Partial<StoredTokens>;
    if (
      typeof tokens.clientId !== "string" || !tokens.clientId ||
      typeof tokens.subject !== "string" || !tokens.subject ||
      typeof tokens.hostId !== "string" || !tokens.hostId ||
      !Array.isArray(tokens.scopes)
    ) return null;
    return {
      profile: profileOf(tokens.clientId, tokens.profile),
      clientId: tokens.clientId,
      subject: tokens.subject,
      hostId: tokens.hostId,
      scopes: tokens.scopes.filter((scope): scope is string => typeof scope === "string"),
      accessToken: typeof tokens.accessToken === "string" ? tokens.accessToken : "",
      refreshToken: typeof tokens.refreshToken === "string" ? tokens.refreshToken : "",
      idToken: typeof tokens.idToken === "string" ? tokens.idToken : "",
      expiresAt: typeof tokens.expiresAt === "number" ? tokens.expiresAt : 0,
      email: typeof tokens.email === "string" ? tokens.email : undefined,
      accountId: typeof tokens.accountId === "string" ? tokens.accountId : undefined,
      planType: typeof tokens.planType === "string" ? tokens.planType : undefined,
    };
  } catch {
    return null;
  }
}

function clearTokens(providerId: string): void {
  getDb()
    .prepare(
      `UPDATE model_providers
       SET oauth_enc = NULL, oauth_updated_at = NULL, updated_at = ?
       WHERE id = ?`,
    )
    .run(Date.now(), providerId);
}

// ---------- 对外状态与凭据解析 ----------

export async function getChatGptAuthStatus(providerId: string): Promise<ChatGptAuthStatus> {
  const tokens = await loadTokens(providerId);
  if (!tokens?.accessToken || !tokens.refreshToken || !isAuthorized(tokens.profile, tokens.scopes)) {
    return { loggedIn: false, expiresAt: 0 };
  }
  return {
    loggedIn: true,
    profile: tokens.profile,
    email: tokens.email,
    accountId: tokens.accountId,
    planType: tokens.planType,
    expiresAt: tokens.expiresAt,
  };
}

/** 刷新去重：同 provider 并发解析只发一次刷新请求（refresh token 轮换下重放即失效） */
const inflightRefresh = new Map<string, Promise<StoredTokens> | null>();

function tokenEndpointOf(tokens: StoredTokens): { url: string; headers: Record<string, string> } {
  return tokens.profile === "codex"
    ? {
        url: CODEX_TOKEN_URL,
        headers: { "content-type": "application/json", originator: CODEX_ORIGINATOR },
      }
    : {
        url: OAUTH_TOKEN_URL,
        headers: { "content-type": "application/x-www-form-urlencoded" },
      };
}

/** 同一账号已被另一请求续期时复用新令牌。退出或切换账号时结束旧请求。 */
async function readReplacementTokens(providerId: string, used: StoredTokens): Promise<StoredTokens> {
  const row = readTokensRow(providerId);
  const latest = row.authMode === "chatgpt-oauth" ? await loadTokens(providerId, row) : null;
  if (!latest?.accessToken || !latest.refreshToken || !isAuthorized(latest.profile, latest.scopes) ||
    latest.profile !== used.profile || latest.subject !== used.subject || latest.accountId !== used.accountId) {
    throw new Error("ChatGPT 登录状态已变更，请重新发送消息");
  }
  return latest;
}

async function refreshTokens(providerId: string, tokens: StoredTokens, previous: string): Promise<StoredTokens> {
  const endpoint = tokenEndpointOf(tokens);
  const params = {
    grant_type: "refresh_token",
    client_id: tokens.clientId,
    refresh_token: tokens.refreshToken,
  };
  const body = tokens.profile === "codex"
    ? JSON.stringify(params)
    : new URLSearchParams({ ...params, resource: OAUTH_RESOURCE }).toString();
  const response = await fetch(endpoint.url, {
    method: "POST",
    headers: endpoint.headers,
    signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
    body,
  });
  const data = (await response.json().catch(() => ({}))) as OAuthTokenResponse;
  if (!response.ok || !data.access_token || (!data.refresh_token && tokens.profile === "zen")) {
    const errorCode = typeof data.error === "string" ? data.error : data.error?.code;
    if (response.status >= 400 && response.status < 500 && errorCode && TERMINAL_REFRESH_ERRORS.has(errorCode)) {
      const cleared = await saveTokens(
        providerId, { ...tokens, accessToken: "", refreshToken: "", idToken: "", expiresAt: 0 }, previous,
      );
      if (!cleared) return readReplacementTokens(providerId, tokens);
      throw new Error("ChatGPT 登录已失效，请重新登录");
    }
    // 网络、服务端 5xx、畸形响应与 invalid_client 都不证明用户会话失效。
    throw new Error(`ChatGPT 暂时无法刷新登录状态（HTTP ${response.status}），请稍后重试`);
  }
  const scopes = data.scope ? scopesFrom(data.scope) : tokens.scopes;
  const claims = data.id_token
    ? await verifyChatGptIdToken(data.id_token, tokens.clientId, undefined, tokens.subject)
    : parseIdTokenClaims(tokens.idToken);
  const next: StoredTokens = {
    ...tokens,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || tokens.refreshToken,
    idToken: data.id_token || tokens.idToken,
    scopes,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
    email: claims.email ?? tokens.email,
    accountId: claims.accountId ?? tokens.accountId,
    planType: claims.planType ?? tokens.planType,
  };
  if (!await saveTokens(providerId, next, previous)) return readReplacementTokens(providerId, tokens);
  if (!isAuthorized(tokens.profile, scopes)) {
    throw new Error("ChatGPT 未授权使用账号计划，请重新登录并允许该权限");
  }
  return next;
}

/**
 * 解析可用凭据。临近到期或当前令牌被服务器拒绝时尝试续期。
 */
export async function resolveChatGptCredentials(
  providerId: string,
  rejected?: ChatGptCredentials,
): Promise<ChatGptCredentials> {
  const row = readTokensRow(providerId);
  if (row?.authMode !== "chatgpt-oauth") {
    throw new Error("该供应商未启用 ChatGPT 登录");
  }
  let tokens = await loadTokens(providerId, row);
  if (!row.oauthEnc || !tokens?.accessToken || !tokens.refreshToken || !isAuthorized(tokens.profile, tokens.scopes)) {
    throw new Error("ChatGPT 未登录，请到设置页完成登录");
  }
  if (rejected && (tokens.profile !== rejected.profile || tokens.accountId !== rejected.accountId ||
    (!rejected.accountId && tokens.accessToken !== rejected.accessToken))) {
    throw new Error("ChatGPT 登录账号已变更，请重新发送消息");
  }
  if (tokens.expiresAt - REFRESH_MARGIN_MS <= Date.now() || tokens.accessToken === rejected?.accessToken) {
    const existing = inflightRefresh.get(providerId);
    const task =
      existing ??
      refreshTokens(providerId, tokens, row.oauthEnc).finally(() => inflightRefresh.delete(providerId));
    inflightRefresh.set(providerId, task);
    const refreshed = await task;
    if (rejected && (tokens.subject !== refreshed.subject ||
      rejected.profile !== refreshed.profile || rejected.accountId !== refreshed.accountId)) {
      throw new Error("ChatGPT 登录账号已变更，请重新发送消息");
    }
    tokens = refreshed;
  }
  return { accessToken: tokens.accessToken, accountId: tokens.accountId, profile: tokens.profile };
}

/** 仅用于 Codex 请求的缓存路由。实际线程、消息历史和用量归属仍按原会话隔离。 */
export function codexCacheSessionId(scope: {
  userId: string | null;
  accountKey: string | null;
  providerId: string;
  model: string;
  workspaceRoot: string | undefined;
}): string | undefined {
  const { userId, accountKey, providerId, model, workspaceRoot } = scope;
  if (!accountKey || !workspaceRoot) return undefined;
  // 不在路由头中暴露本地用户名、账号或工作树路径。登录令牌轮换不影响路由。
  return createHash("sha256")
    .update(JSON.stringify(["vela-codex-v1", userId, accountKey, providerId, model, workspaceRoot]))
    .digest("hex");
}

/** 模型请求被拒绝时使用 OAuth 续期，再重试一次尚未开始的 Responses 请求。 */
export function createCodexResponseFetch(
  providerId: string,
  credentials: ChatGptCredentials,
  fastMode = false,
): typeof globalThis.fetch {
  let current = credentials;
  return async (input, init) => {
    // Responses SDK 发送可直接重放的 JSON。只对固定的 Codex 端点使用账号令牌。
    if (String(input) !== `${CODEX_API_BASE_URL}/responses` || init?.method !== "POST" || typeof init.body !== "string") {
      return fetch(input, init);
    }
    const sent = current;
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${sent.accessToken}`);
    // Codex 映射 Fast 到 priority；在传输层设置，避免 SDK 按公开 API 的模型列表过滤。
    const body = fastMode && sent.profile === "codex"
      ? JSON.stringify({ ...JSON.parse(init.body), service_tier: "priority" })
      : init.body;
    const result = await fetch(input, { ...init, headers, body });
    if (result.status !== 401) return result;

    await result.body?.cancel();
    init.signal?.throwIfAborted();
    current = await resolveChatGptCredentials(providerId, sent);
    init.signal?.throwIfAborted();
    const retryHeaders = new Headers(headers);
    retryHeaders.set("Authorization", `Bearer ${current.accessToken}`);
    return fetch(input, { ...init, headers: retryHeaders, body });
  };
}

// ---------- 登录流程（本地回调 + 浏览器授权） ----------

const loginInFlight = new Map<string, Promise<ChatGptAuthStatus>>();

const SUCCESS_PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>授权已返回</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;color:#1f2328}
.card{text-align:center}h1{font-size:20px}p{color:#57606a}</style></head>
<body><div class="card"><h1>授权已返回</h1><p>Vela 正在验证登录结果，可以关闭此页返回应用查看状态。</p></div></body></html>`;

const ERROR_PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>登录失败</title></head>
<body><h1>登录失败</h1><p id="msg">授权未完成，请回到 Vela 重试。</p>
<script>const m=new URLSearchParams(location.search).get("error_description")||new URLSearchParams(location.search).get("error");if(m)document.getElementById("msg").textContent=decodeURIComponent(m);</script></body></html>`;

async function exchangeCode(
  code: string,
  clientId: string,
  redirectUri: string,
  verifier: string,
  profile: ChatGptAuthProfile,
): Promise<OAuthTokenResponse> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  if (profile === "zen") body.set("resource", OAUTH_RESOURCE);
  const response = await fetch(profile === "codex" ? CODEX_TOKEN_URL : OAUTH_TOKEN_URL, {
    method: "POST",
    headers: profile === "codex"
      ? { "content-type": "application/x-www-form-urlencoded", originator: CODEX_ORIGINATOR }
      : { "content-type": "application/x-www-form-urlencoded" },
    signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
    body: body.toString(),
  });
  const data = (await response.json().catch(() => ({}))) as OAuthTokenResponse;
  if (!response.ok || !data.access_token || !data.refresh_token || !data.id_token) {
    const errorCode = typeof data.error === "string" ? data.error : data.error?.code;
    const detail = data.error_description || errorCode || `HTTP ${response.status}`;
    throw new Error(`授权码换取令牌失败：${detail}`);
  }
  return data;
}

/** 单次监听尝试：成功/失败都收敛为 boolean（失败不抛错，供端口回落重试） */
function listenOn(server: http.Server, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const onError = () => {
      cleanup();
      resolve(false);
    };
    const onListening = () => {
      cleanup();
      resolve(true);
    };
    const cleanup = () => {
      server.off("error", onError);
      server.off("listening", onListening);
    };
    server.on("error", onError);
    server.on("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

/**
 * 发起 ChatGPT OAuth 登录：起本地回调服务 → 打开系统浏览器授权 →
 * code 换 token → 加密落库。并发调用复用同一次流程。
 */
export async function chatgptLogin(providerId: string): Promise<ChatGptAuthStatus> {
  const active = loginInFlight.get(providerId);
  if (active) return active;
  const login = (async () => {
    const stored = await loadTokens(providerId);
    // 只有 zen 客户端的注册 ID 能在这一套流程里复用；codex 令牌的 client_id 属于另一套注册
    const previous = stored?.profile === "zen" ? stored : null;
    const requestClientId = previous?.clientId ?? REGISTRATION_CLIENT_ID;
    const currentHostId = hostId();
    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const state = b64url(randomBytes(24));
    const nonce = b64url(randomBytes(24));

    const server = http.createServer();
    if (!(await listenOn(server, CALLBACK_PORT)) && !(await listenOn(server, 0))) {
      throw new Error("本地回调端口不可用，无法发起登录");
    }
    const port = (server.address() as AddressInfo).port;
    const redirectUri = `http://127.0.0.1:${port}/auth/callback`;

    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finish = new Promise<{ code: string; clientId: string | null }>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("登录超时：浏览器未在 5 分钟内完成授权")), LOGIN_TIMEOUT_MS);
      server.on("request", (req, res) => {
        const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
        if (url.pathname !== "/auth/callback") {
          res.writeHead(404).end();
          return;
        }
        res.setHeader("content-type", "text/html; charset=utf-8");
        const code = url.searchParams.get("code");
        const callbackState = url.searchParams.get("state");
        const error = url.searchParams.get("error");
        if (callbackState !== state) {
          res.writeHead(400).end(ERROR_PAGE);
          reject(new Error("授权回调校验失败（state 不匹配）"));
          return;
        }
        if (error) {
          res.writeHead(400).end(ERROR_PAGE);
          reject(new Error(`授权被拒绝：${error}`));
          return;
        }
        if (!code) {
          res.writeHead(400).end(ERROR_PAGE);
          reject(new Error("授权回调缺少授权码"));
          return;
        }
        res.writeHead(200).end(SUCCESS_PAGE);
        resolve({ code, clientId: url.searchParams.get("client_id") });
      });
    });
    // 浏览器启动失败时，定时器仍可能拒绝回调 Promise，提前接住该错误。
    void finish.catch(() => undefined);

    const authorizeUrl =
      `${OAUTH_AUTHORIZE_URL}?` +
      new URLSearchParams({
        client_id: requestClientId,
        ext_agent_host_id: currentHostId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: OAUTH_SCOPE,
        resource: OAUTH_RESOURCE,
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: "S256",
        ...(previous ? {} : { agent_name_hint: "Vela" }),
        ...(previous?.idToken ? { id_token_hint: previous.idToken } : {}),
        ...(previous?.email ? { login_hint: previous.email } : {}),
        ...(previous && !isAuthorized("zen", previous.scopes) ? { prompt: "consent" } : {}),
      }).toString();

    try {
      await shell.openExternal(authorizeUrl);
      const callback = await finish;
      const clientId = previous?.clientId ?? callback.clientId;
      if (!clientId || clientId === REGISTRATION_CLIENT_ID || (previous && callback.clientId && callback.clientId !== previous.clientId)) {
        throw new Error("ChatGPT 客户端注册未完成，请重新登录");
      }
      const tokens = await exchangeCode(callback.code, clientId, redirectUri, verifier, "zen");
      const claims = await verifyChatGptIdToken(tokens.id_token!, clientId, nonce, previous?.subject);
      const scopes = scopesFrom(tokens.scope);
      if (tokens.token_type && tokens.token_type.toLowerCase() !== "bearer") {
        throw new Error("ChatGPT 返回了不支持的令牌类型");
      }
      await saveTokens(providerId, {
        profile: "zen",
        clientId,
        subject: claims.subject,
        hostId: currentHostId,
        scopes,
        accessToken: tokens.access_token!,
        refreshToken: tokens.refresh_token!,
        idToken: tokens.id_token!,
        expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
        email: claims.email,
        accountId: claims.accountId,
        planType: claims.planType,
      });
      if (!isAuthorized("zen", scopes)) {
        // 保留 Zen 的注册 ID 与已验身份；此供应商暂不能使用 ChatGPT 计划推理。
        throw new Error("ChatGPT 未授权使用账号计划，请在授权页允许该权限");
      }
      return getChatGptAuthStatus(providerId);
    } finally {
      if (timeout) clearTimeout(timeout);
      server.close();
      server.closeAllConnections?.();
    }
  })().finally(() => {
    loginInFlight.delete(providerId);
  });
  loginInFlight.set(providerId, login);
  return login;
}

// ---------- Codex CLI 客户端：本地回调页 + 手动粘贴确认 ----------
//
// 与 DimAgent 一致的流程：先尝试在本机起回调提示页（1455，占用则 1457），
// 即使端口无法监听，也继续浏览器授权；用户仍可复制地址栏中的回调 URL。
// 浏览器授权后跳到 /auth/callback，页面提示「复制地址栏 URL 回 Zen」；
// 用户把整条地址粘回应用点确认，Zen 用其中的 code + PKCE verifier 换令牌。

const CODEX_CALLBACK_PATH = "/auth/callback";
/** Codex 客户端允许的回调端口，按顺序尝试 */
const CODEX_CALLBACK_PORTS = [1455, 1457] as const;

const CODEX_CALLBACK_PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>完成 Codex 登录</title>
<style>
body{font-family:-apple-system,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;color:#1f2328;background:#fff}
main{max-width:420px;padding:24px;line-height:1.6}
h1{font-size:18px;margin:0 0 8px}
p{margin:0 0 10px;color:#57606a;font-size:14px}
code{font-family:ui-monospace,monospace;font-size:12px;background:#f3f2ef;border-radius:4px;padding:2px 4px}
</style></head>
<body><main>
<h1>已完成授权</h1>
<p>把浏览器地址栏里的<strong>完整地址</strong>复制回 Vela，粘贴到「粘贴回调地址」输入框后点击「确认登录」。</p>
<p>Copy the full URL from the address bar back into Vela, paste it into the callback field, then confirm.</p>
<p><code>http://localhost:1455/auth/callback?code=…</code></p>
</main></body></html>`;

interface PendingCodexLogin {
  verifier: string;
  state: string;
  redirectUri: string;
  server?: http.Server;
  timer: ReturnType<typeof setTimeout>;
}

const pendingCodexLogins = new Map<string, PendingCodexLogin>();

/** 关闭本地回调服务并丢弃本次授权态（成功、取消、超时都走这里） */
async function closeCodexLogin(providerId: string): Promise<void> {
  const pending = pendingCodexLogins.get(providerId);
  if (!pending) return;
  pendingCodexLogins.delete(providerId);
  clearTimeout(pending.timer);
  pending.server?.close();
  pending.server?.closeAllConnections?.();
}

/** 显式取消进行中的 Codex 授权（登出、退出时清理本地端口） */
export async function codexLoginCancel(providerId: string): Promise<void> {
  await closeCodexLogin(providerId);
}

export interface CodexLoginStartResult {
  /** 完整授权地址（浏览器未自动打开时可手动复制） */
  authorizeUrl: string;
  /** 授权完成后浏览器地址栏应出现的回调地址前缀 */
  redirectUri: string;
}

/**
 * 解析用户粘贴回来的回调串：支持完整 URL、`?a=b` 查询串与裸 `code=…&state=…`。
 * 只做解析，state 与授权码是否对得上由调用方校验。
 */
export function parseCodexCallbackInput(
  input: string,
  redirectUri?: string,
): { code: string; state: string | null } {
  const value = input.trim();
  if (!value) {
    throw new Error("请粘贴浏览器地址栏里的完整回调地址");
  }
  let query: string;
  if (/^https?:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error("回调地址格式无效，请重新复制");
    }
    if (redirectUri && (url.origin + url.pathname !== redirectUri || url.username || url.password)) {
      throw new Error("回调地址与本次授权地址不一致，请重新复制浏览器地址栏");
    }
    query = url.search;
  } else if (value.startsWith("?") || value.startsWith("#")) {
    query = value.slice(1);
  } else if (/^(code|state|error|error_description)=/i.test(value)) {
    query = value;
  } else {
    throw new Error("请粘贴完整回调地址（以 http://localhost:1455/auth/callback 开头）");
  }
  const params = new URLSearchParams(query);
  const error = params.get("error");
  if (error) {
    throw new Error(`授权被拒绝：${params.get("error_description") || error}`);
  }
  const code = params.get("code");
  if (!code) {
    throw new Error("回调地址里没有授权码，请重新授权");
  }
  return { code, state: params.get("state") };
}

/**
 * 第一步：尝试起本地回调提示页 → 生成授权地址 → 打开浏览器。
 * 回调页只展示「复制地址栏」的说明，不消费 code，避免与手动粘贴冲突。
 */
export async function codexLoginStart(providerId: string): Promise<CodexLoginStartResult> {
  await closeCodexLogin(providerId);
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(24));

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname !== CODEX_CALLBACK_PATH) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
      return;
    }
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(CODEX_CALLBACK_PAGE);
  });

  let port = 0;
  for (const candidate of CODEX_CALLBACK_PORTS) {
    if (await listenOn(server, candidate)) {
      port = candidate;
      break;
    }
  }
  // 提示页不是换令牌的前提。端口都不可用时浏览器仍会到达回调地址，
  // 用户可直接从地址栏复制 URL；PKCE 与 state 继续保护授权码。
  if (!port) server.close();
  const redirectUri = `http://localhost:${port || CODEX_CALLBACK_PORTS[0]}${CODEX_CALLBACK_PATH}`;
  const authorizeUrl =
    `${CODEX_AUTHORIZE_URL}?` +
    new URLSearchParams({
      response_type: "code",
      client_id: CODEX_CLIENT_ID,
      redirect_uri: redirectUri,
      scope: CODEX_SCOPE,
      code_challenge: challenge,
      code_challenge_method: "S256",
      codex_cli_simplified_flow: "true",
      id_token_add_organizations: "true",
      originator: CODEX_ORIGINATOR,
      state,
    }).toString();

  const timer = setTimeout(() => {
    void closeCodexLogin(providerId);
  }, CODEX_PENDING_TTL_MS);
  pendingCodexLogins.set(providerId, { verifier, state, redirectUri, server: port ? server : undefined, timer });

  try {
    await shell.openExternal(authorizeUrl);
  } catch (error) {
    await closeCodexLogin(providerId);
    throw error;
  }
  return { authorizeUrl, redirectUri };
}

/** 第二步：用粘贴回来的回调串换令牌并落库；成功后关掉本地回调服务。 */
export async function codexLoginComplete(
  providerId: string,
  callbackInput: string,
): Promise<ChatGptAuthStatus> {
  const pending = pendingCodexLogins.get(providerId);
  if (!pending) {
    throw new Error("授权已失效，请重新点击「打开浏览器授权」");
  }
  const { code, state } = parseCodexCallbackInput(callbackInput, pending.redirectUri);
  if (!state || state !== pending.state) {
    throw new Error("回调地址校验失败（state 不匹配），请重新授权");
  }
  const tokens = await exchangeCode(
    code,
    CODEX_CLIENT_ID,
    pending.redirectUri,
    pending.verifier,
    "codex",
  );
  const claims = await verifyChatGptIdToken(tokens.id_token!, CODEX_CLIENT_ID);
  const scopes = tokens.scope ? scopesFrom(tokens.scope) : scopesFrom(CODEX_SCOPE);
  if (!isAuthorized("codex", scopes)) {
    throw new Error("该 ChatGPT 账号未授权 Codex，请重新登录并在授权页允许");
  }
  if (tokens.token_type && tokens.token_type.toLowerCase() !== "bearer") {
    throw new Error("ChatGPT 返回了不支持的令牌类型");
  }
  await saveTokens(providerId, {
    profile: "codex",
    clientId: CODEX_CLIENT_ID,
    subject: claims.subject,
    hostId: hostId(),
    scopes,
    accessToken: tokens.access_token!,
    refreshToken: tokens.refresh_token!,
    idToken: tokens.id_token!,
    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
    email: claims.email,
    accountId: claims.accountId,
    planType: claims.planType,
  });
  await closeCodexLogin(providerId);
  return getChatGptAuthStatus(providerId);
}

/** 退出登录时先撤销可续期会话；保留注册 ID 供下次登录。 */
export async function chatgptLogout(providerId: string): Promise<void> {
  await closeCodexLogin(providerId);
  const tokens = await loadTokens(providerId);
  if (!tokens) {
    clearTokens(providerId);
    return;
  }
  try {
    if (tokens.refreshToken) {
      const discovery = await fetch(`${OAUTH_ISSUER}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
      });
      if (!discovery.ok) throw new Error("无法获取 ChatGPT 登出地址");
      const config = await discovery.json() as { revocation_endpoint?: unknown };
      if (typeof config.revocation_endpoint !== "string" || !config.revocation_endpoint.startsWith(`${OAUTH_ISSUER}/`)) {
        throw new Error("ChatGPT 登出地址无效");
      }
      const response = await fetch(config.revocation_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
        body: new URLSearchParams({
          token: tokens.refreshToken,
          token_type_hint: "refresh_token",
          client_id: tokens.clientId,
        }).toString(),
      });
      if (!response.ok) throw new Error("ChatGPT 远端登出失败");
    }
  } catch (error) {
    throw new Error("已在 Vela 中退出登录，但远端撤销未确认；可到 ChatGPT 设置中断开 Vela", { cause: error });
  } finally {
    await saveTokens(providerId, { ...tokens, accessToken: "", refreshToken: "", idToken: "", expiresAt: 0 });
  }
}
