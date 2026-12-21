import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let conn: Database.Database;
const browser = vi.hoisted(() => ({ openExternal: vi.fn() }));

vi.mock("electron", () => ({ shell: browser }));
vi.mock("./model-db-connection", () => ({ getDb: () => conn }));
vi.mock("./secret", () => ({
  encryptSecret: async (value: string) => value,
  decryptSecret: async (value: string) => value,
}));

import {
  CODEX_API_BASE_URL,
  CODEX_CLIENT_ID,
  codexCacheSessionId,
  codexLoginCancel,
  codexLoginComplete,
  codexLoginStart,
  createCodexResponseFetch,
  getChatGptAuthStatus,
  parseCodexCallbackInput,
  resolveChatGptCredentials,
} from "./chatgpt-auth";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "codex-login-test", alg: "RS256", use: "sig" };
const REDIRECT = "http://localhost:1455/auth/callback";
/** 走真实网络：用于验证本地回调页与「登录后端口关闭」 */
const realFetch = globalThis.fetch.bind(globalThis);

function signedIdToken(): string {
  const encode = (value: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: "https://auth.openai.com",
    aud: CODEX_CLIENT_ID,
    sub: "user-codex",
    iat: now,
    exp: now + 3600,
    email: "codex@example.com",
    "https://api.openai.com/auth": {
      chatgpt_account_id: "acct-1",
      chatgpt_plan_type: "plus",
    },
  };
  const body = `${encode({ alg: "RS256", kid: jwk.kid })}.${encode(payload)}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url")}`;
}

function callbackUrl(redirectUri: string, state: string, code = "one-time-code"): string {
  return `${redirectUri}?code=${code}&state=${state}`;
}

beforeEach(() => {
  conn = new Database(":memory:");
  conn.exec(`CREATE TABLE model_providers (
    id TEXT PRIMARY KEY, auth_mode TEXT, oauth_enc TEXT, oauth_updated_at INTEGER, updated_at INTEGER
  ); INSERT INTO model_providers (id, auth_mode, updated_at) VALUES ('p', 'chatgpt-oauth', 0)`);
  browser.openExternal.mockReset();
});

afterEach(async () => {
  await codexLoginCancel("p");
  await codexLoginCancel("p-fresh");
  conn.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Codex 工作区缓存路由", () => {
  const scope = {
    userId: "local-user", accountKey: "account:test", providerId: "provider",
    model: "gpt-6.3-astra", workspaceRoot: "workspace",
  };

  it("同一组生成稳定的匿名标识，各隔离维度独立生效", () => {
    const id = codexCacheSessionId(scope);
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    expect(codexCacheSessionId({ ...scope })).toBe(id);
    for (const key of Object.keys(scope)) {
      expect(codexCacheSessionId({ ...scope, [key]: "other" })).not.toBe(id);
    }
  });

  it("缺少账号或项目时不跨会话复用", () => {
    expect(codexCacheSessionId({ ...scope, accountKey: null })).toBeUndefined();
    expect(codexCacheSessionId({ ...scope, workspaceRoot: undefined })).toBeUndefined();
  });
});

describe("parseCodexCallbackInput", () => {
  it("接受完整地址、查询串与裸 code=…&state=…", () => {
    expect(parseCodexCallbackInput(`${REDIRECT}?code=abc&state=xyz`)).toEqual({
      code: "abc",
      state: "xyz",
    });
    expect(parseCodexCallbackInput("?code=abc&state=xyz")).toEqual({ code: "abc", state: "xyz" });
    expect(parseCodexCallbackInput("code=abc&state=xyz")).toEqual({ code: "abc", state: "xyz" });
  });

  it("空值、无效地址、缺授权码与授权错误都给出明确提示", () => {
    expect(() => parseCodexCallbackInput("  ")).toThrow("请粘贴");
    expect(() => parseCodexCallbackInput("not a url")).toThrow("请粘贴完整回调地址");
    expect(() => parseCodexCallbackInput(`${REDIRECT}?state=xyz`)).toThrow("没有授权码");
    expect(() => parseCodexCallbackInput(`${REDIRECT}?error=access_denied`)).toThrow("授权被拒绝");
  });

  it("完整地址必须指向本次授权的回调端点", () => {
    expect(() => parseCodexCallbackInput(
      "https://example.com/auth/callback?code=abc&state=xyz", REDIRECT,
    )).toThrow("回调地址与本次授权地址不一致");
    expect(() => parseCodexCallbackInput(
      "http://localhost:1457/auth/callback?code=abc&state=xyz", REDIRECT,
    )).toThrow("回调地址与本次授权地址不一致");
    expect(parseCodexCallbackInput(`${REDIRECT}?code=abc&state=xyz`, REDIRECT))
      .toEqual({ code: "abc", state: "xyz" });
  });
});

describe("Codex CLI 手动回调登录", () => {
  it("回调提示页端口都被占用时仍可打开授权链接供手动复制", async () => {
    const blockers = [] as ReturnType<typeof createServer>[];
    for (const port of [1455, 1457]) {
      const server = createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", (error: NodeJS.ErrnoException) => {
          if (error.code === "EADDRINUSE") resolve();
          else reject(error);
        });
        server.listen(port, "127.0.0.1", () => {
          blockers.push(server);
          resolve();
        });
      });
    }
    try {
      const start = await codexLoginStart("p");
      expect(start.redirectUri).toBe(REDIRECT);
      expect(browser.openExternal).toHaveBeenCalledWith(start.authorizeUrl);
    } finally {
      await Promise.all(blockers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    }
  });

  it("授权地址使用 Codex 公共客户端，并允许粘贴回调换令牌", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (input: string) => {
      if (input.endsWith("/jwks.json")) {
        return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      }
      return new Response(JSON.stringify({
        access_token: "codex-access",
        refresh_token: "codex-refresh",
        id_token: signedIdToken(),
        token_type: "Bearer",
        scope: "openid profile email offline_access api.connectors.read api.connectors.invoke",
        expires_in: 3600,
      }), { status: 200 });
    }));

    const start = await codexLoginStart("p");
    const authorize = new URL(start.authorizeUrl);
    expect(authorize.origin + authorize.pathname).toBe("https://auth.openai.com/oauth/authorize");
    expect(authorize.searchParams.get("client_id")).toBe(CODEX_CLIENT_ID);
    expect(authorize.searchParams.get("redirect_uri")).toBe(start.redirectUri);
    expect(start.redirectUri).toMatch(/^http:\/\/localhost:(1455|1457)\/auth\/callback$/);
    expect(authorize.searchParams.get("scope")).toContain("api.connectors.invoke");
    expect(authorize.searchParams.get("codex_cli_simplified_flow")).toBe("true");
    expect(authorize.searchParams.get("originator")).toBe("codex_cli_rs");
    expect(browser.openExternal).toHaveBeenCalledWith(start.authorizeUrl);
    expect(start.redirectUri).toMatch(/^http:\/\/localhost:(1455|1457)\/auth\/callback$/);

    // 回调页是一个真实的本地服务页面，提示用户复制地址栏
    const page = await realFetch(`${start.redirectUri}?code=x&state=y`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("复制回 Vela");

    const state = authorize.searchParams.get("state")!;
    const status = await codexLoginComplete("p", callbackUrl(start.redirectUri, state));
    expect(status).toMatchObject({
      loggedIn: true,
      email: "codex@example.com",
      accountId: "acct-1",
      planType: "plus",
    });

    const tokenCall = vi.mocked(fetch).mock.calls.find(
      ([url]) => url === "https://auth.openai.com/oauth/token",
    )!;
    expect(tokenCall).toBeDefined();
    const body = new URLSearchParams(String((tokenCall[1] as RequestInit).body));
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("client_id")).toBe(CODEX_CLIENT_ID);
    expect(body.get("redirect_uri")).toBe(start.redirectUri);
    expect(body.has("resource")).toBe(false);

    expect(await resolveChatGptCredentials("p")).toEqual({
      accessToken: "codex-access",
      accountId: "acct-1",
      profile: "codex",
    });
    expect(await getChatGptAuthStatus("p")).toMatchObject({ loggedIn: true });

    // 登录完成后本地回调服务应已关闭
    await expect(realFetch(`${start.redirectUri}`)).rejects.toThrow();
  });

  it("回调 state 不匹配时拒绝，不落库", async () => {
    const start = await codexLoginStart("p");
    await expect(
      codexLoginComplete("p", callbackUrl(start.redirectUri, "forged")),
    ).rejects.toThrow("state 不匹配");
    expect(await getChatGptAuthStatus("p")).toEqual({ loggedIn: false, expiresAt: 0 });
  });

  it("未先发起授权就粘贴回调会提示重新授权", async () => {
    // 用没发起过授权的 provider，避开同文件里已缓存的授权态
    await expect(
      codexLoginComplete("p-fresh", "http://localhost:1455/auth/callback?code=a&state=b"),
    ).rejects.toThrow("授权已失效");
  });

  it("刷新用 Codex token 端点且不带 resource，保留 codex 授权来源", async () => {
    const start = await codexLoginStart("p");
    const authorize = new URL(browser.openExternal.mock.calls[0]![0]);
    vi.stubGlobal("fetch", vi.fn()
      // 换码 → 验签取 JWKS → 刷新
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: "access-1",
        refresh_token: "refresh-1",
        id_token: signedIdToken(),
        scope: "openid profile email offline_access api.connectors.read api.connectors.invoke",
        expires_in: 3600,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        access_token: "access-2",
        refresh_token: "refresh-2",
        expires_in: 3600,
      }), { status: 200 })));
    await codexLoginComplete("p", callbackUrl(start.redirectUri, authorize.searchParams.get("state")!));

    // 让令牌过期以触发刷新
    const row = conn.prepare("SELECT oauth_enc FROM model_providers WHERE id = 'p'").get() as { oauth_enc: string };
    conn.prepare("UPDATE model_providers SET oauth_enc = ? WHERE id = 'p'").run(
      JSON.stringify({ ...JSON.parse(row.oauth_enc), expiresAt: 0 }),
    );

    expect(await resolveChatGptCredentials("p")).toMatchObject({
      accessToken: "access-2",
      profile: "codex",
    });
    const refreshCall = vi.mocked(fetch).mock.calls.at(-1)!;
    expect(refreshCall[0]).toBe("https://auth.openai.com/oauth/token");
    expect(new Headers(refreshCall[1]?.headers).get("content-type")).toBe("application/json");
    const body = JSON.parse(String(refreshCall[1]?.body));
    expect(body).toEqual({
      grant_type: "refresh_token",
      client_id: CODEX_CLIENT_ID,
      refresh_token: "refresh-1",
    });
  });
});

describe("Codex refresh token 轮换", () => {
  function stored(refreshToken: string, accessToken: string, expiresAt = 0) {
    return {
      profile: "codex", clientId: CODEX_CLIENT_ID, subject: "user-codex", hostId: "urn:uuid:test",
      scopes: ["api.connectors.invoke"], accessToken, refreshToken, idToken: "",
      expiresAt, accountId: "acct-1",
    };
  }

  function save(value: ReturnType<typeof stored>) {
    conn.prepare("UPDATE model_providers SET oauth_enc = ? WHERE id = 'p'").run(JSON.stringify(value));
  }

  it("收到未到期令牌的拒绝结果后立即续期，并让并发请求共用结果", async () => {
    save(stored("old-refresh", "old-access", Date.now() + 86400_000));
    const rejected = await resolveChatGptCredentials("p");
    const refresh = vi.fn(async () => Response.json({ access_token: "new-access", refresh_token: "new-refresh" }));
    vi.stubGlobal("fetch", refresh);

    const results = await Promise.all([
      resolveChatGptCredentials("p", rejected),
      resolveChatGptCredentials("p", rejected),
    ]);

    expect(results.map((item) => item.accessToken)).toEqual(["new-access", "new-access"]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await resolveChatGptCredentials("p", rejected)).toMatchObject({ accessToken: "new-access" });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it.each([[200, false], [401, false], [200, true]] as const)("发送消息收到 401 后重试，返回 HTTP %s，Fast=%s", async (status, fastMode) => {
    save(stored("old-refresh", "old-access", Date.now() + 86400_000));
    const unauthorized = () => Response.json({
      error: { code: "token_expired", message: "Your authentication token has expired. Please try refreshing it." },
    }, { status: 401 });
    const network = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(unauthorized())
      .mockResolvedValueOnce(Response.json({ access_token: "new-access" }))
      .mockResolvedValueOnce(status === 200 ? new Response("stream") : unauthorized());
    vi.stubGlobal("fetch", network);
    const send = createCodexResponseFetch("p", await resolveChatGptCredentials("p"), fastMode);
    const url = `${CODEX_API_BASE_URL}/responses`;
    const payload = { input: "hello", stream: true };
    const body = JSON.stringify(payload);
    const expectedBody = fastMode ? JSON.stringify({ ...payload, service_tier: "priority" }) : body;

    const response = await send(url, { method: "POST", body, headers: { "ChatGPT-Account-ID": "acct-1" } });

    expect(response.status).toBe(status);
    expect(network.mock.calls.map(([input, init]) => [
      input, new Headers(init?.headers).get("authorization"),
    ])).toEqual([
      [url, "Bearer old-access"],
      ["https://auth.openai.com/oauth/token", null],
      [url, "Bearer new-access"],
    ]);
    expect(network.mock.calls[0]?.[1]?.body).toBe(expectedBody);
    expect(network.mock.calls[2]?.[1]?.body).toBe(expectedBody);
    expect(new Headers(network.mock.calls[2]?.[1]?.headers).get("chatgpt-account-id")).toBe("acct-1");
  });

  it("Fast 不改写非 Codex 端点或非 Codex 授权的请求", async () => {
    const network = vi.fn<typeof fetch>().mockImplementation(async () => new Response("ok"));
    vi.stubGlobal("fetch", network);
    const codexSend = createCodexResponseFetch("p", { accessToken: "test", profile: "codex" }, true);
    const zenSend = createCodexResponseFetch("p", { accessToken: "test", profile: "zen" }, true);
    const init = { method: "POST", body: JSON.stringify({ input: "hello" }) };
    await codexSend("https://api.openai.com/v1/responses", init);
    await zenSend(`${CODEX_API_BASE_URL}/responses`, init);
    expect(network.mock.calls[0]?.[1]).toBe(init);
    expect(network.mock.calls[1]?.[1]?.body).toBe(init.body);
  });

  it("服务端用嵌套错误码确认刷新令牌已撤销时要求重新登录", async () => {
    save(stored("old-refresh", "old-access", Date.now() + 86400_000));
    const rejected = await resolveChatGptCredentials("p");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      error: { code: "refresh_token_invalidated" },
    }, { status: 401 })));

    await expect(resolveChatGptCredentials("p", rejected)).rejects.toThrow("登录已失效");
    expect(await getChatGptAuthStatus("p")).toEqual({ loggedIn: false, expiresAt: 0 });
  });

  it("刷新期间退出登录，迟到的续期结果不能恢复旧会话", async () => {
    save(stored("old-refresh", "old-access", Date.now() + 86400_000));
    const rejected = await resolveChatGptCredentials("p");
    let finish: (response: Response) => void = () => { throw new Error("刷新尚未开始"); };
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    const pending = resolveChatGptCredentials("p", rejected);
    const rejectedRefresh = expect(pending).rejects.toThrow("登录状态已变更");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    save(stored("", ""));
    finish(Response.json({ access_token: "new-access", refresh_token: "new-refresh" }));

    await rejectedRefresh;
    expect(await getChatGptAuthStatus("p")).toEqual({ loggedIn: false, expiresAt: 0 });
  });

  it("旧刷新被拒绝时不能抹去另一进程已轮换的有效令牌", async () => {
    save(stored("old-refresh", "old-access"));
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    const pending = resolveChatGptCredentials("p");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    save(stored("new-refresh", "new-access", Date.now() + 3600_000));
    finish(new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }));
    expect(await pending).toMatchObject({ accessToken: "new-access" });
    expect(await getChatGptAuthStatus("p")).toMatchObject({ loggedIn: true });
  });

  it("旧刷新成功也不能覆盖另一进程已轮换的有效令牌", async () => {
    save(stored("old-refresh", "old-access"));
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    const pending = resolveChatGptCredentials("p");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    save(stored("new-refresh", "new-access", Date.now() + 3600_000));
    finish(new Response(JSON.stringify({ access_token: "stale-access", refresh_token: "stale-refresh", expires_in: 3600 }), { status: 200 }));
    expect(await pending).toMatchObject({ accessToken: "new-access" });
    expect(await resolveChatGptCredentials("p")).toMatchObject({ accessToken: "new-access" });
  });
});

describe("Codex 账号接口前缀", () => {
  it("指向 ChatGPT 后端的 Codex 端点", () => {
    expect(CODEX_API_BASE_URL).toBe("https://chatgpt.com/backend-api/codex");
  });
});
