/**
 * 独立验收：手机任务查看/启动/验收 + 会话归档的中继侧。
 *
 * 被测对象是真实的 `createRelay`（真实 HTTP 服务 + 真实 WebSocket，仅监听 127.0.0.1 临时端口，
 * 状态文件在临时目录）。桌面那一端用协议级替身（`Desktop`）模拟 `RemoteBridge` 的收发帧，
 * 因此本文件能验证「中继是否按契约转发、是否自己判权/改写拒绝原因」，
 * 但**不能**替代桌面 bridge 与任务状态机的门禁测试（R2 的零副作用、R4 的状态不变由桌面侧用例覆盖）。
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { WebSocket } from "ws";

import { createRelay } from "./server.js";

type Frame = Record<string, unknown>;

const randomSecret = () => randomBytes(32).toString("hex");
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function relayFor(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "vela-mobile-task-acceptance-"));
  const relay = await createRelay({ stateFile: join(dir, "state.json"), port: 0 });
  const url = `http://127.0.0.1:${await relay.listen()}`;
  t.after(async () => {
    try {
      if (relay.server.listening) await relay.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  return url;
}

/** 桌面替身：记录中继下发的 request 帧，并可主动回 ok / 拒绝原因。 */
class Desktop {
  readonly frames: Frame[] = [];
  private waiters: Array<(frame: Frame) => void> = [];

  private constructor(readonly ws: WebSocket) {
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame);
      else this.frames.push(frame);
    });
  }

  static async connect(url: string, deviceId: string, name = deviceId) {
    const ws = new WebSocket(url.replace(/^http/, "ws") + "/ws/device");
    await once(ws, "open");
    const desktop = new Desktop(ws);
    const secret = randomSecret();
    ws.send(JSON.stringify({ type: "hello", deviceId, secret, name }));
    // 握手顺序固定：ready → watch（空列表）
    assert.deepEqual(await desktop.next(), { type: "ready" });
    assert.deepEqual(await desktop.next(), { type: "watch", sessionIds: [] });
    return desktop;
  }

  next(): Promise<Frame> {
    const frame = this.frames.shift();
    return frame ? Promise.resolve(frame) : new Promise((resolve) => this.waiters.push(resolve));
  }

  /** 断言中继在这段时间内没有向桌面下发任何帧（请求未被转发）。 */
  async silent(ms = 80) {
    await sleep(ms);
    assert.deepEqual(this.frames, [], "中继不应把该请求转发给桌面");
  }

  send(frame: object) {
    this.ws.send(JSON.stringify(frame));
  }

  async pair(): Promise<string> {
    this.send({ type: "pair.request" });
    const { code } = await this.next();
    assert.equal(typeof code, "string");
    const response = await fetch(this.base + "/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    assert.equal(response.status, 200);
    const data = await response.json() as { token?: unknown };
    assert.equal(typeof data.token, "string");
    return data.token as string;
  }

  base = "";

  setAccess(access: "view" | "operate") {
    this.send({ type: "device.access", access });
  }

  /** 等中继下发 request 帧，然后按 error 拒绝；返回 HTTP 响应。 */
  async deny(pending: Promise<Response>, error: string): Promise<{ frame: Frame; status: number; body: unknown }> {
    const frame = await this.next();
    this.send({ type: "response", id: frame.id, ok: false, error });
    const response = await pending;
    return { frame, status: response.status, body: await response.json() };
  }

  /** 等中继下发 request 帧，然后回 ok + data；返回 HTTP 响应。 */
  async accept(pending: Promise<Response>, data: unknown): Promise<{ frame: Frame; status: number; body: unknown }> {
    const frame = await this.next();
    this.send({ type: "response", id: frame.id, ok: true, data });
    const response = await pending;
    return { frame, status: response.status, body: await response.json() };
  }

  close() {
    this.ws.close();
  }
}

async function online(t: TestContext, deviceId = "d1") {
  const url = await relayFor(t);
  const desktop = await Desktop.connect(url, deviceId);
  desktop.base = url;
  const token = await desktop.pair();
  return { url, desktop, headers: bearer(token) };
}

const json = (headers: Record<string, string>) => ({ ...headers, "content-type": "application/json" });

// ---------------------------------------------------------------- R1 转发

test("R1 五个端点转发到正确桌面动作，参数只含定位字段", { timeout: 20_000 }, async (t) => {
  const { url, desktop, headers } = await online(t);

  // 列表：GET /api/tasks → tasks.list，不带任何定位字段
  let result = await desktop.accept(fetch(url + "/api/tasks", { headers }),
    { tasks: [{ id: "t1", title: "整理接口文档", status: "idle", updatedAt: 5 }] });
  assert.deepEqual(Object.keys(result.frame).sort(), ["action", "id", "type"]);
  assert.equal(result.frame.action, "tasks.list");
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { tasks: [{ id: "t1", title: "整理接口文档", status: "idle", updatedAt: 5 }] });

  // 详情：GET /api/tasks/:id → tasks.get + taskId，桌面回执原样透传（含 planState）
  const detail = { task: { id: "t1", title: "整理接口文档", goal: "给出三条结论", status: "idle" },
    planState: { needPlan: true, status: "pending", blockedReason: "plan_not_approved" } };
  result = await desktop.accept(fetch(url + "/api/tasks/t1", { headers }), detail);
  assert.deepEqual(Object.keys(result.frame).sort(), ["action", "id", "taskId", "type"]);
  assert.equal(result.frame.action, "tasks.get");
  assert.equal(result.frame.taskId, "t1");
  assert.deepEqual(result.body, detail);

  // 启动 / 验收：POST，参数只有 taskId（不含 sessionId、text 等）
  for (const [path, action] of [["/api/tasks/t1/start", "tasks.start"], ["/api/tasks/t1/accept", "tasks.accept"]] as const) {
    result = await desktop.accept(fetch(url + path, { method: "POST", headers: json(headers), body: "{}" }),
      { taskId: "t1" });
    assert.deepEqual(Object.keys(result.frame).sort(), ["action", "id", "taskId", "type"], path);
    assert.equal(result.frame.action, action);
    assert.equal(result.frame.taskId, "t1");
    assert.deepEqual(result.body, { ok: true, taskId: "t1" });
  }

  // 归档：POST /api/sessions/:id/archive → sessions.archive + sessionId
  result = await desktop.accept(fetch(url + "/api/sessions/s1/archive", { method: "POST", headers }),
    { sessionId: "s1", archived: true });
  assert.deepEqual(Object.keys(result.frame).sort(), ["action", "id", "sessionId", "type"]);
  assert.equal(result.frame.action, "sessions.archive");
  assert.equal(result.frame.sessionId, "s1");
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { sessionId: "s1", archived: true });
});

test("R1 未认证 401、错方法/未知路径 404、非法编号 400，且都不转发", { timeout: 20_000 }, async (t) => {
  const { url, desktop, headers } = await online(t);

  const endpoints: Array<[string, string]> = [["/api/tasks", "GET"], ["/api/tasks/t1", "GET"],
    ["/api/tasks/t1/start", "POST"], ["/api/tasks/t1/accept", "POST"], ["/api/sessions/s1/archive", "POST"]];
  for (const [path, method] of endpoints) {
    assert.equal((await fetch(url + path, { method })).status, 401, `${method} ${path} 未带令牌应 401`);
  }
  await desktop.silent();

  const unknown: Array<[string, string]> = [["/api/tasks", "POST"], ["/api/tasks/t1/stop", "POST"],
    ["/api/tasks/t1/start", "GET"], ["/api/tasks/t1/accept", "GET"], ["/api/tasks/t1/start/extra", "POST"],
    ["/api/sessions/s1/archive", "GET"], ["/api/tasks/", "GET"]];
  for (const [path, method] of unknown) {
    assert.equal((await fetch(url + path, { method, headers })).status, 404, `${method} ${path} 应 404`);
  }
  // 非法任务编号：解码后带斜杠 / 超长，一律 400 且不下发
  assert.equal((await fetch(url + "/api/tasks/a%2Fb/start", { method: "POST", headers })).status, 400);
  assert.equal((await fetch(url + `/api/tasks/${"x".repeat(129)}`, { headers })).status, 400);
  assert.equal((await fetch(url + "/api/sessions/a%2Fb/archive", { method: "POST", headers })).status, 400);
  await desktop.silent();
});

test("R1 回执只保留白名单字段：非数组清零、缺 task 502、设备给的 taskId 不被采信", { timeout: 20_000 }, async (t) => {
  const { url, desktop, headers } = await online(t);

  let result = await desktop.accept(fetch(url + "/api/tasks", { headers }), { tasks: "not-an-array" });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { tasks: [] });

  result = await desktop.accept(fetch(url + "/api/tasks", { headers }), { tasks: [{ id: "t1" }, null, "x", 7] });
  assert.deepEqual(result.body, { tasks: [{ id: "t1" }] });

  result = await desktop.accept(fetch(url + "/api/tasks/t1", { headers }), { planState: { status: "pending" } });
  assert.equal(result.status, 502);
  assert.deepEqual(result.body, { error: "request unavailable" });

  // 桌面回执里的 taskId 只在是短字符串时回显；类型不符/超长一律降级为 { ok: true }
  result = await desktop.accept(fetch(url + "/api/tasks/t1/start", { method: "POST", headers }), { taskId: 123 });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true });
  result = await desktop.accept(fetch(url + "/api/tasks/t1/start", { method: "POST", headers }), { taskId: "x".repeat(129) });
  assert.deepEqual(result.body, { ok: true });
  result = await desktop.accept(fetch(url + "/api/tasks/t1/start", { method: "POST", headers }), { taskId: "t1" });
  assert.deepEqual(result.body, { ok: true, taskId: "t1" });
});

// ---------------------------------------------------------------- R2 / R3 授权

test("R2 桌面判定的只读：启动/验收/归档全部 403 read-only，读路径不受影响", { timeout: 20_000 }, async (t) => {
  const { url, desktop, headers } = await online(t);
  desktop.setAccess("view");
  await sleep(20);

  for (const [path, method] of [["/api/tasks/t1/start", "POST"], ["/api/tasks/t1/accept", "POST"],
    ["/api/sessions/s1/archive", "POST"]] as const) {
    // 中继必须先转发（不自行判权），再由桌面给出只读拒绝
    const result = await desktop.deny(fetch(url + path, { method, headers }), "read-only");
    assert.equal(result.frame.action === undefined, false, `${path} 应被转发`);
    assert.equal(result.status, 403, path);
    assert.deepEqual(result.body, { error: "read-only" }, `${path} 必须是 read-only，不能与配对失效混淆`);
  }
  // 拒绝之后不重试、不变更任何其他动作
  await desktop.silent();

  // 只读设备仍可查看：列表与详情 200
  let result = await desktop.accept(fetch(url + "/api/tasks", { headers }), { tasks: [{ id: "t1" }] });
  assert.equal(result.status, 200);
  result = await desktop.accept(fetch(url + "/api/tasks/t1", { headers }), { task: { id: "t1" } });
  assert.equal(result.status, 200);
});

test("R3 中继不按缓存档位判权：缓存 view 时写动作照常转发，放行与否只看桌面", { timeout: 20_000 }, async (t) => {
  const { url, desktop, headers } = await online(t);
  desktop.setAccess("view");
  await sleep(20);
  assert.deepEqual(await (await fetch(url + "/api/status", { headers })).json(),
    { online: true, paired: true, deviceId: "d1", access: "view" });

  // 缓存显示只读，中继仍把启动/验收/归档原样转发；桌面放行 → 200
  let result = await desktop.accept(fetch(url + "/api/tasks/t1/start", { method: "POST", headers }), { taskId: "t1" });
  assert.equal(result.frame.action, "tasks.start");
  assert.deepEqual(result.body, { ok: true, taskId: "t1" });

  result = await desktop.accept(fetch(url + "/api/tasks/t1/accept", { method: "POST", headers }), { taskId: "t1" });
  assert.equal(result.frame.action, "tasks.accept");
  assert.equal(result.status, 200);

  result = await desktop.accept(fetch(url + "/api/sessions/s1/archive", { method: "POST", headers }),
    { sessionId: "s1", archived: true });
  assert.equal(result.frame.action, "sessions.archive");
  assert.equal(result.status, 200);
});

// ---------------------------------------------------------------- R4 门禁

test("R4 门禁拒绝按桌面原文 409 透传，长文本与未知原因不外泄，中继不做补偿请求", { timeout: 20_000 }, async (t) => {
  const { url, desktop, headers } = await online(t);

  let result = await desktop.deny(fetch(url + "/api/tasks/t1/start", { method: "POST", headers }), "前置任务未完成：t0");
  assert.equal(result.status, 409);
  assert.deepEqual(result.body, { error: "前置任务未完成：t0" });

  result = await desktop.deny(fetch(url + "/api/tasks/t1/start", { method: "POST", headers }), "plan_not_approved");
  assert.equal(result.status, 409);
  assert.deepEqual(result.body, { error: "plan_not_approved" });

  result = await desktop.deny(fetch(url + "/api/tasks/t1/accept", { method: "POST", headers }), "illegal");
  assert.equal(result.status, 409);
  assert.deepEqual(result.body, { error: "illegal" });

  // 超过 200 字的拒绝原因不原样透传（避免把桌面长文案/路径带到手机）
  const long = "拒绝原因".repeat(60);
  result = await desktop.deny(fetch(url + "/api/tasks/t1/accept", { method: "POST", headers }), long);
  assert.equal(result.status, 502);
  assert.deepEqual(result.body, { error: "request unavailable" });

  // 任务不存在：404，且不暴露 id
  result = await desktop.deny(fetch(url + "/api/tasks/ghost", { headers }), "task not found");
  assert.equal(result.status, 404);
  assert.deepEqual(result.body, { error: "task unavailable" });

  // 每次拒绝只对应一次转发，不重试、不自动切换其它动作
  await desktop.silent();

  // 设备离线 → 503，不与门禁拒绝混淆
  desktop.close();
  await sleep(80);
  const offline = await fetch(url + "/api/tasks/t1/start", { method: "POST", headers });
  assert.equal(offline.status, 503);
  assert.deepEqual(await offline.json(), { error: "device offline" });
});

// ---------------------------------------------------------------- R5 归档

test("R5 归档：不可见会话 400 且与不存在不可区分，成功后列表不再含该会话", { timeout: 20_000 }, async (t) => {
  const { url, desktop, headers } = await online(t);

  const hidden = await desktop.deny(fetch(url + "/api/sessions/s-hidden/archive", { method: "POST", headers }),
    "session unavailable");
  assert.equal(hidden.status, 400);
  const missing = await desktop.deny(fetch(url + "/api/sessions/s-missing/archive", { method: "POST", headers }),
    "session unavailable");
  assert.equal(missing.status, 400);
  assert.deepEqual(hidden.body, missing.body, "不可见与不存在必须给出同一回执，不能泄露会话是否存在");

  // 归档成功：中继原样回传桌面回执
  const done = await desktop.accept(fetch(url + "/api/sessions/s1/archive", { method: "POST", headers }),
    { sessionId: "s1", archived: true });
  assert.equal(done.status, 200);
  assert.deepEqual(done.body, { sessionId: "s1", archived: true });

  // 归档后列表由桌面给出：中继不缓存旧数据，手机立即看不到该会话
  const listed = await desktop.accept(fetch(url + "/api/sessions", { headers }),
    { sessions: [{ id: "s2", title: "另一个会话" }], workspaces: [] });
  assert.equal(listed.status, 200);
  const ids = (listed.body as { sessions: Array<{ id: string }> }).sessions.map((item) => item.id);
  assert.deepEqual(ids, ["s2"]);
});

test("R5 桌面列表仍含归档会话时中继原样带给手机：手机侧没有 archived 过滤", { timeout: 20_000 }, async (t) => {
  const { url, desktop, headers } = await online(t);

  // 桌面 listWorkspaceGroups 不过滤归档会话（apps/desktop/src/main/workspace-db.ts:250），
  // bridge 的 safeSession 带 archived 字段，中继据此把状态记为 archived 并保留在列表里。
  const listed = await desktop.accept(fetch(url + "/api/sessions", { headers }),
    { sessions: [{ id: "s1", title: "刚归档的会话", archived: true }, { id: "s2", title: "另一个会话" }], workspaces: [] });
  assert.equal(listed.status, 200);
  assert.deepEqual((listed.body as { sessions: unknown[] }).sessions, [
    { id: "s1", title: "刚归档的会话", state: "archived" },
    { id: "s2", title: "另一个会话", state: "idle" },
  ]);
});

// ---------------------------------------------------------------- 请求形态

test("归档与任务动作不强制 JSON 头，但发消息仍必须带；空体请求不影响后续调用", { timeout: 20_000 }, async (t) => {
  const { url, desktop, headers } = await online(t);

  // 手机端实际发的 POST 带空 JSON 体；中继不读体也不能挂住后续请求
  let result = await desktop.accept(fetch(url + "/api/tasks/t1/start",
    { method: "POST", headers: json(headers), body: "{}" }), { taskId: "t1" });
  assert.equal(result.status, 200);
  result = await desktop.accept(fetch(url + "/api/sessions/s1/archive",
    { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" }),
    { sessionId: "s1", archived: true });
  assert.equal(result.status, 200);

  // 收窄放行范围：发消息缺 JSON 头仍 415，且不下发
  const rejected = await fetch(url + "/api/sessions/s1/messages", { method: "POST", headers, body: "{}" });
  assert.equal(rejected.status, 415);
  await desktop.silent();
});
