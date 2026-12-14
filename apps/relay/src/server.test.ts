import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { createRelay } from "./server.js";

const androidOrigin = "https://localhost";
const iosOrigin = "capacitor://localhost";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("hex");
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function fixture(t: TestContext, initial?: object) {
  const dir = await mkdtemp(join(tmpdir(), "vela-relay-test-"));
  const stateFile = join(dir, "state.json");
  try {
    if (initial) await writeFile(stateFile, JSON.stringify(initial));
    const relay = await createRelay({ stateFile, port: 0 });
    const url = `http://127.0.0.1:${await relay.listen()}`;
    t.after(async () => {
      try { if (relay.server.listening) await relay.close(); }
      finally { await rm(dirname(stateFile), { recursive: true, force: true }); }
    });
    return { relay, stateFile, url };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
const inbox = new WeakMap<WebSocket, { frames: Record<string, unknown>[]; waiting: Array<(frame: Record<string, unknown>) => void> }>();
async function socket(url: string, path: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(url.replace("http:", "ws:") + path, { headers });
  const queue = { frames: [] as Record<string, unknown>[], waiting: [] as Array<(frame: Record<string, unknown>) => void> };
  inbox.set(ws, queue);
  ws.on("message", (raw) => {
    const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
    const resolveFrame = queue.waiting.shift();
    if (resolveFrame) resolveFrame(frame);
    else queue.frames.push(frame);
  });
  await once(ws, "open");
  return ws;
}
function next(ws: WebSocket): Promise<Record<string, unknown>> {
  const queue = inbox.get(ws);
  assert.ok(queue);
  const frame = queue.frames.shift();
  return frame ? Promise.resolve(frame) : new Promise((resolveFrame) => queue.waiting.push(resolveFrame));
}
function send(ws: WebSocket, frame: object) { ws.send(JSON.stringify(frame)); }
async function device(url: string, id: string, deviceSecret = secret(), name = id, extra: object = {}) {
  const ws = await socket(url, "/ws/device");
  send(ws, { type: "hello", deviceId: id, secret: deviceSecret, name, ...extra });
  assert.deepEqual(await next(ws), { type: "ready" });
  assert.deepEqual(await next(ws), { type: "watch", sessionIds: [] });
  return ws;
}
async function issueCode(ws: WebSocket) {
  send(ws, { type: "pair.request" });
  const { type, code, expiresAt } = await next(ws);
  assert.equal(type, "pair.code");
  assert.ok(typeof code === "string");
  assert.match(code, /^\d{8}$/);
  assert.ok(typeof expiresAt === "number");
  assert.ok(expiresAt > Date.now() && expiresAt <= Date.now() + 120_000);
  return { code, expiresAt };
}
function post(url: string, data: unknown, headers: Record<string, string> = {}) {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(data) });
}
function redeem(url: string, code: unknown, headers?: Record<string, string>) {
  return post(url + "/api/pair", { code }, headers);
}
async function pairing(response: Response, deviceId: string, deviceName = deviceId) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  const data = await response.json();
  assert.ok(data && typeof data === "object" && "token" in data && typeof data.token === "string");
  const token = data.token;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.deepEqual(data, { deviceId, deviceName, token });
  return token;
}
async function pair(url: string, ws: WebSocket, deviceId: string) {
  return pairing(await redeem(url, (await issueCode(ws)).code), deviceId);
}
async function app(url: string, token: string, origin = androidOrigin, online = true, access?: "view" | "operate") {
  const ws = await socket(url, "/ws/browser", { origin });
  send(ws, { type: "authenticate", token });
  assert.deepEqual(await next(ws), { type: "status", online, ...(access ? { access } : {}) });
  return ws;
}
async function respond(ws: WebSocket, request: Promise<Record<string, unknown>>, data: object) {
  const frame = await request;
  send(ws, { type: "response", id: frame.id, ok: true, data });
  return frame;
}

const options = { timeout: 10_000 };

test("legacy device secrets still work, credentials do not migrate, and App tokens survive a restart", options, async (t) => {
  const aSecret = secret();
  const oldToken = secret();
  const f = await fixture(t, { devices: [{ deviceId: "a", secretHash: hash(aSecret), name: "Laptop",
    username: "old", passwordHash: "old-hash", tokenHash: hash(oldToken) }] });
  assert.equal((await fetch(f.url + "/api/status", { headers: auth(oldToken) })).status, 401);
  const a = await device(f.url, "a", aSecret, "Laptop", { username: null, password: "ignored" });
  const rogue = await socket(f.url, "/ws/device");
  const rejected = once(rogue, "close");
  send(rogue, { type: "hello", deviceId: "a", secret: secret(), name: "Stolen" });
  assert.equal((await rejected)[0], 1008);
  const response = await redeem(f.url, (await issueCode(a)).code, { origin: iosOrigin });
  assert.equal(response.headers.get("access-control-allow-origin"), iosOrigin);
  const token = await pairing(response, "a", "Laptop");
  const unredeemed = (await issueCode(a)).code;
  assert.deepEqual(JSON.parse(await readFile(f.stateFile, "utf8")), { devices: [
    { deviceId: "a", secretHash: hash(aSecret), name: "Laptop", appTokenHash: hash(token) },
  ] });
  if (process.platform !== "win32") assert.equal((await stat(f.stateFile)).mode & 0o777, 0o600);
  await f.relay.close();
  const restarted = await createRelay({ stateFile: f.stateFile, port: 0 });
  try {
    const url = `http://127.0.0.1:${await restarted.listen()}`;
    assert.deepEqual(await (await fetch(url + "/api/status", { headers: auth(token) })).json(), { online: false, paired: true, deviceId: "a" });
    await app(url, token, iosOrigin, false);
    await device(url, "a", aSecret, "Laptop");
    assert.equal((await redeem(url, unredeemed)).status, 403);
    assert.deepEqual(await (await fetch(url + "/api/status", { headers: auth(token) })).json(), { online: true, paired: true, deviceId: "a" });
  } finally { await restarted.close(); }
});

test("the older single-device state format does not migrate its token either", options, async (t) => {
  const deviceSecret = secret();
  const oldToken = secret();
  const f = await fixture(t, { deviceId: "legacy", secretHash: hash(deviceSecret), tokenHash: hash(oldToken) });
  const ws = await device(f.url, "legacy", deviceSecret);
  assert.equal((await fetch(f.url + "/api/status", { headers: auth(oldToken) })).status, 401);
  const token = await pair(f.url, ws, "legacy");
  assert.equal((await fetch(f.url + "/api/status", { headers: auth(token) })).status, 200);
});

test("pairing codes are unique and only one concurrent redemption succeeds", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const b = await device(f.url, "b");
  const old = (await issueCode(a)).code;
  const current = (await issueCode(a)).code;
  const other = (await issueCode(b)).code;
  assert.equal(new Set([old, current, other]).size, 3);
  const expired = await redeem(f.url, old);
  assert.equal(expired.status, 403);
  const results = await Promise.all([redeem(f.url, current), redeem(f.url, current)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 403]);
  const winner = results.find((r) => r.ok);
  const loser = results.find((r) => !r.ok);
  assert.ok(winner && loser);
  assert.deepEqual(await loser.json(), await expired.json());
  const token = await pairing(winner, "a");
  assert.equal((await fetch(f.url + "/api/status", { headers: auth(token) })).status, 200);
  await pairing(await redeem(f.url, other), "b");
});

test("codes expire at their deadline and are invalidated by replacing or disconnecting a device socket", options, async (t) => {
  const f = await fixture(t);
  const deviceSecret = secret();
  const a = await device(f.url, "a", deviceSecret);
  const old = (await issueCode(a)).code;
  const replaced = once(a, "close");
  const replacement = await device(f.url, "a", deviceSecret);
  await replaced;
  assert.equal((await redeem(f.url, old)).status, 403);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { code, expiresAt } = await issueCode(replacement);
  t.mock.timers.setTime(expiresAt);
  assert.equal((await redeem(f.url, code)).status, 403);
  const disconnected = (await issueCode(replacement)).code;
  const closed = once(replacement, "close");
  replacement.close();
  await closed;
  assert.equal((await redeem(f.url, disconnected)).status, 403);
});

test("re-pair, logout, and secret rotation revoke old HTTP and WS access", options, async (t) => {
  const f = await fixture(t);
  const oldSecret = secret();
  const a = await device(f.url, "a", oldSecret);
  const token1 = await pair(f.url, a, "a");
  const app1 = await app(f.url, token1);
  const replaced = once(app1, "close");
  const token2 = await pair(f.url, a, "a");
  assert.equal((await replaced)[0], 1008);
  assert.deepEqual(await next(a), { type: "watch", sessionIds: [] });
  assert.equal((await fetch(f.url + "/api/logout", { method: "POST", headers: auth(token1) })).status, 401);
  const app2 = await app(f.url, token2);
  const inFlight = fetch(f.url + "/api/sessions", { headers: auth(token2) });
  const request = await next(a);
  assert.equal(request.action, "sessions.list");
  const logoutClosed = once(app2, "close");
  assert.equal((await fetch(f.url + "/api/logout", { method: "POST", headers: auth(token2) })).status, 200);
  assert.equal((await logoutClosed)[0], 1008);
  assert.deepEqual(await next(a), { type: "watch", sessionIds: [] });
  send(a, { type: "response", id: request.id, ok: true, data: { sessions: [{ id: "s", title: "private" }] } });
  assert.deepEqual(await (await inFlight).json(), { error: "unauthorized" });
  assert.equal((await fetch(f.url + "/api/status", { headers: auth(token2) })).status, 401);
  const token3 = await pair(f.url, a, "a");
  const app3 = await app(f.url, token3);
  const rotateClosed = once(app3, "close");
  const oldCode = (await issueCode(a)).code;
  const newSecret = secret();
  send(a, { type: "device.rotate", secret: newSecret });
  send(a, { type: "pair.request" });
  assert.equal((await next(a)).type, "error");
  assert.deepEqual(await next(a), { type: "watch", sessionIds: [] });
  assert.deepEqual(await next(a), { type: "device.rotated" });
  assert.equal((await rotateClosed)[0], 1008);
  assert.equal((await redeem(f.url, oldCode)).status, 403);
  assert.equal((await fetch(f.url + "/api/status", { headers: auth(token3) })).status, 401);
  const rogue = await socket(f.url, "/ws/device");
  const rejected = once(rogue, "close");
  send(rogue, { type: "hello", deviceId: "a", secret: oldSecret, name: "a" });
  assert.equal((await rejected)[0], 1008);
  await device(f.url, "a", newSecret);
});

test("pairing limits the socket IP and all IPs, and resets without extending a blocked window", options, async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let peer = 1;
  // Override the TCP peer only in the fixture; forwarded HTTP headers must never affect the limit.
  f.relay.server.prependListener("request", (req) => {
    Object.defineProperty(req.socket, "remoteAddress", { value: `192.0.2.${peer}`, configurable: true });
  });
  for (let i = 0; i < 8; i++) assert.equal((await redeem(f.url, "00000000")).status, 403);
  const limited = await redeem(f.url, "00000000", { "x-forwarded-for": "192.0.2.2" });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  for (let i = 0; i < 52; i++) {
    peer = 2 + Math.floor(i / 8);
    assert.equal((await redeem(f.url, "00000000")).status, 403);
  }
  peer = 100;
  t.mock.timers.tick(59_999);
  assert.equal((await redeem(f.url, "00000000")).status, 429);
  t.mock.timers.tick(1);
  assert.equal((await redeem(f.url, "00000000")).status, 403);
});

test("Bearer sessions route RPC to the paired device and support cursors and create", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const b = await device(f.url, "b");
  const headers = auth(await pair(f.url, a, "a"));
  const listFrame = next(a);
  const list = fetch(f.url + "/api/sessions?cursor=page2", { headers });
  assert.deepEqual(await respond(a, listFrame, { sessions: [{ id: "s1", title: "Hello", workspaceId: "w", private: "SECRET" }], workspaces: [{ id: "w", name: "Project", secret: "SECRET" }], nextCursor: "page3" }),
    { type: "request", id: (await listFrame).id, action: "sessions.list", cursor: "page2" });
  assert.deepEqual(await (await list).json(), { sessions: [{ id: "s1", title: "Hello", state: "idle", workspaceId: "w" }], workspaces: [{ id: "w", name: "Project" }], nextCursor: "page3" });
  const creating = post(f.url + "/api/sessions", { workspaceId: "w" }, headers);
  assert.equal((await respond(a, next(a), { session: { id: "s2" } })).action, "sessions.create");
  assert.deepEqual(await (await creating).json(), { session: { id: "s2" } });
  const detail = fetch(f.url + "/api/sessions/s1?cursor=m2", { headers });
  const request = await respond(a, next(a), {
    session: { id: "s1", title: "Hello", private: "SECRET" },
    messages: [{
      id: "m", role: "assistant", content: "hi", offset: 4, totalLength: 6, secret: "SECRET",
      parts: [
        { type: "tool", toolCallId: "c1", toolName: "spawnAgent", state: "ok",
          args: { path: "/Users/secret" }, output: { content: "SECRET" }, summary: "已派发",
          delegate: { name: "helper", task: "汇总日志", status: "running", expert: "专家", extra: "SECRET" } },
        { type: "text", text: "hi" },
        { type: "tool", toolCallId: "", toolName: "broken" },
      ],
    }],
    usage: { inputTokens: 12_000, contextWindow: 128_000 },
    nextCursor: "m3",
  });
  assert.equal(request.cursor, "m2");
  assert.equal(request.sessionId, "s1");
  assert.deepEqual(await (await detail).json(), { session: { id: "s1", title: "Hello", state: "idle" },
    messages: [{ id: "m", role: "assistant", content: "hi", offset: 4, totalLength: 6, parts: [
      { type: "tool", toolCallId: "c1", toolName: "spawnAgent", state: "ok", summary: "已派发",
        delegate: { name: "helper", task: "汇总日志", status: "running", expert: "专家" } },
    ] }],
    usage: { inputTokens: 12_000, contextWindow: 128_000 }, nextCursor: "m3" });
  // 用量不合法（窗口为 0）时整块 null；工具段仍只按白名单重建，入参与输出不外泄。
  const bare = fetch(f.url + "/api/sessions/s1", { headers });
  await respond(a, next(a), { session: { id: "s1", title: "Hello" }, messages: [{
    id: "m", role: "assistant", content: "hi",
    parts: [{ type: "tool", toolCallId: "c1", toolName: "readFile", state: "ok",
      args: { path: "/Users/secret" }, output: { content: "SECRET" } }],
  }], usage: { inputTokens: 10, contextWindow: 0 } });
  assert.deepEqual(await (await bare).json(), { session: { id: "s1", title: "Hello", state: "idle" },
    messages: [{ id: "m", role: "assistant", content: "hi",
      parts: [{ type: "tool", toolCallId: "c1", toolName: "readFile", state: "ok" }] }],
    usage: null });
  const sending = post(f.url + "/api/sessions/s1/messages", { text: "hello" }, headers);
  assert.equal((await respond(a, next(a), {})).action, "message.send");
  assert.equal((await sending).status, 200);
  assert.equal((await fetch(f.url + "/api/sessions?cursor=", { headers })).status, 400);
  const headersB = auth(await pair(f.url, b, "b"));
  const closed = once(b, "close");
  b.close();
  await closed;
  assert.equal((await fetch(f.url + "/api/sessions", { headers: headersB })).status, 503);
});

test("App subscription routes only the selected session and device; disconnect unwatches", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const b = await device(f.url, "b");
  const appA = await app(f.url, await pair(f.url, a, "a"));
  const appB = await app(f.url, await pair(f.url, b, "b"), iosOrigin);
  send(appA, { type: "subscribe", sessionId: "same" });
  assert.deepEqual(await next(a), { type: "watch", sessionIds: ["same"] });
  send(appB, { type: "subscribe", sessionId: "same" });
  assert.deepEqual(await next(b), { type: "watch", sessionIds: ["same"] });
  send(a, { type: "event", sessionId: "other", event: { type: "done" } });
  send(a, { type: "event", sessionId: "same", event: { type: "delta", text: "a", secret: "SECRET" } });
  assert.deepEqual(await next(appA), { type: "event", seq: 1, sessionId: "same", event: { type: "delta", text: "a" } });
  send(b, { type: "event", sessionId: "same", event: { type: "done" } });
  assert.deepEqual(await next(appB), { type: "event", seq: 2, sessionId: "same", event: { type: "done" } });
  send(appA, { type: "subscribe", sessionId: null });
  assert.deepEqual(await next(a), { type: "watch", sessionIds: [] });
  appB.close();
  assert.deepEqual(await next(b), { type: "watch", sessionIds: [] });
});

test("ask questions reach only the paired App of the same device, answers go over RPC, expired ones never reach the agent twice", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const b = await device(f.url, "b");
  const token = await pair(f.url, a, "a");
  const tokenB = await pair(f.url, b, "b");
  const appA = await app(f.url, token);
  const appB = await app(f.url, tokenB, iosOrigin);
  send(appA, { type: "subscribe", sessionId: "s1" });
  assert.deepEqual(await next(a), { type: "watch", sessionIds: ["s1"] });
  send(appB, { type: "subscribe", sessionId: "s1" });
  assert.deepEqual(await next(b), { type: "watch", sessionIds: ["s1"] });

  const question = "问".repeat(3_000);
  send(a, { type: "ask", sessionId: "s1", ask: { askId: "q1", question, options: Array.from({ length: 12 }, () => "选".repeat(300)),
    allowFreeText: true, multiple: true, createdAt: 10, secret: "SECRET" } });
  assert.deepEqual(await next(appA), { type: "ask", sessionId: "s1", ask: { askId: "q1", question: "问".repeat(2_000),
    options: Array.from({ length: 8 }, () => "选".repeat(200)), allowFreeText: true, multiple: true, createdAt: 10 } });
  // 另一台设备的 App 订阅同一会话也收不到；未认证连接更收不到。
  assert.deepEqual(inbox.get(appB)?.frames, []);
  const anonymous = await socket(f.url, "/ws/browser", { origin: androidOrigin });
  const anonymousClosed = once(anonymous, "close");
  send(anonymous, { type: "subscribe", sessionId: "s1" });
  assert.equal((await anonymousClosed)[0], 1008);
  // 未订阅的会话也要送达同一设备的 App（手机通知栏依赖它）；非法 askId 仍然丢弃。
  send(a, { type: "ask", sessionId: "unwatched", ask: { askId: "q9", question: "other", options: [],
    allowFreeText: true, createdAt: 10 } });
  assert.deepEqual(await next(appA), { type: "ask", sessionId: "unwatched", ask: { askId: "q9", question: "other",
    options: [], allowFreeText: true, createdAt: 10 } });
  // 已答/过期通知与 ask 同口径：未订阅该会话的 App 也要收到，否则收件箱会残留已答问题。
  send(a, { type: "ask.resolved", sessionId: "unwatched", askId: "q9", reason: "answered" });
  assert.deepEqual(await next(appA), { type: "ask.resolved", sessionId: "unwatched", askId: "q9", reason: "answered" });
  assert.deepEqual(inbox.get(appB)?.frames, []);
  send(a, { type: "ask", sessionId: "s1", ask: { askId: "", question: "bad", options: [], allowFreeText: true, createdAt: 10 } });
  assert.deepEqual(inbox.get(appA)?.frames, []);

  // 回答：多选按「、」拼接后走既有 RPC 通道。
  const answering = post(f.url + "/api/sessions/s1/ask", { askId: "q1", answer: ["A", "B"] }, auth(token));
  const request = await next(a);
  assert.deepEqual(request, { type: "request", id: request.id, action: "ask.answer", sessionId: "s1", askId: "q1", answer: "A、B" });
  send(a, { type: "response", id: request.id, ok: true });
  const answered = await answering;
  assert.equal(answered.status, 200);
  assert.deepEqual(await answered.json(), { ok: true });

  send(a, { type: "ask.resolved", sessionId: "s1", askId: "q1", reason: "answered" });
  assert.deepEqual(await next(appA), { type: "ask.resolved", sessionId: "s1", askId: "q1", reason: "answered" });
  assert.deepEqual(inbox.get(appB)?.frames, []);
  send(a, { type: "ask.resolved", sessionId: "s1", askId: "q1", reason: "arbitrary" });
  assert.deepEqual(inbox.get(appA)?.frames, []);

  // 过期后再答：桌面回 ask expired，HTTP 明确失败，且不再给 App 或 Agent 任何额外投递。
  const stale = post(f.url + "/api/sessions/s1/ask", { askId: "q1", answer: "B" }, auth(token));
  const retry = await next(a);
  send(a, { type: "response", id: retry.id, ok: false, error: "ask expired" });
  const staleResponse = await stale;
  assert.equal(staleResponse.status, 409);
  assert.deepEqual(await staleResponse.json(), { error: "ask expired" });
  assert.deepEqual(inbox.get(appA)?.frames, []);
  assert.deepEqual(inbox.get(a)?.frames, []);

  // 非法请求在转发前就被拦下；不鉴权直接 401。
  for (const body of [{}, { askId: "q1" }, { askId: "q1", answer: "" }, { askId: "q1", answer: ["A", 1] },
    { askId: "q1", answer: Array.from({ length: 9 }, () => "A") }, { askId: "q1", answer: "x".repeat(2_001) }]) {
    assert.equal((await post(f.url + "/api/sessions/s1/ask", body, auth(token))).status, 400);
  }
  assert.equal((await post(f.url + "/api/sessions/s1/ask", { askId: "q1", answer: "A" })).status, 401);
  assert.equal((await post(f.url + "/api/sessions/s1/ask", { askId: "q1", answer: "A" }, { ...auth(token), "content-type": "text/plain" })).status, 415);
  assert.deepEqual(inbox.get(a)?.frames, []);
});

test("origin allowlist, removed routes, and unauthorized HTTP/WS fail closed", options, async (t) => {
  const f = await fixture(t);
  const deviceWs = await device(f.url, "a");
  const token = await pair(f.url, deviceWs, "a");
  const cookie = `vela_relay=${token}`;
  for (const origin of [androidOrigin, iosOrigin]) {
    const preflight = await fetch(f.url + "/api/pair", { method: "OPTIONS", headers: { origin,
      "access-control-request-method": "POST", "access-control-request-headers": "content-type, authorization" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
    assert.equal(preflight.headers.get("access-control-allow-headers"), "Authorization, Content-Type");
    assert.equal(preflight.headers.get("access-control-allow-credentials"), null);
    const status = await fetch(f.url + "/api/status", { headers: { origin, ...auth(token) } });
    assert.equal(status.status, 200);
    assert.equal(status.headers.get("access-control-allow-origin"), origin);
  }
  for (const origin of ["https://untrusted.test", f.url, "null", "https://localhost:1234"]) {
    const rejected = await redeem(f.url, "00000000", { origin });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers.get("access-control-allow-origin"), null);
    await assert.rejects(socket(f.url, "/ws/browser", { origin }), /403/);
  }
  for (const path of ["/", "/api/devices", "/remote.html", "/assets/main.js"]) assert.equal((await fetch(f.url + path)).status, 404);
  assert.equal((await post(f.url + "/api/login", {})).status, 404);
  assert.equal((await fetch(f.url + `/api/status?token=${token}`, { headers: { cookie } })).status, 401);
  assert.equal((await fetch(f.url + "/api/sessions", { headers: { cookie } })).status, 401);
  assert.equal((await post(f.url + "/api/logout", {}, { cookie })).status, 401);
  assert.equal((await redeem(f.url, 12345678)).status, 400);
  assert.equal((await redeem(f.url, "1".repeat(40_000))).status, 413);
  assert.equal((await post(f.url + "/api/pair", {}, { "content-type": "text/plain" })).status, 415);
  await assert.rejects(createRelay({ stateFile: resolve("apps/relay/state.json") }));
  await assert.rejects(socket(f.url, "/ws/device?secret=x"), /403/);
  await assert.rejects(socket(f.url, "/ws/browser"), /403/);

  const idle = await socket(f.url, "/ws/browser", { origin: iosOrigin, cookie, ...auth(token) });
  const closed = once(idle, "close");
  for (const frame of [{ type: "subscribe", sessionId: "s" }, { type: "authenticate", token: secret() }, "x".repeat(40_000)]) {
    const ws = await socket(f.url, "/ws/browser", { origin: androidOrigin });
    const rejected = once(ws, "close");
    if (typeof frame === "string") ws.send(frame);
    else send(ws, frame);
    assert.equal((await rejected)[0], typeof frame === "string" ? 1009 : 1008);
    assert.deepEqual(inbox.get(ws)?.frames, []);
  }
  await closed;
  assert.deepEqual(inbox.get(idle)?.frames, []);
});

test("catalog, session model, and pending asks route over Bearer HTTP with offline and validation guards", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const b = await device(f.url, "b");
  const token = await pair(f.url, a, "a");
  const headers = auth(token);

  // 未鉴权一律 401；跨域仍走现有 Origin 白名单。
  assert.equal((await fetch(f.url + "/api/catalog")).status, 401);
  assert.equal((await fetch(f.url + "/api/asks")).status, 401);
  assert.equal((await post(f.url + "/api/sessions/s1/model", { providerId: "p", modelId: "m" })).status, 401);
  assert.equal((await post(f.url + "/api/sessions/s1/model", { providerId: "p", modelId: "m" }, { ...headers, origin: "https://untrusted.test" })).status, 403);

  // catalog.list：设备多发的字段（密钥 / 工具 schema / 技能正文）一律不透传。
  const catalogFrame = next(a);
  const catalog = fetch(f.url + "/api/catalog", { headers });
  const catalogRequest = await respond(a, catalogFrame, {
    models: [{ providerId: "p", modelId: "m", label: "M", providerName: "P", apiKey: "SECRET" }, { providerId: "p" }, null],
    skills: [{ name: "coder", description: "写代码", body: "SECRET" }, { description: "缺名字" }],
    tools: [{ server: "fs", name: "read", description: "读", inputSchema: { token: "SECRET" } }],
  });
  assert.deepEqual(catalogRequest, { type: "request", id: catalogRequest.id, action: "catalog.list" });
  assert.deepEqual(await (await catalog).json(), {
    models: [{ providerId: "p", modelId: "m", label: "M", providerName: "P" }],
    skills: [{ name: "coder", description: "写代码" }],
    tools: [{ server: "fs", name: "read", description: "读" }],
  });

  // ask.list：跨会话聚合待答问询，非法条目丢弃。
  const asksFrame = next(a);
  const asks = fetch(f.url + "/api/asks", { headers });
  assert.equal((await respond(a, asksFrame, { asks: [
    { sessionId: "s1", ask: { askId: "q1", question: "问", options: ["A"], allowFreeText: true, createdAt: 10, secret: "SECRET" } },
    { sessionId: "", ask: { askId: "q2" } },
  ] })).action, "ask.list");
  assert.deepEqual(await (await asks).json(), { asks: [
    { sessionId: "s1", ask: { askId: "q1", question: "问", options: ["A"], allowFreeText: true, createdAt: 10 } },
  ] });

  // session.model：合法参数按白名单字段转发，回执 ok。
  const switching = post(f.url + "/api/sessions/s1/model", { providerId: "p", modelId: "m" }, headers);
  const switchFrame = await next(a);
  assert.deepEqual(switchFrame, { type: "request", id: switchFrame.id, action: "session.model", sessionId: "s1", providerId: "p", modelId: "m" });
  send(a, { type: "response", id: switchFrame.id, ok: true });
  const switched = await switching;
  assert.equal(switched.status, 200);
  assert.deepEqual(await switched.json(), { ok: true });

  // 非法参数在转发前拦下；设备拒绝映射 400，未知错误映射 502。
  for (const body of [{}, { providerId: "p" }, { providerId: "", modelId: "m" }, { providerId: "p", modelId: "x".repeat(201) },
    { providerId: "p", modelId: "m", extra: 1 }]) {
    assert.equal((await post(f.url + "/api/sessions/s1/model", body, headers)).status, 400);
  }
  assert.equal((await post(f.url + "/api/sessions/s1/model", { providerId: "p", modelId: "m" }, { ...headers, "content-type": "text/plain" })).status, 415);
  const rejectedModel = post(f.url + "/api/sessions/s1/model", { providerId: "p", modelId: "m" }, headers);
  const modelReject = await next(a);
  send(a, { type: "response", id: modelReject.id, ok: false, error: "model unavailable" });
  const rejected = await rejectedModel;
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), { error: "model unavailable" });
  const failedModel = post(f.url + "/api/sessions/s1/model", { providerId: "p", modelId: "m" }, headers);
  const modelFailure = await next(a);
  send(a, { type: "response", id: modelFailure.id, ok: false, error: "boom" });
  assert.equal((await failedModel).status, 502);
  assert.deepEqual(inbox.get(a)?.frames, []);

  // 设备离线：三个新接口都是 503，不排队等待。
  const headersB = auth(await pair(f.url, b, "b"));
  const closed = once(b, "close");
  b.close();
  await closed;
  assert.equal((await fetch(f.url + "/api/catalog", { headers: headersB })).status, 503);
  assert.equal((await fetch(f.url + "/api/asks", { headers: headersB })).status, 503);
  assert.equal((await post(f.url + "/api/sessions/s1/model", { providerId: "p", modelId: "m" }, headersB)).status, 503);
});

test("desktop read-only rejection maps to 403 without affecting other requests", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const headers = auth(await pair(f.url, a, "a"));

  // 桌面只读拒绝：403 + read-only，与配对失效（401）区分开。
  const sending = post(f.url + "/api/sessions/s1/messages", { text: "hello" }, headers);
  const request = await next(a);
  assert.equal(request.action, "message.send");
  send(a, { type: "response", id: request.id, ok: false, error: "read-only" });
  const rejected = await sending;
  assert.equal(rejected.status, 403);
  assert.deepEqual(await rejected.json(), { error: "read-only" });

  // 同一配对的只读请求不受影响：中继不缓存、不推断档位。
  const listing = fetch(f.url + "/api/sessions", { headers });
  assert.equal((await respond(a, next(a), { sessions: [{ id: "s1", title: "T" }], workspaces: [] })).action, "sessions.list");
  assert.equal((await listing).status, 200);
});

test("device access change closes the App connection but keeps the pairing", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  // 桌面每次上线都会声明档位：首次声明只写缓存给 App 读，不断开已有连接。
  send(a, { type: "device.access", access: "operate" });
  await issueCode(a);
  const token = await pair(f.url, a, "a");
  const phone = await app(f.url, token, androidOrigin, true, "operate");
  assert.deepEqual(await (await fetch(f.url + "/api/status", { headers: auth(token) })).json(),
    { online: true, paired: true, deviceId: "a", access: "operate" });
  const closed = once(phone, "close");
  send(a, { type: "device.access", access: "view" });
  assert.equal((await closed)[0], 1008);
  // 中继只断开连接：配对令牌仍然有效，手机可重连继续读，并按新档位渲染。
  const status = await fetch(f.url + "/api/status", { headers: auth(token) });
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { online: true, paired: true, deviceId: "a", access: "view" });
});

test("the first status frame replays the cached access tier to an App that connects later", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const b = await device(f.url, "b");
  const quiet = await device(f.url, "c");
  // 桌面先上线并声明档位，手机后配对：只能靠认证后的首帧拿到档位，否则界面一直停在「正在同步桌面权限」。
  send(a, { type: "device.access", access: "view" });
  send(b, { type: "device.access", access: "operate" });
  const tokenA = await pair(f.url, a, "a");
  const tokenB = await pair(f.url, b, "b");
  const tokenC = await pair(f.url, quiet, "c");

  const phoneA = await app(f.url, tokenA, androidOrigin, true, "view");
  const phoneB = await app(f.url, tokenB, iosOrigin, true, "operate");
  // 缓存按 deviceId 隔离：另一台设备的档位不会串到这台手机上。
  assert.deepEqual(inbox.get(phoneA)?.frames, []);
  assert.deepEqual(inbox.get(phoneB)?.frames, []);

  // 桌面尚未声明：首帧省略 access，绝不默认成 operate。
  const phoneC = await socket(f.url, "/ws/browser", { origin: androidOrigin });
  send(phoneC, { type: "authenticate", token: tokenC });
  const firstC = await next(phoneC);
  assert.equal(firstC.type, "status");
  assert.equal(firstC.online, true);
  assert.equal(firstC.access, undefined);
  assert.notEqual(firstC.access, "operate");

  // 档位变化后旧连接被断开，重连的首帧给的是新值而不是旧缓存。
  const closedA = once(phoneA, "close");
  send(a, { type: "device.access", access: "operate" });
  assert.equal((await closedA)[0], 1008);
  const reconnectedA = await app(f.url, tokenA, androidOrigin, true, "operate");
  assert.deepEqual(inbox.get(reconnectedA)?.frames, []);
  assert.deepEqual(inbox.get(phoneB)?.frames, []);
});

test("an offline device reports no access tier even when a tier was cached while online", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  send(a, { type: "device.access", access: "operate" });
  const token = await pair(f.url, a, "a");
  // 在线时缓存照样回放：手机据此渲染可写。
  assert.deepEqual(await (await fetch(f.url + "/api/status", { headers: auth(token) })).json(),
    { online: true, paired: true, deviceId: "a", access: "operate" });

  const closed = once(a, "close");
  a.close();
  await closed;

  // 桌面离线后缓存已不代表当前可写：HTTP 与 WS 首帧都省略 access，手机落 unknown 而不是显示可写输入框。
  assert.deepEqual(await (await fetch(f.url + "/api/status", { headers: auth(token) })).json(),
    { online: false, paired: true, deviceId: "a" });
  const phone = await socket(f.url, "/ws/browser", { origin: androidOrigin });
  send(phone, { type: "authenticate", token });
  const first = await next(phone);
  assert.equal(first.type, "status");
  assert.equal(first.online, false);
  assert.equal(first.access, undefined);
});

test("task and archive endpoints forward to the paired device and return its payloads", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const headers = auth(await pair(f.url, a, "a"));

  const listing = fetch(f.url + "/api/tasks", { headers });
  const listRequest = next(a);
  assert.deepEqual(await respond(a, listRequest, { tasks: [{ id: "t1", title: "Ship", status: "idle", updatedAt: 10 }] }),
    { type: "request", id: (await listRequest).id, action: "tasks.list" });
  const listed = await listing;
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), { tasks: [{ id: "t1", title: "Ship", status: "idle", updatedAt: 10 }] });

  const detail = fetch(f.url + "/api/tasks/t1", { headers });
  const detailFrame = await respond(a, next(a),
    { task: { id: "t1", title: "Ship", goal: "do", status: "idle" }, planState: { status: "pending", blockedReason: "plan_not_approved" } });
  assert.equal(detailFrame.action, "tasks.get");
  assert.equal(detailFrame.taskId, "t1");
  assert.deepEqual(await (await detail).json(),
    { task: { id: "t1", title: "Ship", goal: "do", status: "idle" }, planState: { status: "pending", blockedReason: "plan_not_approved" } });

  const starting = fetch(f.url + "/api/tasks/t1/start", { method: "POST", headers });
  const startFrame = await respond(a, next(a), { taskId: "t1" });
  assert.equal(startFrame.action, "tasks.start");
  assert.equal(startFrame.taskId, "t1");
  assert.deepEqual(await (await starting).json(), { ok: true, taskId: "t1" });

  const accepting = fetch(f.url + "/api/tasks/t1/accept", { method: "POST", headers });
  const acceptFrame = await respond(a, next(a), { taskId: "t1" });
  assert.equal(acceptFrame.action, "tasks.accept");
  assert.equal(acceptFrame.taskId, "t1");
  assert.deepEqual(await (await accepting).json(), { ok: true, taskId: "t1" });

  // 归档没有请求体，因此不要求 JSON 头；中继原样回传桌面的归档结果。
  const archiving = fetch(f.url + "/api/sessions/s1/archive", { method: "POST", headers });
  const archiveFrame = await respond(a, next(a), { sessionId: "s1", archived: true });
  assert.equal(archiveFrame.action, "sessions.archive");
  assert.equal(archiveFrame.sessionId, "s1");
  assert.deepEqual(await (await archiving).json(), { sessionId: "s1", archived: true });
});

test("task gates and archive visibility keep the desktop wording, read-only maps to 403", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const headers = auth(await pair(f.url, a, "a"));
  const rejected = async (response: Promise<Response>, request: Promise<Record<string, unknown>>, error: string) => {
    const frame = await request;
    send(a, { type: "response", id: frame.id, ok: false, error });
    return response;
  };

  const dependency = await rejected(fetch(f.url + "/api/tasks/t1/start", { method: "POST", headers }), next(a), "前置任务未完成：t0");
  assert.equal(dependency.status, 409);
  assert.deepEqual(await dependency.json(), { error: "前置任务未完成：t0" });

  const plan = await rejected(fetch(f.url + "/api/tasks/t1/accept", { method: "POST", headers }), next(a), "plan_not_approved");
  assert.equal(plan.status, 409);
  assert.deepEqual(await plan.json(), { error: "plan_not_approved" });

  const ghost = await rejected(fetch(f.url + "/api/tasks/ghost", { headers }), next(a), "task unavailable");
  assert.equal(ghost.status, 404);
  assert.deepEqual(await ghost.json(), { error: "task unavailable" });

  const hidden = await rejected(fetch(f.url + "/api/sessions/hidden/archive", { method: "POST", headers }), next(a), "session unavailable");
  assert.equal(hidden.status, 400);
  assert.deepEqual(await hidden.json(), { error: "session unavailable" });

  const readonly = await rejected(fetch(f.url + "/api/tasks/t1/start", { method: "POST", headers }), next(a), "read-only");
  assert.equal(readonly.status, 403);
  assert.deepEqual(await readonly.json(), { error: "read-only" });
});

test("task endpoints need pairing, reject unknown paths, and never gate on the cached access tier", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const headers = auth(await pair(f.url, a, "a"));
  const routes: Array<[string, string]> = [["/api/tasks", "GET"], ["/api/tasks/t1", "GET"], ["/api/tasks/t1/start", "POST"],
    ["/api/tasks/t1/accept", "POST"], ["/api/sessions/s1/archive", "POST"]];
  for (const [path, method] of routes) assert.equal((await fetch(f.url + path, { method })).status, 401, `${method} ${path}`);
  assert.deepEqual(inbox.get(a)?.frames, []);

  for (const [path, method] of [["/api/tasks", "POST"], ["/api/tasks/t1/stop", "POST"], ["/api/tasks/t1/start", "GET"],
    ["/api/sessions/s1/archive", "GET"], ["/api/tasks/t1/start/extra", "POST"]] as Array<[string, string]>) {
    assert.equal((await fetch(f.url + path, { method, headers })).status, 404, `${method} ${path}`);
  }
  assert.deepEqual(inbox.get(a)?.frames, []);

  // 中继只缓存档位供 App 显示：桌面声明 view 后写动作仍照常转发，是否放行由桌面判定。
  send(a, { type: "device.access", access: "view" });
  const starting = fetch(f.url + "/api/tasks/t1/start", { method: "POST", headers });
  const frame = await next(a);
  assert.equal(frame.action, "tasks.start");
  send(a, { type: "response", id: frame.id, ok: false, error: "read-only" });
  const denied = await starting;
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: "read-only" });
});

test("work item endpoints forward read-only queries and rebuild whitelisted payloads", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const headers = auth(await pair(f.url, a, "a"));

  // 列表：分页参数原样转发（limit 保持 number），桌面多发的目录、链接与密钥一律不出中继。
  const listing = fetch(f.url + "/api/work-items?cursor=page2&limit=5", { headers });
  const listFrame = await next(a);
  assert.deepEqual(listFrame, { type: "request", id: listFrame.id, action: "work.items.list", cursor: "page2", limit: 5 });
  send(a, { type: "response", id: listFrame.id, ok: true, data: {
    accountScope: "0a1b2c3d",
    items: [
      { id: "w1", title: "上线汇报", status: "advancing", ownerName: "Ann", dueAt: 10, projectHint: "vela",
        updatedAt: 20, hasSession: true, workspacePath: "/Users/secret", url: "https://lark/secret", apiKey: "SECRET", goal: "SECRET" },
      { id: "", title: "缺 id" },
      { id: "w2", title: 7 },
      null,
    ],
    nextCursor: "page3",
    auto: { autoAdvance: true, hasWorkspace: true, collecting: false,
      lastRun: { at: 30, ok: true, itemsNew: 2, error: null, chatCount: 99, workspacePath: "/Users/secret" },
      dayPolicyNote: "今天不是工作日", ownerOpenId: "ou_SECRET" },
  } });
  const listed = await listing;
  assert.equal(listed.status, 200);
  const feed = await listed.json();
  assert.deepEqual(feed, {
    accountScope: "0a1b2c3d",
    items: [{ id: "w1", title: "上线汇报", status: "advancing", ownerName: "Ann", dueAt: 10, projectHint: "vela",
      updatedAt: 20, hasSession: true, upstreamStatus: null, upstreamActive: null }],
    nextCursor: "page3",
    auto: { autoAdvance: true, hasWorkspace: true, collecting: false,
      lastRun: { at: 30, ok: true, itemsNew: 2, error: null }, dayPolicyNote: "今天不是工作日" },
  });
  assert.equal(JSON.stringify(feed).includes("SECRET"), false);
  assert.equal(JSON.stringify(feed).includes("/Users/"), false);

  // 不传分页参数时不下发任何分页字段。
  const plain = fetch(f.url + "/api/work-items", { headers });
  const plainFrame = await next(a);
  assert.deepEqual(plainFrame, { type: "request", id: plainFrame.id, action: "work.items.list" });
  send(a, { type: "response", id: plainFrame.id, ok: true, data: { accountScope: "0a1b2c3d", items: [], nextCursor: null,
    auto: { autoAdvance: false, hasWorkspace: false, collecting: false, lastRun: null, dayPolicyNote: null } } });
  assert.deepEqual(await (await plain).json(), { accountScope: "0a1b2c3d", items: [], nextCursor: null,
    auto: { autoAdvance: false, hasWorkspace: false, collecting: false, lastRun: null, dayPolicyNote: null } });

  // 状态筛选：合法值透传到 work.items.list，与 cursor 同传互不影响。
  const emptyFeed = { accountScope: "0a1b2c3d", items: [], nextCursor: null,
    auto: { autoAdvance: false, hasWorkspace: false, collecting: false, lastRun: null, dayPolicyNote: null } };
  const filtered = fetch(f.url + "/api/work-items?status=todo&cursor=page9", { headers });
  const filteredFrame = await next(a);
  assert.deepEqual(filteredFrame, { type: "request", id: filteredFrame.id, action: "work.items.list",
    cursor: "page9", status: "todo" });
  send(a, { type: "response", id: filteredFrame.id, ok: true, data: emptyFeed });
  assert.equal((await filtered).status, 200);
  const allOnly = fetch(f.url + "/api/work-items?status=all", { headers });
  const allFrame = await next(a);
  assert.deepEqual(allFrame, { type: "request", id: allFrame.id, action: "work.items.list", status: "all" });
  send(a, { type: "response", id: allFrame.id, ok: true, data: emptyFeed });
  assert.equal((await allOnly).status, 200);

  // 详情：摘要 + 目标 + 原因码 + 来源摘要，来源里的 id/url/sourceId 不外泄。
  const detail = fetch(f.url + "/api/work-items/w1", { headers });
  const detailFrame = await next(a);
  assert.deepEqual(detailFrame, { type: "request", id: detailFrame.id, action: "work.items.get", itemId: "w1" });
  send(a, { type: "response", id: detailFrame.id, ok: true, data: {
    item: { id: "w1", title: "上线汇报", status: "waiting_user", ownerName: null, dueAt: null, projectHint: null,
      updatedAt: 20, hasSession: true, goal: "整理上线", blockedReason: "dir_missing",
      workspacePath: "/Users/secret", sessionId: "s1", firstSeenAt: 1,
      sources: [
        { kind: "chat", name: "项目群", authorName: "Ann", sentAt: 10, excerpt: "麻烦跟进", id: "src1",
          url: "https://lark/secret", sourceId: "oc_SECRET", extra: "SECRET" },
        { kind: "unknown", name: "无来源" },
        null,
      ] },
    session: { sessionId: "s1", state: "waiting_approval", title: "推进上线", lastActivityAt: 40, note: null,
      runActive: true, workspacePath: "/Users/secret", apiKey: "SECRET" },
    workspacePath: "/Users/secret", apiKey: "SECRET" } });
  const detailed = await detail;
  assert.equal(detailed.status, 200);
  const detailBody = await detailed.json();
  assert.deepEqual(detailBody, {
    item: { id: "w1", title: "上线汇报", status: "waiting_user", ownerName: null, dueAt: null, projectHint: null,
      updatedAt: 20, hasSession: true, upstreamStatus: null, upstreamActive: null,
      goal: "整理上线", blockedReason: "dir_missing",
      sources: [{ kind: "chat", name: "项目群", authorName: "Ann", sentAt: 10, excerpt: "麻烦跟进" }] },
    session: { sessionId: "s1", state: "waiting_approval", title: "推进上线", lastActivityAt: 40, note: null },
  });
  assert.equal(JSON.stringify(detailBody).includes("SECRET"), false);
  assert.equal(JSON.stringify(detailBody).includes("/Users/"), false);

  // 字段缺失/枚举外的降级：状态退回 todo，会话状态标 unknown，不猜是否在跑。
  const bare = fetch(f.url + "/api/work-items/w2", { headers });
  const bareFrame = await next(a);
  send(a, { type: "response", id: bareFrame.id, ok: true, data: { item: { id: "w2", title: "待推进", status: "weird" },
    session: { sessionId: "gone", state: "?" } } });
  assert.deepEqual(await (await bare).json(), {
    item: { id: "w2", title: "待推进", status: "todo", ownerName: null, dueAt: null, projectHint: null, updatedAt: 0,
      hasSession: false, upstreamStatus: null, upstreamActive: null, goal: "", blockedReason: null, sources: [] },
    session: { sessionId: "gone", state: "unknown", title: null, lastActivityAt: null, note: null },
  });

  // 桌面回执缺 auto / 缺 item：按 502 处理，不伪造空列表或空详情。
  const brokenFeed = fetch(f.url + "/api/work-items", { headers });
  const brokenFeedFrame = await next(a);
  send(a, { type: "response", id: brokenFeedFrame.id, ok: true, data: { accountScope: "0a1b2c3d", items: [] } });
  const badFeed = await brokenFeed;
  assert.equal(badFeed.status, 502);
  assert.deepEqual(await badFeed.json(), { error: "request unavailable" });
  const brokenDetail = fetch(f.url + "/api/work-items/w1", { headers });
  const brokenDetailFrame = await next(a);
  send(a, { type: "response", id: brokenDetailFrame.id, ok: true, data: { session: null } });
  assert.equal((await brokenDetail).status, 502);
});

test("work item upstream fields and reason codes pass the whitelist without business parsing", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const headers = auth(await pair(f.url, a, "a"));
  const emptyFeed = (items: unknown[]) => ({ accountScope: "0a1b2c3d", items, nextCursor: null,
    auto: { autoAdvance: false, hasWorkspace: false, collecting: false, lastRun: null, dayPolicyNote: null } });

  // 列表：合法值原样透出；超长/类型不对置 null；40 字符边界仍透出（只按字符数收敛，不判断业务含义）。
  const listing = fetch(f.url + "/api/work-items", { headers });
  const listFrame = await next(a);
  send(a, { type: "response", id: listFrame.id, ok: true, data: emptyFeed([
    { id: "w1", title: "进行中", status: "advancing", upstreamStatus: "进行中", upstreamActive: true },
    { id: "w2", title: "超长与字符串布尔", status: "todo", upstreamStatus: "状".repeat(41), upstreamActive: "false" },
    { id: "w3", title: "类型不对", status: "todo", upstreamStatus: 42, upstreamActive: 1,
      workspacePath: "/Users/secret", apiKey: "SECRET" },
    { id: "w4", title: "边界", status: "todo", upstreamStatus: "状".repeat(40), upstreamActive: false },
  ]) });
  const listed = await listing;
  assert.equal(listed.status, 200);
  const feedBody = await listed.json() as { items: Array<Record<string, unknown>> };
  assert.deepEqual(feedBody.items.map((item: Record<string, unknown>) => [item.upstreamStatus, item.upstreamActive]),
    [["进行中", true], [null, null], [null, null], ["状".repeat(40), false]]);
  assert.equal(JSON.stringify(feedBody).includes("SECRET"), false);
  assert.equal(JSON.stringify(feedBody).includes("/Users/"), false);

  // 详情：upstream_inactive 原样返回；旧拼接串与白名单外的原文一律归 run_failed，中继不解析业务文案。
  const cases: Array<[unknown, string | null]> = [
    ["upstream_inactive", "upstream_inactive"],
    ["upstream_inactive:已结束", "run_failed"],
    ["owner_unknown", "owner_unknown"],
    ["/Users/secret/run.log", "run_failed"],
    ["", null],
    [null, null],
  ];
  for (const [reason, expected] of cases) {
    const detail = fetch(f.url + "/api/work-items/w1", { headers });
    const detailFrame = await next(a);
    send(a, { type: "response", id: detailFrame.id, ok: true, data: {
      item: { id: "w1", title: "上线汇报", status: "waiting_user", upstreamStatus: "已结束", upstreamActive: false,
        blockedReason: reason, workspacePath: "/Users/secret", apiKey: "SECRET" },
      session: null,
    } });
    const detailBody = await (await detail).json() as { item: Record<string, unknown> };
    assert.equal(detailBody.item.blockedReason, expected, String(reason));
    assert.deepEqual([detailBody.item.upstreamStatus, detailBody.item.upstreamActive], ["已结束", false]);
    assert.equal(JSON.stringify(detailBody).includes("SECRET"), false);
    assert.equal(JSON.stringify(detailBody).includes("/Users/"), false);
  }
});

test("work item endpoints need pairing, validate paging, and map desktop rejections", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const b = await device(f.url, "b");
  const headers = auth(await pair(f.url, a, "a"));

  // 未配对：401，且不会向桌面发任何请求。
  assert.equal((await fetch(f.url + "/api/work-items")).status, 401);
  assert.equal((await fetch(f.url + "/api/work-items/w1")).status, 401);
  assert.deepEqual(inbox.get(a)?.frames, []);

  // 非法分页与非法 id 在转发前拦下。
  const emptyCursor = await fetch(f.url + "/api/work-items?cursor=", { headers });
  assert.equal(emptyCursor.status, 400);
  assert.deepEqual(await emptyCursor.json(), { error: "invalid cursor" });
  assert.equal((await fetch(f.url + "/api/work-items?cursor=" + "x".repeat(513), { headers })).status, 400);
  for (const limit of ["0", "51", "abc", "", "5.5"]) {
    const response = await fetch(f.url + `/api/work-items?limit=${limit}`, { headers });
    assert.equal(response.status, 400, `limit=${limit}`);
    assert.deepEqual(await response.json(), { error: "invalid request" });
  }
  // status 只接受 WorkItemStatusGroup 五值；非法值由中继先拦下，不依赖桌面报错。
  for (const status of ["bogus", "", "x".repeat(33), "TODO", "advancing,todo"]) {
    const response = await fetch(f.url + `/api/work-items?status=${status}`, { headers });
    assert.equal(response.status, 400, `status=${status}`);
    assert.deepEqual(await response.json(), { error: "invalid request" });
  }
  // 非法 status 与合法分页组合同样整条拒绝，不转发。
  assert.equal((await fetch(f.url + "/api/work-items?cursor=page2&status=bogus", { headers })).status, 400);
  for (const path of ["a%2Fb", "x".repeat(129), "%E0%A4%A"]) {
    const response = await fetch(f.url + "/api/work-items/" + path, { headers });
    assert.equal(response.status, 400, path);
    assert.deepEqual(await response.json(), { error: "invalid request" });
  }
  assert.deepEqual(inbox.get(a)?.frames, []);

  // 只开放 GET；多段路径与写方法都是 404。
  for (const [path, method] of [["/api/work-items", "POST"], ["/api/work-items/w1", "POST"],
    ["/api/work-items/w1/start", "GET"]] as Array<[string, string]>) {
    assert.equal((await fetch(f.url + path, { method, headers })).status, 404, `${method} ${path}`);
  }
  assert.deepEqual(inbox.get(a)?.frames, []);

  const rejected = async (response: Promise<Response>, request: Promise<Record<string, unknown>>, error: string) => {
    const frame = await request;
    send(a, { type: "response", id: frame.id, ok: false, error });
    return response;
  };
  const ghost = await rejected(fetch(f.url + "/api/work-items/ghost", { headers }), next(a), "work_item_unavailable");
  assert.equal(ghost.status, 404);
  assert.deepEqual(await ghost.json(), { error: "work_item_unavailable" });

  const badCursor = await rejected(fetch(f.url + "/api/work-items?cursor=stale", { headers }), next(a), "invalid cursor");
  assert.equal(badCursor.status, 400);
  assert.deepEqual(await badCursor.json(), { error: "invalid cursor" });

  // 未登录飞书是桌面登录态前置条件：沿用任务动作的「原文 + 409」口径。
  const loggedOut = await rejected(fetch(f.url + "/api/work-items", { headers }), next(a), "lark_not_logged_in");
  assert.equal(loggedOut.status, 409);
  assert.deepEqual(await loggedOut.json(), { error: "lark_not_logged_in" });

  const invalid = await rejected(fetch(f.url + "/api/work-items", { headers }), next(a), "invalid request");
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: "invalid request" });

  const unavailable = await rejected(fetch(f.url + "/api/work-items", { headers }), next(a), "work items unavailable");
  assert.equal(unavailable.status, 502);
  assert.deepEqual(await unavailable.json(), { error: "request unavailable" });

  // 只读动作不该出现档位拒绝：真出现按 502，不映射 403 让手机误判权限。
  const readonly = await rejected(fetch(f.url + "/api/work-items/w1", { headers }), next(a), "read-only");
  assert.equal(readonly.status, 502);
  assert.deepEqual(await readonly.json(), { error: "request unavailable" });

  // 桌面离线：与 tasks 一致 503，不排队等待。
  const headersB = auth(await pair(f.url, b, "b"));
  const closed = once(b, "close");
  b.close();
  await closed;
  assert.equal((await fetch(f.url + "/api/work-items", { headers: headersB })).status, 503);
  assert.equal((await fetch(f.url + "/api/work-items/w1", { headers: headersB })).status, 503);
});

test("work item write actions forward whitelisted fields, skip JSON headers, and map desktop rejections", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const b = await device(f.url, "b");
  const headers = auth(await pair(f.url, a, "a"));

  // 未配对：三个写动作与记忆接口都是 401，且不会向桌面发任何请求。
  for (const [path, method] of [["/api/work-items/w1/complete", "POST"], ["/api/work-items/w1/kind", "POST"],
    ["/api/work-items/w1/delete", "POST"], ["/api/work-memory", "GET"], ["/api/work-memory", "POST"],
    ["/api/work-memory/m1/remove", "POST"]] as Array<[string, string]>) {
    assert.equal((await fetch(f.url + path, { method, headers: { "content-type": "application/json" } })).status, 401, `${method} ${path}`);
  }
  assert.deepEqual(inbox.get(a)?.frames, []);

  // 方法不允许：只读接口不接受 POST，写动作不接受 GET，多段路径与未知动作都是 404。
  for (const [path, method] of [["/api/work-items/w1/complete", "GET"], ["/api/work-items/w1/kind", "GET"],
    ["/api/work-items/w1/delete", "GET"], ["/api/work-items", "POST"], ["/api/work-items/w1/start", "POST"],
    ["/api/work-memory/m1/remove", "GET"], ["/api/work-memory", "PUT"], ["/api/work-memory/m1", "POST"],
    ["/api/work-memory/m1/remove/extra", "POST"]] as Array<[string, string]>) {
    assert.equal((await fetch(f.url + path, { method, headers })).status, 404, `${method} ${path}`);
  }
  assert.deepEqual(inbox.get(a)?.frames, []);

  // 非法 id 与非法 kind 在转发前拦下。
  for (const path of ["a%2Fb", "x".repeat(129), "%E0%A4%A"]) {
    const response = await fetch(f.url + `/api/work-items/${path}/complete`, { method: "POST", headers });
    assert.equal(response.status, 400, path);
    assert.deepEqual(await response.json(), { error: "invalid request" });
  }
  for (const body of [{}, { kind: "other" }, { kind: 1 }, { kind: "code", extra: 1 }, { kind: ["code"] }]) {
    assert.equal((await post(f.url + "/api/work-items/w1/kind", body, headers)).status, 400, JSON.stringify(body));
  }
  assert.equal((await post(f.url + "/api/work-items/w1/kind", { kind: "code" },
    { ...headers, "content-type": "text/plain" })).status, 415);
  assert.deepEqual(inbox.get(a)?.frames, []);

  // 完成：没有请求体也不要求 JSON 头，只回 ok + 白名单状态。
  const completing = fetch(f.url + "/api/work-items/w1/complete", { method: "POST", headers });
  const completeFrame = await next(a);
  assert.deepEqual(completeFrame, { type: "request", id: completeFrame.id, action: "work.items.complete", itemId: "w1" });
  send(a, { type: "response", id: completeFrame.id, ok: true, data: { ok: true, status: "done", workspacePath: "/Users/secret" } });
  const completed = await completing;
  assert.equal(completed.status, 200);
  assert.deepEqual(await completed.json(), { ok: true, status: "done" });

  // 分类：只转发枚举值，回执固定 ok。
  const reclassifying = post(f.url + "/api/work-items/w1/kind", { kind: "daily" }, headers);
  const kindFrame = await next(a);
  assert.deepEqual(kindFrame, { type: "request", id: kindFrame.id, action: "work.items.set-kind", itemId: "w1", kind: "daily" });
  send(a, { type: "response", id: kindFrame.id, ok: true, data: { ok: true, item: { workspacePath: "/Users/secret" } } });
  assert.deepEqual(await (await reclassifying).json(), { ok: true });

  // 删除：无请求体，回执只回 ok。
  const deleting = fetch(f.url + "/api/work-items/w1/delete", { method: "POST", headers });
  const deleteFrame = await next(a);
  assert.deepEqual(deleteFrame, { type: "request", id: deleteFrame.id, action: "work.items.delete", itemId: "w1" });
  send(a, { type: "response", id: deleteFrame.id, ok: true, data: { ok: true, tombstone: "SECRET" } });
  assert.deepEqual(await (await deleting).json(), { ok: true });

  const rejected = async (response: Promise<Response>, request: Promise<Record<string, unknown>>, error: string) => {
    const frame = await request;
    send(a, { type: "response", id: frame.id, ok: false, error });
    return response;
  };
  // 只读档位：403（手机据此显示「档位不足」），与配对失效（401）区分。
  const readonly = await rejected(fetch(f.url + "/api/work-items/w1/complete", { method: "POST", headers }), next(a), "read-only");
  assert.equal(readonly.status, 403);
  assert.deepEqual(await readonly.json(), { error: "read-only" });
  // 他人/不存在任务同一回执：404。
  const ghost = await rejected(fetch(f.url + "/api/work-items/ghost/delete", { method: "POST", headers }), next(a), "work_item_unavailable");
  assert.equal(ghost.status, 404);
  assert.deepEqual(await ghost.json(), { error: "work_item_unavailable" });
  // 未登录飞书沿用 /api/work-items 的 409 口径。
  const loggedOut = await rejected(post(f.url + "/api/work-items/w1/kind", { kind: "code" }, headers), next(a), "lark_not_logged_in");
  assert.equal(loggedOut.status, 409);
  assert.deepEqual(await loggedOut.json(), { error: "lark_not_logged_in" });
  // 其它失败不把桌面内部文案带给手机。
  const failed = await rejected(fetch(f.url + "/api/work-items/w1/complete", { method: "POST", headers }), next(a), "boom");
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: "request unavailable" });

  // 桌面离线：写动作和记忆接口都是 503，不排队等待。
  const headersB = auth(await pair(f.url, b, "b"));
  const closed = once(b, "close");
  b.close();
  await closed;
  for (const [path, method] of [["/api/work-items/w1/complete", "POST"], ["/api/work-items/w1/kind", "POST"],
    ["/api/work-items/w1/delete", "POST"], ["/api/work-memory", "GET"], ["/api/work-memory/m1/remove", "POST"]] as Array<[string, string]>) {
    assert.equal((await fetch(f.url + path, { method, headers: { ...headersB, "content-type": "application/json" } })).status, 503,
      `${method} ${path}`);
  }
});

test("work memory endpoints rebuild whitelisted payloads and pass business failures through", options, async (t) => {
  const f = await fixture(t);
  const a = await device(f.url, "a");
  const headers = auth(await pair(f.url, a, "a"));

  // 列表：条目与目录只回 token/相对标签，绝对路径与额外字段不出中继。
  const listing = fetch(f.url + "/api/work-memory", { headers });
  const listFrame = await next(a);
  assert.deepEqual(listFrame, { type: "request", id: listFrame.id, action: "work.memory.list" });
  send(a, { type: "response", id: listFrame.id, ok: true, data: {
    entries: [
      { id: "m1", projectName: " vela ", aliases: ["zn", "", 7], currentVersion: "1.0.0", enabled: true,
        dirToken: "0123456789abcdef", dirLabel: "vela-web", workspacePath: "/Users/secret", note: "SECRET" },
      { id: "m2", projectName: "other", aliases: "SECRET", dirToken: "not-a-token", dirLabel: "/Users/secret" },
      { id: "", projectName: "缺 id", dirToken: "0123456789abcdef" },
      { id: "m3", projectName: "   ", dirToken: "0123456789abcdef" },
      null,
    ],
    roots: [
      { token: "fedcba9876543210", label: "", root: "/Users/secret", children: [
        { token: "0123456789abcdef", label: "vela-web", children: [{ token: "bad", label: "忽略" }] },
        { token: "bad", label: "忽略" },
      ] },
      { token: "bad", label: "忽略" },
    ],
    workspacePath: "/Users/secret",
  } });
  const listed = await listing;
  assert.equal(listed.status, 200);
  const body = await listed.json();
  assert.deepEqual(body, {
    entries: [
      { id: "m1", projectName: "vela", aliases: ["zn"], currentVersion: "1.0.0", enabled: true,
        dirToken: "0123456789abcdef", dirLabel: "vela-web" },
      { id: "m2", projectName: "other", aliases: [], currentVersion: null, enabled: true, dirToken: null, dirLabel: null },
    ],
    roots: [{ token: "fedcba9876543210", label: "", children: [{ token: "0123456789abcdef", label: "vela-web" }] }],
  });
  assert.equal(JSON.stringify(body).includes("SECRET"), false);
  assert.equal(JSON.stringify(body).includes("/Users/"), false);

  // 保存：白名单字段透传，回执只回 ok，不把条目里的路径带回去。
  const saving = post(f.url + "/api/work-memory", { memoryId: "m1", projectName: "vela",
    aliases: ["zn"], currentVersion: "1.0.1", enabled: false, dirToken: "0123456789abcdef" }, headers);
  const saveFrame = await next(a);
  assert.deepEqual(saveFrame, { type: "request", id: saveFrame.id, action: "work.memory.save", memoryId: "m1",
    projectName: "vela", aliases: ["zn"], currentVersion: "1.0.1", enabled: false, dirToken: "0123456789abcdef" });
  send(a, { type: "response", id: saveFrame.id, ok: true, data: { ok: true,
    entry: { id: "m1", projectName: "vela", workspacePath: "/Users/secret" } } });
  assert.deepEqual(await (await saving).json(), { ok: true });

  // 目录 token 失效/越界是业务结果：帧成功、HTTP 200、ok:false 原样透传。
  const deniedSave = post(f.url + "/api/work-memory", { projectName: "vela", dirToken: "0123456789abcdef" }, headers);
  const deniedFrame = await next(a);
  assert.deepEqual(deniedFrame, { type: "request", id: deniedFrame.id, action: "work.memory.save",
    projectName: "vela", dirToken: "0123456789abcdef" });
  send(a, { type: "response", id: deniedFrame.id, ok: true, data: { ok: false, error: "dir_not_allowed" } });
  const denied = await deniedSave;
  assert.equal(denied.status, 200);
  assert.deepEqual(await denied.json(), { ok: false, error: "dir_not_allowed" });

  // 非法入参与额外字段在转发前拦下。
  for (const body of [{}, { projectName: "vela" }, { projectName: "  ", dirToken: "0123456789abcdef" },
    { projectName: "x".repeat(81), dirToken: "0123456789abcdef" },
    { projectName: "vela", dirToken: "/Users/secret" }, { projectName: "vela", dirToken: "0123456789ABCDEF" },
    { projectName: "vela", dirToken: "0123456789abcdef", workspacePath: "/Users/secret" },
    { projectName: "vela", dirToken: "0123456789abcdef", aliases: "SECRET" },
    { projectName: "vela", dirToken: "0123456789abcdef", aliases: Array.from({ length: 21 }, () => "a") },
    { projectName: "vela", dirToken: "0123456789abcdef", enabled: "yes" },
    { projectName: "vela", dirToken: "0123456789abcdef", currentVersion: 3 },
    { projectName: "vela", dirToken: "0123456789abcdef", memoryId: "" }]) {
    assert.equal((await post(f.url + "/api/work-memory", body, headers)).status, 400, JSON.stringify(body));
  }
  assert.equal((await post(f.url + "/api/work-memory", { projectName: "vela", dirToken: "0123456789abcdef" },
    { ...headers, "content-type": "text/plain" })).status, 415);
  for (const path of ["a%2Fb", "x".repeat(129), "%E0%A4%A"]) {
    assert.equal((await fetch(f.url + `/api/work-memory/${path}/remove`, { method: "POST", headers })).status, 400, path);
  }
  assert.deepEqual(inbox.get(a)?.frames, []);

  // 删除：无请求体；桌面回 ok:false 也按 200 回，手机据此提示「记忆已不存在」。
  const removing = fetch(f.url + "/api/work-memory/m1/remove", { method: "POST", headers });
  const removeFrame = await next(a);
  assert.deepEqual(removeFrame, { type: "request", id: removeFrame.id, action: "work.memory.remove", memoryId: "m1" });
  send(a, { type: "response", id: removeFrame.id, ok: true, data: { ok: true, entries: [{ workspacePath: "/Users/secret" }] } });
  assert.deepEqual(await (await removing).json(), { ok: true });
  const missingRemove = fetch(f.url + "/api/work-memory/ghost/remove", { method: "POST", headers });
  const missingFrame = await next(a);
  send(a, { type: "response", id: missingFrame.id, ok: true, data: { ok: false } });
  assert.deepEqual(await (await missingRemove).json(), { ok: false });

  // 桌面拒绝：只读 403、未登录飞书 409、其它 502。
  const rejected = async (response: Promise<Response>, request: Promise<Record<string, unknown>>, error: string) => {
    const frame = await request;
    send(a, { type: "response", id: frame.id, ok: false, error });
    return response;
  };
  const readonly = await rejected(post(f.url + "/api/work-memory", { projectName: "vela", dirToken: "0123456789abcdef" }, headers),
    next(a), "read-only");
  assert.equal(readonly.status, 403);
  assert.deepEqual(await readonly.json(), { error: "read-only" });
  const loggedOut = await rejected(fetch(f.url + "/api/work-memory", { headers }), next(a), "lark_not_logged_in");
  assert.equal(loggedOut.status, 409);
  assert.deepEqual(await loggedOut.json(), { error: "lark_not_logged_in" });
  const failed = await rejected(fetch(f.url + "/api/work-memory", { headers }), next(a), "work memory unavailable");
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: "request unavailable" });

  // 桌面回执不是合法对象/ok 不为 true：502，不伪造空列表。
  const broken = fetch(f.url + "/api/work-memory", { headers });
  send(a, { type: "response", id: (await next(a)).id, ok: true, data: null });
  const brokenList = await broken;
  assert.equal(brokenList.status, 502);
  assert.deepEqual(await brokenList.json(), { error: "request unavailable" });
  const brokenSave = post(f.url + "/api/work-memory", { projectName: "vela", dirToken: "0123456789abcdef" }, headers);
  send(a, { type: "response", id: (await next(a)).id, ok: true, data: {} });
  assert.equal((await brokenSave).status, 502);
});
