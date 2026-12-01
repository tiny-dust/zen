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
  const dir = await mkdtemp(join(tmpdir(), "zen-relay-test-"));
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
async function app(url: string, token: string, origin = androidOrigin, online = true) {
  const ws = await socket(url, "/ws/browser", { origin });
  send(ws, { type: "authenticate", token });
  assert.deepEqual(await next(ws), { type: "status", online });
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
  const request = await respond(a, next(a), { session: { id: "s1", title: "Hello", private: "SECRET" }, messages: [{ id: "m", role: "assistant", content: "hi", offset: 4, totalLength: 6, secret: "SECRET" }], nextCursor: "m3" });
  assert.equal(request.cursor, "m2");
  assert.equal(request.sessionId, "s1");
  assert.deepEqual(await (await detail).json(), { session: { id: "s1", title: "Hello", state: "idle" }, messages: [{ id: "m", role: "assistant", content: "hi", offset: 4, totalLength: 6 }], nextCursor: "m3" });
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

test("origin allowlist, removed routes, and unauthorized HTTP/WS fail closed", options, async (t) => {
  const f = await fixture(t);
  const deviceWs = await device(f.url, "a");
  const token = await pair(f.url, deviceWs, "a");
  const cookie = `zen_relay=${token}`;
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
