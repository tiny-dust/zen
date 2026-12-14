import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer, type RawData } from "ws";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const MAX_FRAME = 32_768;
const RPC_TIMEOUT = 15_000;
const AUTH_TIMEOUT = 5_000;
const PAIR_TTL = 120_000;
const PAIR_WINDOW = 60_000;
const PAIR_PER_IP = 8;
const PAIR_GLOBAL = 60;
const APP_ORIGINS = new Set(["https://localhost", "capacitor://localhost"]);
const HEX_256 = /^[0-9a-f]{64}$/;
const PAIR_CODE = /^[0-9]{8}$/;

interface DeviceState { deviceId: string; secretHash: string; name: string; appTokenHash: string | null }
interface SavedState { devices: DeviceState[] }
interface PairCode { ws: WebSocket; deviceId: string; expiresAt: number; active: boolean }
interface Pending { deviceId: string; resolve: (data: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
interface Browser { deviceId: string; sessionId: string | null }
export interface RelayOptions { stateFile?: string; host?: string; port?: number }

function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function equalHash(actual: string | null, digest: string): boolean {
  return actual !== null && timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(digest, "hex"));
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function json(res: ServerResponse, code: number, body: object): void {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(body));
}
function send(ws: WebSocket, data: object): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}
function bearer(req: IncomingMessage): string | undefined {
  return /^Bearer ([0-9a-f]{64})$/i.exec(req.headers.authorization ?? "")?.[1];
}
async function safeStatePath(path: string): Promise<string> {
  const target = resolve(path);
  let parent = dirname(target);
  while (true) {
    try {
      parent = resolve(await realpath(parent), relative(parent, dirname(target)));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const next = dirname(parent);
      if (next === parent) throw error;
      parent = next;
    }
  }
  const existing = await realpath(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return resolve(parent, basename(target));
  });
  const inside = relative(ROOT, existing);
  if (!inside || (!inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside))) {
    throw new Error("Relay state file must be outside the source tree");
  }
  return target;
}
function validId(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 128; }
function validSecret(value: unknown): value is string { return typeof value === "string" && HEX_256.test(value); }
/** 设备拒绝/超时的 HTTP 映射：离线与超时 503，参数类 400，其它 502 */
function rpcFailure(error: unknown): { status: number; error: string } {
  const message = error instanceof Error ? error.message : "";
  // 桌面判定为只读：403 与配对失效（401）区分开，中继不自行判定档位。
  if (message === "read-only") return { status: 403, error: "read-only" };
  if (message === "device offline" || message === "device timeout") return { status: 503, error: "device offline" };
  if (/^(invalid|unsupported)/.test(message)) return { status: 400, error: "invalid request" };
  if (message === "session unavailable" || message === "model unavailable") return { status: 400, error: message };
  return { status: 502, error: "request unavailable" };
}
/**
 * 任务动作的拒绝原因全部由桌面给出（计划门禁、依赖未完成、归档中……）：只读/离线/参数类沿用 rpcFailure，
 * 其余按桌面原文透传并标记 409，中继不自行判定门禁、不改写文案。
 */
function taskFailure(error: unknown): { status: number; error: string } {
  const message = error instanceof Error ? error.message : "";
  if (message === "task unavailable" || message === "task not found") return { status: 404, error: "task unavailable" };
  const failure = rpcFailure(error);
  if (failure.status !== 502 || !message || message.length > 200 || message === "response too large") return failure;
  return { status: 409, error: message };
}
function catalogEntry(value: unknown, keys: string[]): Record<string, unknown> | null {
  if (!object(value) || keys.some((key) => typeof value[key] !== "string" || !(value[key] as string).trim())) return null;
  const entry: Record<string, unknown> = {};
  for (const key of keys) entry[key] = (value[key] as string).slice(0, 200);
  return entry;
}
function catalogModel(value: unknown): object | null {
  const entry = catalogEntry(value, ["providerId", "modelId"]);
  if (!entry || !object(value)) return null;
  const label = typeof value.label === "string" && value.label.trim() ? value.label.slice(0, 200) : entry.modelId;
  const providerName = typeof value.providerName === "string" && value.providerName.trim() ? value.providerName.slice(0, 200) : entry.providerId;
  return { providerId: entry.providerId, modelId: entry.modelId, label, providerName };
}
function catalogSkill(value: unknown): object | null {
  const entry = catalogEntry(value, ["name"]);
  if (!entry || typeof (value as Record<string, unknown>).description !== "string") return null;
  return { name: entry.name, description: (value as { description: string }).description.slice(0, 200) };
}
function catalogTool(value: unknown): object | null {
  const entry = catalogEntry(value, ["server", "name"]);
  if (!entry || typeof (value as Record<string, unknown>).description !== "string") return null;
  return { server: entry.server, name: entry.name, description: (value as { description: string }).description.slice(0, 200) };
}
function pendingAsk(value: unknown): object | null {
  if (!object(value) || !validId(value.sessionId) || !object(value.ask)) return null;
  const ask = value.ask;
  if (!validId(ask.askId) || typeof ask.question !== "string" || !Array.isArray(ask.options) ||
    !ask.options.every((option) => typeof option === "string") ||
    typeof ask.allowFreeText !== "boolean" || !Number.isSafeInteger(ask.createdAt)) return null;
  return { sessionId: value.sessionId, ask: {
    askId: ask.askId,
    question: ask.question.slice(0, 2_000),
    options: ask.options.slice(0, 8).map((option: string) => option.slice(0, 200)),
    allowFreeText: ask.allowFreeText,
    ...(ask.multiple === true ? { multiple: true } : {}),
    createdAt: ask.createdAt,
  } };
}
/** 字符串字段：非字符串或空串返回 undefined，超出上限截断（中继侧再收敛一次） */
function shortText(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value ? value.slice(0, max) : undefined;
}
/**
 * 会话快照里的工具段：只转发手机渲染需要的字段。
 * 桌面已经过滤掉工具入参/输出与推理正文，这里再按白名单重建一次，防止旧桌面或异常响应把它们带出去。
 */
function sessionToolPart(value: unknown): Record<string, unknown> | null {
  if (!object(value) || value.type !== "tool" || !validId(value.toolCallId) || typeof value.toolName !== "string" || !value.toolName) {
    return null;
  }
  const delegate = object(value.delegate) ? {
    name: shortText(value.delegate.name, 100) ?? "",
    task: shortText(value.delegate.task, 200) ?? "",
    status: shortText(value.delegate.status, 32) ?? "",
    expert: shortText(value.delegate.expert, 100) ?? "",
  } : null;
  return {
    type: "tool",
    toolCallId: value.toolCallId,
    toolName: value.toolName.slice(0, 100),
    state: shortText(value.state, 32) ?? "",
    ...(shortText(value.message, 120) ? { message: shortText(value.message, 120) } : {}),
    ...(typeof value.percent === "number" && Number.isFinite(value.percent) ? { percent: value.percent } : {}),
    ...(shortText(value.summary, 240) ? { summary: shortText(value.summary, 240) } : {}),
    ...(shortText(value.error, 240) ? { error: shortText(value.error, 240) } : {}),
    ...(delegate ? { delegate } : {}),
  };
}
/** 上下文用量：真实 token 与真实窗口都必须是正整数，否则整块不下发 */
function sessionUsage(value: unknown): object | null {
  if (!object(value)) return null;
  const { inputTokens, contextWindow } = value;
  if (!Number.isSafeInteger(inputTokens) || (inputTokens as number) <= 0) return null;
  if (!Number.isSafeInteger(contextWindow) || (contextWindow as number) <= 0) return null;
  return { inputTokens, contextWindow };
}
const WORK_ITEM_STATUSES = new Set(["pending_confirm", "todo", "advancing", "waiting_user", "done", "failed"]);
// 与 shared 的 WorkItemStatusGroup 保持一致；中继不依赖 shared，这里显式列出以便转发前先校验。
const WORK_ITEM_STATUS_GROUPS = new Set(["all", "todo", "advancing", "pending_confirm", "done"]);
const WORK_SESSION_STATES = new Set(["created", "running", "waiting_approval", "waiting_user", "ended", "failed", "unknown"]);
const WORK_SOURCE_KINDS = new Set(["chat", "minutes"]);
// 允许下发的原因码；桌面已归一为单码，其余（可能含路径/命令，或旧版拼接串）一律归 run_failed。
const WORK_BLOCKED_REASONS = new Set(["ambiguous", "dir_missing", "not_authorized", "owner_unknown", "run_failed", "upstream_inactive"]);
const UPSTREAM_STATUS_MAX = 40;
function safeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}
/** 上游状态名：只收非空且不超过 40 字符的字符串，其余置 null（手机据此决定是否渲染徽标） */
function upstreamStatus(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= UPSTREAM_STATUS_MAX ? value : null;
}
/** 上游活跃标记：只收布尔，字符串 "false"、0/1 一律 null（= 未核对） */
function upstreamActive(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}
/** 原因码白名单：未知值（含 `upstream_inactive:状态名` 这类旧拼接串）归 run_failed，中继不解析业务文案 */
function workBlockedReason(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  return WORK_BLOCKED_REASONS.has(value) ? value : "run_failed";
}
/** 飞书收集列表项：id/title 不合法整条丢弃，其余字段不合法逐项降级为 null，不把桌面字段整包透传 */
function workItemSummary(value: unknown): Record<string, unknown> | null {
  if (!object(value) || !validId(value.id) || typeof value.title !== "string") return null;
  const title = value.title.slice(0, 200);
  if (!title.trim()) return null;
  return {
    id: value.id,
    title,
    // 枚举外状态退回 todo：只做展示归类，不据此放行任何动作
    status: typeof value.status === "string" && WORK_ITEM_STATUSES.has(value.status) ? value.status : "todo",
    ownerName: shortText(value.ownerName, 100) ?? null,
    dueAt: safeNumber(value.dueAt),
    projectHint: shortText(value.projectHint, 100) ?? null,
    updatedAt: safeNumber(value.updatedAt) ?? 0,
    hasSession: value.hasSession === true,
    // 上游状态只做展示：数据库里的原文（含状态名拼接）由桌面先归一，中继不再解析。
    upstreamStatus: upstreamStatus(value.upstreamStatus),
    upstreamActive: upstreamActive(value.upstreamActive),
  };
}
/** 来源摘要：kind 与 name 必须合法，其余字段截断或置 null（原文与链接不出设备） */
function workSource(value: unknown): Record<string, unknown> | null {
  if (!object(value) || typeof value.kind !== "string" || !WORK_SOURCE_KINDS.has(value.kind)) return null;
  const name = shortText(value.name, 100);
  if (!name) return null;
  return { kind: value.kind, name, authorName: shortText(value.authorName, 100) ?? null,
    sentAt: safeNumber(value.sentAt), excerpt: shortText(value.excerpt, 200) ?? "" };
}
/** 关联推进会话：sessionId 不合法整块视为「读不到」，状态未知标 unknown，不猜是否在跑 */
function workSession(value: unknown): Record<string, unknown> | null {
  if (!object(value) || !validId(value.sessionId)) return null;
  return {
    sessionId: value.sessionId,
    state: typeof value.state === "string" && WORK_SESSION_STATES.has(value.state) ? value.state : "unknown",
    title: shortText(value.title, 200) ?? null,
    lastActivityAt: safeNumber(value.lastActivityAt),
    note: shortText(value.note, 200) ?? null,
  };
}
function workLastRun(value: unknown): Record<string, unknown> | null {
  if (!object(value)) return null;
  const at = safeNumber(value.at);
  if (at === null || typeof value.ok !== "boolean") return null;
  return { at, ok: value.ok, itemsNew: safeNumber(value.itemsNew) ?? 0, error: shortText(value.error, 120) ?? null };
}
/** 自动化概况：没有合法对象就返回 null（由调用方按 502 处理，不伪造默认值） */
function workAuto(value: unknown): Record<string, unknown> | null {
  if (!object(value)) return null;
  return {
    autoAdvance: value.autoAdvance === true,
    hasWorkspace: value.hasWorkspace === true,
    collecting: value.collecting === true,
    lastRun: workLastRun(value.lastRun),
    dayPolicyNote: shortText(value.dayPolicyNote, 200) ?? null,
  };
}
/**
 * 飞书收集的桌面拒绝原因：未登录飞书是桌面登录态前置条件，沿用 taskFailure 的「原文 + 409」口径；
 * 只读动作不该出现写权限拒绝，真出现即视为桌面异常映射 502，避免手机误判档位不足。
 */
function workFailure(error: unknown): { status: number; error: string } {
  const message = error instanceof Error ? error.message : "";
  if (message === "work_item_unavailable") return { status: 404, error: "work_item_unavailable" };
  if (message === "invalid cursor") return { status: 400, error: "invalid cursor" };
  if (message === "lark_not_logged_in") return { status: 409, error: "lark_not_logged_in" };
  if (message === "read-only") return { status: 502, error: "request unavailable" };
  return rpcFailure(error);
}
/**
 * 飞书写动作（完成/分类/删除/记忆）的拒绝原因：只读 403（手机据此显示档位不足）、
 * 不存在 404、未登录飞书 409；其余沿用 workFailure，未知失败一律 502。
 */
function workWriteFailure(error: unknown): { status: number; error: string } {
  const message = error instanceof Error ? error.message : "";
  if (message === "read-only") return { status: 403, error: "read-only" };
  if (message === "work_item_unavailable") return { status: 404, error: "work_item_unavailable" };
  if (message === "lark_not_logged_in") return { status: 409, error: "lark_not_logged_in" };
  return workFailure(error);
}
const WORK_ITEM_KINDS = new Set(["code", "daily"]);
const DIR_TOKEN = /^[0-9a-f]{16}$/;
/** 目录标签只保留相对片段：绝对路径前缀与 `..` 一律剔除，不把授权根以外的痕迹带给手机 */
function memoryLabel(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.split(/[\\/]+/).filter((part) => part && part !== "..").join("/").slice(0, 80);
}
/** 目录节点：token 必须是桌面下发的 16 位前缀，子节点按深/按量收敛 */
function memoryDir(value: unknown, depth: number): Record<string, unknown> | null {
  if (!object(value) || typeof value.token !== "string" || !DIR_TOKEN.test(value.token)) return null;
  const children = depth > 0 && Array.isArray(value.children)
    ? value.children.slice(0, 40).map((child) => memoryDir(child, depth - 1)).filter(object) : [];
  return { token: value.token, label: memoryLabel(value.label), ...(children.length ? { children } : {}) };
}
/** 记忆条目：不含 workspacePath；目录不在授权范围时 token 与 label 一起为 null */
function memoryEntry(value: unknown): Record<string, unknown> | null {
  if (!object(value) || !validId(value.id) || typeof value.projectName !== "string") return null;
  const projectName = value.projectName.trim().slice(0, 80);
  if (!projectName) return null;
  const token = typeof value.dirToken === "string" && DIR_TOKEN.test(value.dirToken) ? value.dirToken : null;
  return {
    id: value.id,
    projectName,
    aliases: Array.isArray(value.aliases)
      ? value.aliases.filter((alias): alias is string => typeof alias === "string" && !!alias.trim()).slice(0, 20)
        .map((alias) => alias.slice(0, 80)) : [],
    currentVersion: typeof value.currentVersion === "string" ? value.currentVersion.slice(0, 80) : null,
    enabled: value.enabled !== false,
    dirToken: token,
    dirLabel: token ? memoryLabel(value.dirLabel) : null,
  };
}
function cursor(url: URL): string | null | undefined {
  const value = url.searchParams.get("cursor");
  return value === null ? undefined : value.length > 0 && value.length <= 512 ? value : null;
}
/** 状态分组筛选：不传就不下发该字段；传了必须是桌面认可的枚举，非法值在中继侧先拦下 */
function statusGroup(url: URL): string | null | undefined {
  const value = url.searchParams.get("status");
  if (value === null) return undefined;
  return value.length > 0 && value.length <= 32 && WORK_ITEM_STATUS_GROUPS.has(value) ? value : null;
}
function parseState(value: unknown): SavedState {
  if (!object(value)) throw new Error("Invalid relay state file");
  const rows: unknown[] = Array.isArray(value.devices) ? value.devices : [{ deviceId: value.deviceId, secretHash: value.secretHash, name: value.deviceId }];
  if (rows.length > 32) throw new Error("Invalid relay state file");
  const devices = rows.map((row): DeviceState => {
    if (!object(row) || !validId(row.deviceId) || !validSecret(row.secretHash) || typeof row.name !== "string" ||
      (row.appTokenHash != null && !validSecret(row.appTokenHash))) throw new Error("Invalid relay state file");
    // Only the App-specific hash is read; legacy cookies never become Bearer credentials.
    return { deviceId: row.deviceId, secretHash: row.secretHash, name: row.name, appTokenHash: row.appTokenHash ?? null };
  });
  if (new Set(devices.map((d) => d.deviceId)).size !== devices.length) throw new Error("Invalid relay state file");
  return { devices };
}

export async function createRelay(options: RelayOptions = {}) {
  const stateFile = await safeStatePath(options.stateFile ?? process.env.VELA_RELAY_STATE_FILE ?? join(homedir(), ".vela", "relay", "state.json"));
  let state: SavedState = { devices: [] };
  try {
    state = parseState(JSON.parse(await readFile(stateFile, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let saveQueue = Promise.resolve();
  function save(update: (current: SavedState) => SavedState | null): Promise<boolean> {
    const operation = saveQueue.then(async () => {
      const next = update(state);
      if (!next) return false;
      await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
      const temporary = `${stateFile}.${randomBytes(8).toString("hex")}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: "wx", flush: true });
        if (process.platform !== "win32") await chmod(temporary, 0o600);
        await rename(temporary, stateFile);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
      state = next;
      return true;
    });
    saveQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }
  function replaceDevice(current: SavedState, deviceId: string, patch: Partial<DeviceState>): SavedState {
    return { devices: current.devices.map((d) => d.deviceId === deviceId ? { ...d, ...patch } : d) };
  }

  const deviceWss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
  const browserWss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
  const devices = new Map<string, WebSocket>();
  const pending = new Map<string, Pending>();
  const codes = new Map<string, PairCode>();
  const attempts = new Map<string, number>();
  const browsers = new Map<WebSocket, Browser>();
  // 桌面声明的手机档位：中继只缓存一份显示值（供 App 渲染只读态），权限判定始终在桌面，不据此放行任何请求。
  const access = new Map<string, "view" | "operate">();
  const accessOf = (deviceId: string) => access.get(deviceId);
  let attemptsUntil = 0;
  let totalAttempts = 0;
  let seq = 0;
  const online = (deviceId: string) => devices.get(deviceId)?.readyState === WebSocket.OPEN;
  function authenticated(token: unknown): DeviceState | undefined {
    if (!validSecret(token)) return;
    const digest = hash(token);
    return state.devices.find((d) => equalHash(d.appTokenHash, digest));
  }
  function allowPairAttempt(ip: string, res: ServerResponse): boolean {
    const now = Date.now();
    if (now >= attemptsUntil) {
      attempts.clear();
      totalAttempts = 0;
      attemptsUntil = now + PAIR_WINDOW;
    }
    const count = attempts.get(ip) ?? 0;
    if (count >= PAIR_PER_IP || totalAttempts >= PAIR_GLOBAL) {
      res.setHeader("Retry-After", Math.ceil((attemptsUntil - now) / 1_000));
      return false;
    }
    attempts.set(ip, count + 1);
    totalAttempts++;
    return true;
  }
  function invalidateCodes(ws: WebSocket) {
    for (const code of codes.values()) if (code.ws === ws) code.active = false;
  }
  function issueCode(deviceId: string, ws: WebSocket) {
    const now = Date.now();
    let issued = 0;
    for (const [code, info] of codes) {
      if (info.expiresAt <= now) codes.delete(code);
      else if (info.deviceId === deviceId) issued++;
    }
    // Reserve old numbers until their TTL ends, with a per-device cap so one desktop can't exhaust the pool.
    if (issued >= 64) { send(ws, { type: "error", error: "pairing unavailable" }); return; }
    invalidateCodes(ws);
    let code: string;
    do { code = String(randomInt(100_000_000)).padStart(8, "0"); } while (codes.has(code));
    const expiresAt = now + PAIR_TTL;
    codes.set(code, { deviceId, ws, expiresAt, active: true });
    send(ws, { type: "pair.code", code, expiresAt });
  }
  function broadcast(deviceId: string, payload: object, sessionId?: string) {
    for (const [ws, browser] of browsers) if (browser.deviceId === deviceId && (sessionId === undefined || browser.sessionId === sessionId)) send(ws, payload);
  }
  function watch(deviceId: string) {
    const sessionIds = new Set<string>();
    for (const browser of browsers.values()) if (browser.deviceId === deviceId && browser.sessionId !== null) sessionIds.add(browser.sessionId);
    const ws = devices.get(deviceId);
    if (ws) send(ws, { type: "watch", sessionIds: [...sessionIds] });
  }
  function closeBrowsers(deviceId: string) {
    let closed = false;
    for (const [ws, info] of browsers) if (info.deviceId === deviceId) {
      browsers.delete(ws);
      ws.close(1008);
      closed = true;
    }
    if (closed) watch(deviceId);
  }
  function dropDevice(deviceId: string, ws: WebSocket) {
    if (devices.get(deviceId) !== ws) return;
    devices.delete(deviceId);
    invalidateCodes(ws);
    for (const [id, task] of pending) if (task.deviceId === deviceId) {
      clearTimeout(task.timer);
      task.reject(new Error("device offline"));
      pending.delete(id);
    }
    broadcast(deviceId, { type: "status", online: false });
  }
  // 字段值保持原始 JSON 类型：work.items.list 的 limit 在桌面按 number 校验。
  function rpc(deviceId: string, action: string, fields: Record<string, unknown> = {}): Promise<unknown> {
    const ws = devices.get(deviceId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("device offline"));
    const id = randomBytes(16).toString("hex");
    return new Promise((resolveTask, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error("device timeout")); }, RPC_TIMEOUT);
      pending.set(id, { deviceId, resolve: resolveTask, reject, timer });
      send(ws, { type: "request", id, action, ...fields });
    });
  }
  function onDevice(ws: WebSocket) {
    let deviceId: string | null = null;
    let authenticating = false;
    let rotating = false;
    const helloTimer = setTimeout(() => ws.terminate(), AUTH_TIMEOUT);
    ws.on("message", (raw: RawData, binary: boolean) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (binary) { ws.close(1003); return; }
      let frame: unknown;
      try { frame = JSON.parse(raw.toString()); } catch { ws.close(1007); return; }
      if (!object(frame)) { ws.close(1007); return; }
      if (!deviceId) {
        const { type, deviceId: id, secret, name } = frame;
        if (authenticating || type !== "hello" || !validId(id) || !validSecret(secret) || !validId(name)) { ws.close(1008); return; }
        authenticating = true;
        void save((current) => {
          if (ws.readyState !== WebSocket.OPEN) return null;
          const existing = current.devices.find((d) => d.deviceId === id);
          const secretHash = hash(secret);
          if (existing) {
            if (!equalHash(existing.secretHash, secretHash)) return null;
            return existing.name === name ? current : replaceDevice(current, id, { name });
          }
          if (current.devices.length >= 32) return null;
          return { devices: [...current.devices, { deviceId: id, secretHash, name, appTokenHash: null }] };
        }).then((accepted) => {
          if (!accepted) { ws.close(1008); return; }
          if (ws.readyState !== WebSocket.OPEN) return;
          deviceId = id;
          const previous = devices.get(id);
          if (previous && previous !== ws) { dropDevice(id, previous); previous.close(1008); }
          devices.set(id, ws);
          clearTimeout(helloTimer);
          send(ws, { type: "ready" });
          broadcast(id, { type: "status", online: true });
          watch(id);
        }).catch(() => ws.close(1008));
        return;
      }
      if (devices.get(deviceId) !== ws) return;
      if (frame.type === "pair.request") {
        if (rotating) send(ws, { type: "error", error: "pairing unavailable" });
        else issueCode(deviceId, ws);
      } else if (frame.type === "device.rotate" && !rotating && validSecret(frame.secret)) {
        const id = deviceId;
        const secretHash = hash(frame.secret);
        rotating = true;
        invalidateCodes(ws);
        void save((current) => devices.get(id) === ws ? replaceDevice(current, id, { secretHash, appTokenHash: null }) : null)
          .then((saved) => {
            if (!saved) return;
            access.delete(id);
            closeBrowsers(id);
            send(ws, { type: "device.rotated" });
          }).catch(() => send(ws, { type: "error", error: "rotation failed" })).finally(() => { rotating = false; });
      } else if (frame.type === "device.access" && (frame.access === "view" || frame.access === "operate")) {
        // 档位只存在桌面：中继只缓存显示值给 App，变化时断开现有手机连接让它们按新档位重新同步。
        const previous = access.get(deviceId);
        access.set(deviceId, frame.access);
        if (previous === undefined) broadcast(deviceId, { type: "status", online: true, access: frame.access });
        else if (previous !== frame.access) closeBrowsers(deviceId);
      } else if (frame.type === "response" && typeof frame.id === "string" && typeof frame.ok === "boolean") {
        const task = pending.get(frame.id);
        if (!task || task.deviceId !== deviceId) return;
        pending.delete(frame.id);
        clearTimeout(task.timer);
        if (frame.ok) task.resolve(frame.data);
        else task.reject(new Error(typeof frame.error === "string" ? frame.error : "device rejected request"));
      } else if (frame.type === "event" && validId(frame.sessionId) && object(frame.event) &&
        ["delta", "status", "done"].includes(String(frame.event.type))) {
        const event = frame.event;
        let safeEvent: object;
        if (event.type === "delta" && typeof event.text === "string") safeEvent = { type: "delta", text: event.text.slice(0, 2_048) };
        else if (event.type === "status" && typeof event.status === "string") safeEvent = { type: "status", status: event.status.slice(0, 64) };
        else if (event.type === "done") safeEvent = { type: "done" };
        else return;
        if ([...browsers.values()].some((b) => b.deviceId === deviceId && b.sessionId === frame.sessionId))
          broadcast(deviceId, { type: "event", seq: ++seq, sessionId: frame.sessionId, event: safeEvent }, frame.sessionId);
      } else if (frame.type === "ask" && validId(frame.sessionId) && object(frame.ask)) {
        const ask = frame.ask;
        if (!validId(ask.askId) || typeof ask.question !== "string" || !Array.isArray(ask.options) ||
          !ask.options.every((option) => typeof option === "string") ||
          typeof ask.allowFreeText !== "boolean" || typeof ask.createdAt !== "number" || !Number.isSafeInteger(ask.createdAt) ||
          (ask.multiple !== undefined && typeof ask.multiple !== "boolean")) return;
        // 只按白名单重建字段并截断体积，设备多发的其它字段一律不透传。
        broadcast(deviceId, { type: "ask", sessionId: frame.sessionId, ask: {
          askId: ask.askId,
          question: ask.question.slice(0, 2_000),
          options: ask.options.slice(0, 8).map((option: string) => option.slice(0, 200)),
          allowFreeText: ask.allowFreeText,
          ...(ask.multiple === true ? { multiple: true } : {}),
          createdAt: ask.createdAt,
        } });
      } else if (frame.type === "ask.resolved" && validId(frame.sessionId) && validId(frame.askId) &&
        ["answered", "expired", "cancelled"].includes(String(frame.reason))) {
        // 与 ask 同口径：按 deviceId 广播给全部已认证连接，否则未订阅该会话的 App 收件箱会残留已答问题。
        broadcast(deviceId, { type: "ask.resolved", sessionId: frame.sessionId, askId: frame.askId, reason: frame.reason });
      }
    });
    ws.on("close", () => { clearTimeout(helloTimer); if (deviceId) dropDevice(deviceId, ws); });
    ws.on("error", () => ws.close());
  }
  deviceWss.on("connection", onDevice);
  browserWss.on("connection", (ws) => {
    const authTimer = setTimeout(() => ws.terminate(), AUTH_TIMEOUT);
    ws.on("message", (raw: RawData, binary: boolean) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (binary) { ws.close(1008); return; }
      let frame: unknown;
      try { frame = JSON.parse(raw.toString()); } catch { ws.close(1007); return; }
      if (!object(frame)) { ws.close(1008); return; }
      const browser = browsers.get(ws);
      if (!browser) {
        const device = frame.type === "authenticate" ? authenticated(frame.token) : undefined;
        if (!device) { ws.close(1008); return; }
        clearTimeout(authTimer);
        closeBrowsers(device.deviceId);
        browsers.set(ws, { deviceId: device.deviceId, sessionId: null });
        // 首帧带上已缓存的档位：桌面先上线、手机后连接时只能靠这一帧同步；未缓存则省略，不伪造默认档位。
        // 桌面离线时缓存已不代表当前可写，一律省略，让手机按「未获取到桌面权限」渲染。
        const tier = online(device.deviceId) ? accessOf(device.deviceId) : undefined;
        send(ws, { type: "status", online: online(device.deviceId), ...(tier ? { access: tier } : {}) });
        return;
      }
      if (frame.type !== "subscribe" || (frame.sessionId !== null && !validId(frame.sessionId))) { ws.close(1008); return; }
      browser.sessionId = frame.sessionId;
      watch(browser.deviceId);
    });
    ws.on("close", () => {
      clearTimeout(authTimer);
      const info = browsers.get(ws);
      browsers.delete(ws);
      if (info) watch(info.deviceId);
    });
    ws.on("error", () => ws.close());
  });

  async function body(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const part of req.iterator({ destroyOnReturn: false })) {
      size += part.length;
      if (size > MAX_FRAME) { req.resume(); throw new Error("body too large"); }
      chunks.push(part);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  async function pair(req: IncomingMessage, res: ServerResponse) {
    if (!allowPairAttempt(req.socket.remoteAddress ?? "unknown", res)) { json(res, 429, { error: "too many attempts" }); return; }
    let input: unknown;
    try { input = await body(req); }
    catch (error) { json(res, error instanceof Error && error.message === "body too large" ? 413 : 400, { error: "invalid request" }); return; }
    if (!object(input) || typeof input.code !== "string" || !PAIR_CODE.test(input.code)) {
      json(res, 400, { error: "invalid request" }); return;
    }
    const code = codes.get(input.code);
    if (!code?.active) { json(res, 403, { error: "invalid pairing code" }); return; }
    const target = state.devices.find((d) => d.deviceId === code.deviceId);
    if (!target) { json(res, 403, { error: "invalid pairing code" }); return; }
    const token = randomBytes(32).toString("hex");
    const saved = await save((current) => {
      if (!code.active || code.expiresAt <= Date.now() || devices.get(code.deviceId) !== code.ws || code.ws.readyState !== WebSocket.OPEN) return null;
      code.active = false;
      return replaceDevice(current, code.deviceId, { appTokenHash: hash(token) });
    });
    if (!saved) { json(res, 403, { error: "invalid pairing code" }); return; }
    closeBrowsers(code.deviceId);
    json(res, 200, { deviceId: target.deviceId, deviceName: target.name, token });
  }
  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    const method = req.method;
    const origin = req.headers.origin;
    res.setHeader("Vary", "Origin");
    if (origin !== undefined) {
      if (!APP_ORIGINS.has(origin)) { json(res, 403, { error: "invalid origin" }); return; }
      res.setHeader("Access-Control-Allow-Origin", origin);
      if (method === "OPTIONS" && pathname.startsWith("/api/")) {
        res.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "Authorization, Content-Type" });
        res.end(); return;
      }
    }
    const match = /^\/api\/sessions\/([^/]+)(\/messages|\/ask|\/model|\/archive)?$/.exec(pathname);
    const taskMatch = /^\/api\/tasks\/([^/]+)(\/start|\/accept)?$/.exec(pathname);
    const workMatch = /^\/api\/work-items\/([^/]+)$/.exec(pathname);
    const workActionMatch = /^\/api\/work-items\/([^/]+)\/(complete|kind|delete)$/.exec(pathname);
    const memoryMatch = /^\/api\/work-memory\/([^/]+)\/remove$/.exec(pathname);
    // 归档、任务动作、完成/删除都没有请求体，不需要 JSON 头；只有带 body 的写路径强制校验。
    if (method === "POST" && (pathname === "/api/pair" || pathname === "/api/sessions" ||
      match?.[2] === "/messages" || match?.[2] === "/ask" || match?.[2] === "/model" ||
      workActionMatch?.[2] === "kind" || pathname === "/api/work-memory") &&
      !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
      json(res, 415, { error: "unsupported content type" }); return;
    }
    if (pathname === "/api/pair" && method === "POST") { await pair(req, res); return; }

    const token = bearer(req);
    const device = authenticated(token);
    function checkAuth() {
      if (authenticated(token)) return true;
      json(res, 401, { error: "unauthorized" });
      return false;
    }
    if (pathname === "/api/status" && method === "GET") {
      if (!device) { json(res, 401, { error: "unauthorized" }); return; }
      // 桌面离线时缓存档位不再代表当前可写：连同首帧一起省略，手机按「未获取到桌面权限」渲染。
      const tier = online(device.deviceId) ? accessOf(device.deviceId) : undefined;
      json(res, 200, { online: online(device.deviceId), paired: true, deviceId: device.deviceId,
        ...(tier ? { access: tier } : {}) }); return;
    }
    if (pathname === "/api/logout" && method === "POST") {
      if (!device) { json(res, 401, { error: "unauthorized" }); return; }
      const saved = await save((current) => current.devices.some((d) => d.deviceId === device.deviceId && d.appTokenHash === device.appTokenHash)
        ? replaceDevice(current, device.deviceId, { appTokenHash: null }) : null);
      if (!saved) { json(res, 401, { error: "unauthorized" }); return; }
      closeBrowsers(device.deviceId);
      json(res, 200, { ok: true }); return;
    }
    // App 目录：可用模型 / 技能 / MCP 工具（只回白名单字段，密钥与 MCP 配置不出设备）
    if (pathname === "/api/catalog" && method === "GET") {
      if (!device) { json(res, 401, { error: "unauthorized" }); return; }
      if (!online(device.deviceId)) { json(res, 503, { error: "device offline" }); return; }
      try {
        const data = await rpc(device.deviceId, "catalog.list");
        if (!checkAuth()) return;
        const catalog = object(data) ? data : {};
        const list = (value: unknown) => Array.isArray(value) ? value : [];
        json(res, 200, {
          models: list(catalog.models).map(catalogModel).filter(object),
          skills: list(catalog.skills).map(catalogSkill).filter(object),
          tools: list(catalog.tools).map(catalogTool).filter(object),
        }); return;
      } catch (error) {
        const failure = rpcFailure(error);
        json(res, failure.status, { error: failure.error }); return;
      }
    }
    // App 收件箱：桌面当前仍待答的全部问询（跨会话聚合）
    if (pathname === "/api/asks" && method === "GET") {
      if (!device) { json(res, 401, { error: "unauthorized" }); return; }
      if (!online(device.deviceId)) { json(res, 503, { error: "device offline" }); return; }
      try {
        const data = await rpc(device.deviceId, "ask.list");
        if (!checkAuth()) return;
        const asks = object(data) && Array.isArray(data.asks) ? data.asks : [];
        json(res, 200, { asks: asks.map(pendingAsk).filter(object) }); return;
      } catch (error) {
        const failure = rpcFailure(error);
        json(res, failure.status, { error: failure.error }); return;
      }
    }
    // 任务：list/get 只读，start/accept 的授权与门禁都在桌面判定。中继不缓存任务数据，也不按缓存档位放行或拒绝。
    if (pathname === "/api/tasks" || taskMatch) {
      if (!device) { json(res, 401, { error: "unauthorized" }); return; }
      if (!online(device.deviceId)) { json(res, 503, { error: "device offline" }); return; }
      const taskId = taskMatch?.[1] ? decodeURIComponent(taskMatch[1]) : "";
      if (taskMatch && (!validId(taskId) || taskId.includes("/"))) { json(res, 400, { error: "invalid task" }); return; }
      try {
        if (pathname === "/api/tasks" && method === "GET") {
          const data = await rpc(device.deviceId, "tasks.list");
          if (!checkAuth()) return;
          json(res, 200, { tasks: object(data) && Array.isArray(data.tasks) ? data.tasks.filter(object) : [] }); return;
        }
        if (!taskMatch) { json(res, 404, { error: "not found" }); return; }
        const action = taskMatch[2] === "/start" ? "tasks.start" : taskMatch[2] === "/accept" ? "tasks.accept" : null;
        if (!action && method === "GET") {
          const data = await rpc(device.deviceId, "tasks.get", { taskId });
          if (!checkAuth()) return;
          if (!object(data) || !object(data.task)) { json(res, 502, { error: "request unavailable" }); return; }
          json(res, 200, data); return;
        }
        if (!action || method !== "POST") { json(res, 404, { error: "not found" }); return; }
        const data = await rpc(device.deviceId, action, { taskId });
        if (!checkAuth()) return;
        json(res, 200, object(data) && validId(data.taskId) ? { ok: true, taskId: data.taskId } : { ok: true }); return;
      } catch (error) {
        if (!checkAuth()) return;
        const failure = taskFailure(error);
        json(res, failure.status, { error: failure.error }); return;
      }
    }
    // 飞书收集：list/get 只读；complete/set-kind/delete 与记忆读写的授权、门禁、目录校验都在桌面判定，
    // 中继只按白名单转发与重建回执，不缓存任务数据、不调飞书、不自行判定档位。
    if (pathname === "/api/work-items" || workMatch || workActionMatch) {
      if (!device) { json(res, 401, { error: "unauthorized" }); return; }
      if (!online(device.deviceId)) { json(res, 503, { error: "device offline" }); return; }
      const workAction = workActionMatch?.[2];
      if (workAction ? method !== "POST" : method !== "GET") { json(res, 404, { error: "not found" }); return; }
      let itemId = "";
      if (workMatch || workActionMatch) {
        try { itemId = decodeURIComponent((workActionMatch ?? workMatch)![1] ?? ""); }
        catch { json(res, 400, { error: "invalid request" }); return; }
        if (!validId(itemId) || itemId.includes("/")) { json(res, 400, { error: "invalid request" }); return; }
      }
      try {
        // 完成与删除没有请求体：不读 body，也就不要求 JSON 头。
        if (workAction === "complete" || workAction === "delete") {
          const action = workAction === "complete" ? "work.items.complete" : "work.items.delete";
          const data = await rpc(device.deviceId, action, { itemId });
          if (!checkAuth()) return;
          if (workAction === "delete") { json(res, 200, { ok: true }); return; }
          // 状态只认枚举，桌面回执异常时按预期终态 done 展示，不把未知值带给手机。
          const status = object(data) && typeof data.status === "string" && WORK_ITEM_STATUSES.has(data.status) ? data.status : "done";
          json(res, 200, { ok: true, status }); return;
        }
        if (workAction === "kind") {
          let input: unknown;
          try { input = await body(req); }
          catch (error) {
            json(res, error instanceof Error && error.message === "body too large" ? 413 : 400, { error: "invalid request" }); return;
          }
          if (!object(input) || typeof input.kind !== "string" || !WORK_ITEM_KINDS.has(input.kind) ||
            Object.keys(input).some((key) => key !== "kind")) {
            json(res, 400, { error: "invalid request" }); return;
          }
          await rpc(device.deviceId, "work.items.set-kind", { itemId, kind: input.kind });
          if (!checkAuth()) return;
          json(res, 200, { ok: true }); return;
        }
        if (!workMatch) {
          const pageCursor = cursor(url);
          if (pageCursor === null) { json(res, 400, { error: "invalid cursor" }); return; }
          // limit 只接受 1–50 的整数；不传就不下发该字段，让桌面用自己的默认页大小。
          const rawLimit = url.searchParams.get("limit");
          const limit = rawLimit === null ? undefined : /^\d{1,3}$/.test(rawLimit) ? Number(rawLimit) : NaN;
          if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)) {
            json(res, 400, { error: "invalid request" }); return;
          }
          // 状态分组同样可选：不传就不下发该字段；非法值在此拦下，不依赖桌面报错。
          const status = statusGroup(url);
          if (status === null) { json(res, 400, { error: "invalid request" }); return; }
          const data = await rpc(device.deviceId, "work.items.list",
            { ...(pageCursor ? { cursor: pageCursor } : {}), ...(limit !== undefined ? { limit } : {}),
              ...(status !== undefined ? { status } : {}) });
          if (!checkAuth()) return;
          const feed = object(data) ? data : {};
          const accountScope = shortText(feed.accountScope, 32);
          const auto = workAuto(feed.auto);
          // 缺 accountScope / auto 说明桌面回执不完整：不伪造空列表，按 502 交给手机重试。
          if (!accountScope || !auto) { json(res, 502, { error: "request unavailable" }); return; }
          const items = Array.isArray(feed.items) ? feed.items.map(workItemSummary).filter(object) : [];
          json(res, 200, { accountScope, items, nextCursor: shortText(feed.nextCursor, 512) ?? null, auto }); return;
        }
        const data = await rpc(device.deviceId, "work.items.get", { itemId });
        if (!checkAuth()) return;
        const detail = object(data) ? data : {};
        const summary = workItemSummary(detail.item);
        if (!object(detail.item) || !summary) { json(res, 502, { error: "request unavailable" }); return; }
        const item = detail.item;
        json(res, 200, {
          item: {
            ...summary,
            goal: shortText(item.goal, 2_000) ?? "",
            blockedReason: workBlockedReason(item.blockedReason),
            sources: Array.isArray(item.sources) ? item.sources.map(workSource).filter(object).slice(0, 20) : [],
          },
          // 读不到会话就整体 null：手机显示「未关联/状态未同步」，不旁路新查询。
          session: workSession(detail.session),
        }); return;
      } catch (error) {
        if (!checkAuth()) return;
        // 只读查询不该出现档位拒绝：真出现按 502，避免手机误判权限；写动作才映射 403。
        const failure = workAction ? workWriteFailure(error) : workFailure(error);
        json(res, failure.status, { error: failure.error }); return;
      }
    }
    // 手机端记忆：条目与目录只回 token 与相对标签，绝对路径不出中继；保存结果的业务失败看 data.ok。
    if (pathname === "/api/work-memory" || memoryMatch) {
      if (!device) { json(res, 401, { error: "unauthorized" }); return; }
      if (!online(device.deviceId)) { json(res, 503, { error: "device offline" }); return; }
      if (memoryMatch ? method !== "POST" : method !== "GET" && method !== "POST") {
        json(res, 404, { error: "not found" }); return;
      }
      let memoryId = "";
      if (memoryMatch) {
        try { memoryId = decodeURIComponent(memoryMatch[1] ?? ""); }
        catch { json(res, 400, { error: "invalid request" }); return; }
        if (!validId(memoryId) || memoryId.includes("/")) { json(res, 400, { error: "invalid request" }); return; }
      }
      try {
        if (memoryMatch) {
          const data = await rpc(device.deviceId, "work.memory.remove", { memoryId });
          if (!checkAuth()) return;
          json(res, 200, { ok: object(data) && data.ok === true }); return;
        }
        if (method === "GET") {
          const data = await rpc(device.deviceId, "work.memory.list");
          if (!checkAuth()) return;
          // 回执不是对象说明桌面响应不完整：不伪造空列表，按 502 交给手机重试。
          if (!object(data)) { json(res, 502, { error: "request unavailable" }); return; }
          const list = data;
          json(res, 200, {
            entries: Array.isArray(list.entries) ? list.entries.map(memoryEntry).filter(object).slice(0, 100) : [],
            roots: Array.isArray(list.roots) ? list.roots.map((root) => memoryDir(root, 2)).filter(object).slice(0, 4) : [],
          }); return;
        }
        let input: unknown;
        try { input = await body(req); }
        catch (error) {
          json(res, error instanceof Error && error.message === "body too large" ? 413 : 400, { error: "invalid request" }); return;
        }
        const keys = ["memoryId", "projectName", "aliases", "currentVersion", "enabled", "dirToken"];
        if (!object(input) || Object.keys(input).some((key) => !keys.includes(key))) {
          json(res, 400, { error: "invalid request" }); return;
        }
        const projectName = typeof input.projectName === "string" ? input.projectName : "";
        const dirToken = input.dirToken;
        const aliases = input.aliases;
        const version = input.currentVersion;
        if (!projectName.trim() || projectName.length > 80 || typeof dirToken !== "string" || !DIR_TOKEN.test(dirToken) ||
          (input.memoryId !== undefined && !validId(input.memoryId)) ||
          (input.enabled !== undefined && typeof input.enabled !== "boolean") ||
          (version !== undefined && version !== null && (typeof version !== "string" || version.length > 80)) ||
          (aliases !== undefined && (!Array.isArray(aliases) || aliases.length > 20 ||
            !aliases.every((alias) => typeof alias === "string" && alias.length <= 80)))) {
          json(res, 400, { error: "invalid request" }); return;
        }
        const data = await rpc(device.deviceId, "work.memory.save", {
          ...(typeof input.memoryId === "string" ? { memoryId: input.memoryId } : {}),
          projectName,
          ...(Array.isArray(aliases) ? { aliases } : {}),
          ...(typeof version === "string" || version === null ? { currentVersion: version } : {}),
          ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
          dirToken,
        });
        if (!checkAuth()) return;
        // 目录 token 失效/越界是业务结果（帧仍成功）：原样回 ok:false，由手机提示重选目录。
        if (object(data) && data.ok === false) {
          json(res, 200, { ok: false, error: shortText(data.error, 64) ?? "save_failed" }); return;
        }
        if (!object(data) || data.ok !== true) { json(res, 502, { error: "request unavailable" }); return; }
        json(res, 200, { ok: true }); return;
      } catch (error) {
        if (!checkAuth()) return;
        // 列表是只读档位：read-only 真出现按 502；保存/删除才映射 403。
        const failure = memoryMatch || method === "POST" ? workWriteFailure(error) : workFailure(error);
        json(res, failure.status, { error: failure.error }); return;
      }
    }
    if (pathname === "/api/sessions" || match) {
      if (!device) { json(res, 401, { error: "unauthorized" }); return; }
      if (!online(device.deviceId)) { json(res, 503, { error: "device offline" }); return; }
      const pageCursor = cursor(url);
      if (pageCursor === null) { json(res, 400, { error: "invalid cursor" }); return; }
      try {
        if (pathname === "/api/sessions" && method === "GET") {
          const data = await rpc(device.deviceId, "sessions.list", pageCursor ? { cursor: pageCursor } : {});
          if (!checkAuth()) return;
          const groups = Array.isArray(data) ? data : object(data) && Array.isArray(data.groups) ? data.groups : [];
          const rawSessions = object(data) && Array.isArray(data.sessions) ? data.sessions : groups.flatMap((group: unknown) =>
            object(group) && Array.isArray(group.sessions) ? group.sessions : []);
          const workspaces = object(data) && Array.isArray(data.workspaces) ? data.workspaces : groups.map((group: unknown) => object(group) ? group.workspace : null).filter(object);
          const sessions = rawSessions.filter((s: unknown) => object(s) && validId(s.id)).map((s: Record<string, unknown>) => ({
            id: s.id, title: s.title, state: s.state ?? (s.archived ? "archived" : "idle"), updatedAt: s.updatedAt, workspaceId: s.workspaceId,
          }));
          json(res, 200, { sessions, workspaces: workspaces.filter(object).map((w) => ({ id: w.id, name: w.name, kind: w.kind })),
            ...(object(data) && typeof data.nextCursor === "string" ? { nextCursor: data.nextCursor } : {}) }); return;
        }
        if (pathname === "/api/sessions" && method === "POST") {
          const input = await body(req);
          if (!checkAuth()) return;
          if (!object(input) || !validId(input.workspaceId)) { json(res, 400, { error: "invalid workspace" }); return; }
          const data = await rpc(device.deviceId, "sessions.create", { workspaceId: input.workspaceId });
          if (!checkAuth()) return;
          json(res, 200, object(data) ? data : { session: data }); return;
        }
        if (match?.[1]) {
          const sessionId = decodeURIComponent(match[1]);
          if (!validId(sessionId) || sessionId.includes("/")) { json(res, 400, { error: "invalid session" }); return; }
          if (!match[2] && method === "GET") {
            const data = await rpc(device.deviceId, "sessions.get", { sessionId, ...(pageCursor ? { cursor: pageCursor } : {}) });
            if (!checkAuth()) return;
            if (!object(data) || !object(data.session) || !Array.isArray(data.messages)) throw new Error("invalid device response");
            const session = data.session;
            const usage = sessionUsage(data.usage);
            json(res, 200, { session: { id: session.id, title: session.title, state: session.state ?? "idle" },
              messages: data.messages.filter((m: unknown) => object(m) && (m.role === "user" || m.role === "assistant"))
                .map((m: Record<string, unknown>) => {
                  const parts = Array.isArray(m.parts) ? m.parts.map(sessionToolPart).filter(object) : [];
                  return { id: m.id, role: m.role, content: m.content, createdAt: m.createdAt,
                    ...(Number.isSafeInteger(m.offset) && Number.isSafeInteger(m.totalLength) ? { offset: m.offset, totalLength: m.totalLength } : {}),
                    ...(parts.length ? { parts } : {}) };
                }),
              // usage: null 表示桌面上没有真实数据，App 整块不渲染
              usage,
              ...(typeof data.nextCursor === "string" ? { nextCursor: data.nextCursor } : {}) }); return;
          }
          // 归档：授权、副作用与「会话可见」判定都在桌面，中继只转发并保留桌面拒绝原因。
          if (match[2] === "/archive" && method === "POST") {
            try {
              const data = await rpc(device.deviceId, "sessions.archive", { sessionId });
              if (!checkAuth()) return;
              json(res, 200, object(data) ? data : { ok: true });
            } catch (error) {
              if (!checkAuth()) return;
              const failure = rpcFailure(error);
              json(res, failure.status, { error: failure.error });
            }
            return;
          }
          if (match[2] === "/model" && method === "POST") {
            const input = await body(req);
            if (!checkAuth()) return;
            if (!object(input) || !validId(input.providerId) || !validId(input.modelId) || input.modelId.length > 200 ||
              Object.keys(input).some((key) => key !== "providerId" && key !== "modelId")) {
              json(res, 400, { error: "invalid model" }); return;
            }
            try {
              await rpc(device.deviceId, "session.model", { sessionId, providerId: input.providerId, modelId: input.modelId });
            } catch (error) {
              if (!checkAuth()) return;
              const failure = rpcFailure(error);
              json(res, failure.status, { error: failure.error }); return;
            }
            if (!checkAuth()) return;
            json(res, 200, { ok: true }); return;
          }
          if (match[2] === "/messages" && method === "POST") {
            const input = await body(req);
            if (!checkAuth()) return;
            if (!object(input) || typeof input.text !== "string" || !input.text.trim() || input.text.length > 8_000) {
              json(res, 400, { error: "invalid message" }); return;
            }
            await rpc(device.deviceId, "message.send", { sessionId, text: input.text });
            if (!checkAuth()) return;
            json(res, 200, { ok: true }); return;
          }
          if (match[2] === "/ask" && method === "POST") {
            const input = await body(req);
            if (!checkAuth()) return;
            if (!object(input) || !validId(input.askId)) { json(res, 400, { error: "invalid ask" }); return; }
            // 多选答案与桌面端一致用「、」拼成单个字符串；超限一律拒绝，不截断答案。
            const value = input.answer;
            const answer = typeof value === "string"
              ? value.trim() && value.length <= 2_000 ? value : ""
              : Array.isArray(value) && value.length > 0 && value.length <= 8 &&
                value.every((item) => typeof item === "string" && item.trim() && item.length <= 200)
                ? value.join("、")
                : "";
            if (!answer) { json(res, 400, { error: "invalid answer" }); return; }
            try {
              await rpc(device.deviceId, "ask.answer", { sessionId, askId: input.askId, answer });
            } catch (error) {
              if (!checkAuth()) return;
              if (error instanceof Error && error.message === "ask expired") { json(res, 409, { error: "ask expired" }); return; }
              throw error;
            }
            if (!checkAuth()) return;
            json(res, 200, { ok: true }); return;
          }
        }
      } catch (error) {
        // 桌面判定的只读拒绝在写路径（发消息 / 建会话 / 回答）同样是 403，其它失败沿用原 503 语义。
        if (error instanceof Error && error.message === "read-only") { json(res, 403, { error: "read-only" }); return; }
        json(res, error instanceof SyntaxError ? 400 : error instanceof Error && error.message === "body too large" ? 413 : 503,
          { error: "request unavailable" }); return;
      }
    }
    json(res, 404, { error: "not found" });
  }
  const server = createServer((req, res) => {
    void route(req, res).catch(() => { if (!res.headersSent) json(res, 500, { error: "request failed" }); else res.destroy(); });
  });
  server.on("upgrade", (req, socket, head) => {
    const path = req.url;
    const browser = path === "/ws/browser";
    const origin = req.headers.origin;
    const originAllowed = origin === undefined ? !browser : APP_ORIGINS.has(origin);
    if ((path !== "/ws/device" && !browser) || !originAllowed) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return;
    }
    const wss = browser ? browserWss : deviceWss;
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  return {
    server,
    listen: () => new Promise<number>((resolvePort, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 8787, options.host ?? "127.0.0.1", () => {
        server.off("error", reject);
        const address = server.address();
        resolvePort(typeof address === "object" && address ? address.port : 0);
      });
    }),
    close: async () => {
      for (const ws of browserWss.clients) ws.terminate();
      for (const ws of deviceWss.clients) ws.terminate();
      deviceWss.close(); browserWss.close();
      for (const task of pending.values()) { clearTimeout(task.timer); task.reject(new Error("relay closing")); }
      await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
      await saveQueue;
    },
  };
}
