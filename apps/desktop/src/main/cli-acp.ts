import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { cliExecutionEnv, stripAnsi } from "./cli-env";
import { terminateAgentCommands } from "./agent-process-cleanup";

/**
 * ACP（Agent Client Protocol）客户端：JSON-RPC 2.0 over stdio，双向。
 *
 * 与批次 A 的单向 JSONL 不同，ACP 是「客户端发请求 + 服务端发通知 + 服务端反向请求」：
 * initialize → session/new → session/prompt，正文从 session/update 通知里取，
 * 工具权限由服务端发 session/request_permission，客户端必须应答，否则这一轮会一直等。
 *
 * 权限默认拒绝：没有审批通道时不能假装放行。接审批卡之前，任何 allow 都不会被选中。
 */

const PROTOCOL_VERSION = 1;
const CLIENT_NAME = "zen";
const CLIENT_VERSION = "1.0.0";
const STDERR_TAIL_LIMIT = 4000;
/** 握手与建会话的超时：CLI 起不来时要给出可读错误，而不是永远等 */
const HANDSHAKE_TIMEOUT_MS = 20_000;

export interface AcpPermissionRequest {
  /** 本次权限请求的 id（服务端给的 JSON-RPC id）：回执与去重都按它关联 */
  id: string;
  /** 请求涉及的会话 */
  sessionId: string;
  /** 服务端给的提示，如 “Allow Edit?” */
  title: string;
  /** 工具名（如果有） */
  tool: string | null;
}

export interface AcpRunOptions {
  /** 已解析的绝对路径 */
  path: string;
  /** 子命令，如 ["acp"] */
  args: string[];
  cwd: string;
  prompt: string;
  /** 正文增量（agent_message_chunk） */
  onDelta: (text: string) => void;
  /**
   * 权限决策。缺省一律拒绝；返回 true 才选中 allow 类选项。
   * 可以是异步的（等用户点审批卡）；超时、拒绝、运行已结束时都按拒绝处理。
   */
  onPermission?: (request: AcpPermissionRequest) => boolean | Promise<boolean>;
  /** 权限请求观察者：即使拒绝也要让上层知道（接审批卡前的埋点） */
  onPermissionRequest?: (request: AcpPermissionRequest) => void;
}

export interface AcpRun {
  /** Actual process-group root; host retains mutation authority through descendant cleanup. */
  pid?: number;
  done: Promise<{ ok: boolean; exitCode: number | null; error?: string }>;
  stop: () => void;
}

interface RpcFrame {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

const OPTION_ALLOW = new Set(["allow_once", "allow_always", "allow"]);

interface PermissionOption {
  optionId?: unknown;
  kind?: unknown;
  name?: unknown;
}

/** 从服务端的权限请求里取工具名与提示；字段缺失时给保守默认值 */
function permissionOf(params: unknown): {
  request: AcpPermissionRequest;
  options: PermissionOption[];
} {
  const raw = (params ?? {}) as Record<string, unknown>;
  const toolCall = raw.toolCall as Record<string, unknown> | undefined;
  const options = Array.isArray(raw.options) ? (raw.options as PermissionOption[]) : [];
  const title =
    (typeof toolCall?.title === "string" && toolCall.title) ||
    (typeof raw.title === "string" && raw.title) ||
    "Agent 请求使用工具";
  const tool =
    (typeof toolCall?.kind === "string" && toolCall.kind) ||
    (typeof toolCall?.title === "string" && toolCall.title) ||
    null;
  return {
    request: {
      id: "",
      sessionId: typeof raw.sessionId === "string" ? raw.sessionId : "",
      title,
      tool,
    },
    options,
  };
}

/** 选中的 allow 选项；没有 allow 选项就返回 null（按拒绝处理） */
function allowOptionId(options: PermissionOption[]): string | null {
  for (const option of options) {
    if (typeof option.optionId === "string" && typeof option.kind === "string" && OPTION_ALLOW.has(option.kind)) {
      return option.optionId;
    }
  }
  return null;
}

export function startAcpRun(options: AcpRunOptions): AcpRun {
  const child: ChildProcessWithoutNullStreams = spawn(options.path, options.args, {
    cwd: options.cwd,
    env: cliExecutionEnv(options.path),
    shell: false,
    detached: process.platform !== "win32",
  });

  let nextId = 0;
  const newId = (kind: string) => `${kind}-${++nextId}`;
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
  let sessionId: string | null = null;
  let settled = false;
  let stopped = false;
  let stopping = false;
  let exited = false;
  let stderr = "";
  let buffer = "";
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  let finish: (result: { ok: boolean; exitCode: number | null; error?: string }) => void = () => undefined;
  const result = new Promise<{ ok: boolean; exitCode: number | null; error?: string }>((resolve) => {
    finish = (result) => {
      if (settled) return;
      settled = true;
      for (const item of pending.values()) {
        if (item.timer) clearTimeout(item.timer);
        item.reject(new Error(result.error ?? "ACP 会话已结束"));
      }
      pending.clear();
      answeredPermissions.clear();
      resolve(result);
    };
  });
  const exitedPromise = new Promise<void>(resolve => child.once("exit", () => resolve()));
  // A prompt response is only a logical result. Never reconcile files or acknowledge
  // a permission change until the owned process group is confirmed stopped.
  const done = result.then(async (outcome) => {
    if (!child.pid) return outcome;
    stopProcess();
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 3000);
      void exitedPromise.then(() => { clearTimeout(timer); resolve(); });
    });
    await terminateAgentCommands([child.pid]);
    return outcome;
  }).finally(() => clearTimeout(killTimer));
  void done.catch(() => undefined);

  function send(frame: RpcFrame): void {
    if (exited || child.stdin.destroyed) return;
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
    } catch (error) {
      finish({ ok: false, exitCode: null, error: error instanceof Error ? error.message : "写入 ACP 失败" });
    }
  }

  function request(method: string, params: unknown, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<unknown> {
    const id = newId(method.replace(/[^a-z]+/gi, "-").toLowerCase());
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            pending.delete(id);
            reject(new Error(`ACP ${method} 超时（${timeoutMs}ms）`));
          }, timeoutMs)
        : undefined;
      pending.set(id, { resolve, reject, timer });
      send({ id, method, params });
    });
  }

  function respond(id: string | number, result: unknown): void {
    send({ id, result });
  }

  function respondError(id: string | number, message: string, code = -32000): void {
    send({ id, error: { code, message } });
  }

  /** 已应答的权限请求：重复回执（用户连点、迟到决定）不会二次写入 */
  const answeredPermissions = new Set<string>();

  function settlePermission(
    rawId: string | number,
    optionId: string | null,
    approved: boolean,
  ): void {
    const key = String(rawId);
    if (answeredPermissions.has(key) || settled || exited) {
      return;
    }
    answeredPermissions.add(key);
    if (approved && optionId) {
      respond(rawId, { outcome: { outcome: "selected", optionId } });
      return;
    }
    respond(rawId, { outcome: { outcome: "cancelled" } });
  }

  function handlePermission(rawId: string | number, params: unknown): void {
    const { request: info, options: permissionOptions } = permissionOf(params);
    const request: AcpPermissionRequest = {
      ...info,
      id: String(rawId),
      sessionId: info.sessionId || sessionId || "",
    };
    const optionId = allowOptionId(permissionOptions);
    // 没有 allow 选项就没有可批准的动作：直接拒绝，不打扰用户
    if (!optionId) {
      settlePermission(rawId, null, false);
      return;
    }
    if (!options.onPermission) {
      options.onPermissionRequest?.(request);
      settlePermission(rawId, optionId, false);
      return;
    }
    // 权限请求必须应答：先挂起等用户决定，拒绝/超时/运行结束都回 cancelled
    options.onPermissionRequest?.(request);
    // 回调可能同步抛错：放进 Promise 链里，任何异常都按拒绝结算
    void Promise.resolve()
      .then(() => options.onPermission!(request))
      .then((approved) => settlePermission(rawId, optionId, approved === true))
      .catch(() => settlePermission(rawId, optionId, false));
  }

  function handleFrame(frame: RpcFrame): void {
    // 服务端 → 客户端请求
    if (typeof frame.method === "string" && frame.id !== undefined) {
      if (frame.method === "session/request_permission") {
        handlePermission(frame.id, frame.params);
        return;
      }
      // 未实现的反向请求：明确回错，避免对面挂住
      respondError(frame.id, `未支持的方法：${frame.method}`);
      return;
    }
    // 通知：正文分片
    if (frame.method === "session/update") {
      const params = frame.params as { update?: Record<string, unknown> } | undefined;
      const update = params?.update;
      if (update?.sessionUpdate === "agent_message_chunk") {
        const content = update.content as { type?: string; text?: string } | undefined;
        if (content?.type === "text" && typeof content.text === "string" && content.text) {
          options.onDelta(content.text);
        }
      }
      return;
    }
    // 响应
    if (frame.id === undefined) return;
    const item = pending.get(String(frame.id));
    if (!item) return;
    pending.delete(String(frame.id));
    if (item.timer) clearTimeout(item.timer);
    if (frame.error) {
      item.reject(new Error(frame.error.message ?? "ACP 请求失败"));
      return;
    }
    item.resolve(frame.result);
  }

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += stripAnsi(chunk);
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "").trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
      if (!line.startsWith("{")) continue;
      try {
        handleFrame(JSON.parse(line) as RpcFrame);
      } catch {
        // 半行/非 JSON：忽略，下一行继续
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + stripAnsi(chunk)).slice(-STDERR_TAIL_LIMIT);
  });

  child.on("error", (error) => {
    finish({ ok: false, exitCode: null, error: error.message });
  });

  child.on("close", (code) => {
    exited = true;
    if (killTimer) clearTimeout(killTimer);
    const error = code === 0 ? undefined : (stderr.trim().slice(-500) || `cli exited with code ${code}`);
    finish({ ok: code === 0, exitCode: code, error });
  });

  // 握手 → 建会话 → 发首条消息；任何一步失败都结束并透出原因
  void (async () => {
    try {
      await request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      const created = (await request("session/new", { cwd: options.cwd, mcpServers: [] })) as
        | { sessionId?: unknown }
        | undefined;
      const id = typeof created?.sessionId === "string" ? created.sessionId : null;
      if (!id) throw new Error("ACP 未返回 sessionId");
      sessionId = id;
      await request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: options.prompt }] }, 0);
      // prompt 的响应表示这一轮结束；进程可能还在，这里主动收掉
      finish({ ok: true, exitCode: 0 });
      stopProcess();
    } catch (error) {
      finish({ ok: false, exitCode: null, error: error instanceof Error ? error.message : "ACP 失败" });
      stopProcess();
    }
  })();

  function stopProcess(): void {
    if (exited || stopping) return;
    stopping = true;
    const pid = child.pid;
    if (!pid) return;
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
      return;
    }
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
    killTimer = setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, 3000);
  }

  function stop(): void {
    if (stopped || exited) return;
    stopped = true;
    // 先请求取消（agent 有机会收尾），再终止进程
    if (sessionId) send({ method: "session/cancel", params: { sessionId } });
    finish({ ok: false, exitCode: null, error: "ACP 会话已停止" });
    stopProcess();
  }

  return { done, stop, pid: child.pid };
}
