import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { PermissionMode, SuperAgentConnection } from "@vela/shared";
import { git } from "../git-exec";
import { httpFetch } from "../http-fetch";

// Loaded by the main process at startup, before launching terminals, git, or agent workers.
// All three desktop platforms use the same HTTPS bridge. No DSH executable runs on the desktop.
const token = process.env.VELA_SUPER_AGENT_TOKEN;
delete process.env.VELA_SUPER_AGENT_TOKEN;
const endpoint = process.env.VELA_SUPER_AGENT_URL;
const repository = process.env.VELA_SUPER_AGENT_REPOSITORY?.trim().toLowerCase();

interface RunRef {
  workspaceRoot: string;
  connectionId: string;
  runId: string;
}

export interface SuperAgentRequest extends RunRef {
  approved: boolean;
  permissionMode: PermissionMode;
  prompt: string;
  signal: AbortSignal;
  onStatus?: (text: string, status: SuperAgentStatus) => void;
  /** Called after the authenticated identity check, immediately before the first side effect. */
  beforeSubmit?: () => Promise<void>;
}

const labels = {
  received: "已收到，等待服务评估",
  running: "远端工单执行中",
  waiting: "远端等待补充信息",
  review: "请到服务端评审结果",
  completed: "远端工单已完成",
  rejected: "服务未接单",
  failed: "远端工单未完成",
  stopping: "已申请停止，等待服务确认",
  stopped: "远端工单已停止",
  unknown: "远端状态待核对",
} as const;

export interface SuperAgentStatus {
  state: keyof typeof labels;
  ticketId?: string;
  sequence: number;
  text?: string;
}

export class SuperAgentUnconfirmedError extends Error {
  override name = "SuperAgentUnconfirmedError";
}

export class SuperAgentWaitingError extends Error {
  override name = "SuperAgentWaitingError";
  readonly ticketId: string;
  constructor(message: string, ticketId: string) {
    super(message);
    this.ticketId = ticketId;
  }
}

const hash = (id: string) => createHash("sha256").update(id).digest("hex");
const invalid = () => new Error("Super-agent 连接器返回了不兼容的响应。");
const interrupted = (run: RunRef, stopping = false) => new SuperAgentUnconfirmedError(
  `${stopping ? "未确认停止" : "远端状态待核对"}。服务可能仍在运行，请先查询原请求 ${hash(run.runId)}，不要重新提交。`,
);

// Reject credentials in URLs, aliases to other hosts and local paths.
function githubOrigin(value: string): string | undefined {
  return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)\/?$/i
    .exec(value.trim())?.[1]?.replace(/\.git$/i, "").toLowerCase();
}

async function localConfig(workspaceRoot: string) {
  if (!endpoint || !token || !repository) throw new Error("未配置 Super-agent 专用连接器，请先绑定服务和 GitHub 仓库。");
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error("Super-agent 连接器凭证格式无效。");
  const url = URL.parse(endpoint);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("Super-agent 需要独立的 HTTPS 服务地址。");
  }
  if (!isAbsolute(workspaceRoot) || githubOrigin(await git(workspaceRoot, ["remote", "get-url", "origin"]).catch(() => "")) !== repository) {
    throw new Error("当前工作区的 GitHub origin 与绑定仓库不一致。");
  }
  return url;
}

// Avoid passing transport errors, HTTP response headers or the remote error body to the renderer.
async function request(url: URL, path: string, method: string, binding?: string, body?: object, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000);
  const response = await httpFetch(new URL(`/vela/v1/${path}`, url), {
    method,
    redirect: "error",
    credentials: "omit",
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    headers: {
      "Cache-Control": "no-store",
      Authorization: `Bearer ${token}`,
      ...(binding && { "x-vela-binding": binding }),
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body ? JSON.stringify(body) : undefined,
  }).catch(() => { throw new Error("无法连接 Super-agent 服务，请检查网络和服务证书。"); });
  if (response.status === 401 || response.status === 403) throw new Error("Super-agent 连接凭证无效或授权已撤销。");
  if (!response.ok || !response.body) throw new Error("Super-agent 服务暂时不可用。");
  const buffers: Buffer[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 128 * 1024) {
        await reader.cancel();
        throw invalid();
      }
      buffers.push(Buffer.from(value));
    }
  } catch { throw invalid(); }
  finally { reader.releaseLock(); }
  let data: unknown;
  try { data = JSON.parse(Buffer.concat(buffers).toString("utf8")); }
  catch { throw invalid(); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalid();
  return data as Record<string, unknown>;
}

async function connect(workspaceRoot: string, probe = false, signal?: AbortSignal) {
  const url = await localConfig(workspaceRoot);
  signal?.throwIfAborted();
  const health = await request(url, "state", "GET", undefined, undefined, signal);
  const { binding, account } = health;
  if (health.protocol !== "vela-source/1" || health.repository !== repository ||
      typeof account !== "string" || !/^[a-z\d-]{1,64}$/i.test(account) ||
      typeof binding !== "string" || !/^[a-f\d]{64}$/.test(binding)) {
    throw new Error("Super-agent 服务版本或身份与绑定仓库不一致。");
  }
  if (probe && health.ready !== true) throw new Error("Super-agent 未就绪，请检查 Vela Source、授权和执行状态。");
  return { url, binding, service: `${url.host} · @${account}`, connectionId: hash(`${url.origin}\n${binding}`) };
}

export async function getSuperAgentConnection(workspaceRoot: string): Promise<SuperAgentConnection> {
  try {
    const { service, connectionId } = await connect(workspaceRoot, true);
    return { available: true, service, connectionId, repository };
  } catch (error) {
    return { available: false, reason: error instanceof Error && /^(?:未配置|当前工作区|无法连接|Super-agent)/.test(error.message)
      ? error.message : invalid().message };
  }
}

async function bind(run: RunRef, signal?: AbortSignal) {
  if (!run.runId?.trim()) throw new Error("缺少 Super-agent 请求标识。");
  const connection = await connect(run.workspaceRoot, !!signal, signal);
  if (connection.connectionId !== run.connectionId) throw new Error("Super-agent 服务身份已变化，请重新核对目标仓库与权限。");
  return { ...connection, path: `runs/${hash(run.runId)}` };
}

type Bound = Awaited<ReturnType<typeof bind>>;

async function status(bound: Bound, method = "GET", suffix = "", body?: object, signal?: AbortSignal): Promise<SuperAgentStatus> {
  const data = await request(bound.url, bound.path + suffix, method, bound.binding, body, signal);
  if (data.id !== bound.path.slice(5) || typeof data.state !== "string" || !Object.hasOwn(labels, data.state) ||
      !Number.isSafeInteger(data.sequence) || Number(data.sequence) < 1 ||
      (data.ticketId !== undefined && (typeof data.ticketId !== "string" || !/^[\w:.-]{1,160}$/.test(data.ticketId))) ||
      (!data.ticketId && ["completed", "review", "waiting", "running"].includes(data.state)) ||
      (data.text !== undefined && typeof data.text !== "string")) throw invalid();
  return {
    state: data.state as SuperAgentStatus["state"], sequence: Number(data.sequence),
    ticketId: data.ticketId as string | undefined,
    text: typeof data.text === "string" ? data.text.replaceAll(token!, "[已隐藏]") : undefined,
  };
}

export async function getSuperAgentRun(run: RunRef) {
  return status(await bind(run));
}

export async function stopSuperAgent(run: RunRef) {
  return status(await bind(run), "POST", "/stop");
}

function describe(result: SuperAgentStatus) {
  return [labels[result.state], result.ticketId && `工单 ${result.ticketId}`, result.text].filter(Boolean).join("\n");
}

async function send(run: SuperAgentRequest, followup?: { ticketId: string; messageId: string }): Promise<string> {
  if (run.approved !== true || run.permissionMode !== "full") throw new Error("Super-agent 需要完全访问权限和本次远端发送确认。");
  if (typeof run.prompt !== "string" || !run.prompt.trim() || Buffer.byteLength(run.prompt) > 32_768) {
    throw new Error("Super-agent 只接受 1 至 32768 字节的纯文本任务。");
  }
  run.signal.throwIfAborted();
  const bound = await bind(run, run.signal);
  const suffix = followup ? `/messages/${hash(followup.messageId)}` : "";
  run.signal.throwIfAborted();
  await run.beforeSubmit?.();
  run.signal.throwIfAborted();
  let result: SuperAgentStatus;
  try {
    result = await status(bound, "PUT", suffix, { prompt: run.prompt, ticketId: followup?.ticketId }, run.signal);
    let sequence = 0;
    for (;;) {
      if (result.sequence < sequence) throw invalid();
      if (result.sequence > sequence) run.onStatus?.(describe(result), result);
      sequence = result.sequence;
      if (!["received", "running", "stopping"].includes(result.state)) break;
      await delay(2000, undefined, { signal: run.signal });
      result = await status(bound, "GET", "", undefined, run.signal);
    }
  } catch {
    if (!run.signal.aborted) throw interrupted(run);
    // Cancellation uses its own deadline. Disconnecting the local request never proves cancellation.
    try {
      result = await status(bound, "POST", "/stop");
      for (let i = 0; result.state === "stopping" && i < 4; i++) {
        await delay(500);
        result = await status(bound);
      }
    } catch { throw interrupted(run, true); }
    if (result.state !== "stopped" && result.state !== "completed") throw interrupted(run, true);
  }
  if (result.state === "completed") return describe(result);
  if (result.state === "stopped") throw new DOMException(describe(result), "AbortError");
  if (result.state === "unknown") throw interrupted(run);
  if (result.state === "waiting" || result.state === "review") throw new SuperAgentWaitingError(describe(result), result.ticketId!);
  throw new Error(describe(result));
}

export function runSuperAgent(run: SuperAgentRequest): Promise<string> {
  return send(run);
}

export async function followupSuperAgent(run: SuperAgentRequest & { ticketId: string; messageId: string }) {
  if (!run.ticketId?.trim() || !run.messageId?.trim()) throw new Error("请指定原工单和补充消息标识。");
  return send(run, run);
}
