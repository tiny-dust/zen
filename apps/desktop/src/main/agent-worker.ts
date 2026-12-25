import { AgentSession, registerMcpRuntime } from "@vela/agent-core";
import type { AgentSessionConfig } from "@vela/agent-core";
import type { AgentStreamEvent } from "@vela/shared";
import { AgentRpc } from "./agent-rpc";
import { createAgentFetch } from "./agent-fetch-bridge";
import { AgentEventBuffer } from "./agent-event-buffer";
import { BRIDGE_KEYS } from "./agent-process-types";
import type { AgentWorkerMessage, WorkerConfig } from "./agent-process-types";

/** This entry deliberately imports no Electron main-process modules or SQLite repositories. */
const port = process.parentPort;
if (!port) throw new Error("Agent worker requires an Electron parent port");
const rpc = new AgentRpc((message) => port.postMessage(message));
let session: AgentSession | null = null;
let writes = Promise.resolve();
let outbound = Promise.resolve();
let storageError: Error | null = null;
let fatalSent = false;

function send(message: AgentWorkerMessage): void { port.postMessage(message); }
function snapshot(): void {
  if (session) send({ agent: 1, kind: "state", state: session.getRunState(), tree: session.agentTree });
}
function failWorker(message: string): void {
  if (fatalSent) return;
  fatalSent = true;
  // A fatal worker failure is supervision, not an ordinary model/insert error.
  // The host must stop this process before publishing child/parent terminal states.
  snapshot();
  send({ agent: 1, kind: "fatal", message });
  void session?.cancel().catch(() => { process.exitCode = 1; });
}
const eventBuffer = new AgentEventBuffer(enqueueEvent);
function emit(event: AgentStreamEvent): void { eventBuffer.push(event); }
function enqueueEvent(event: AgentStreamEvent): void {
  // Preserve event ordering, and never announce successful completion before queued writes settle.
  outbound = outbound.then(async () => {
    if (event.type === "done") {
      await writes.catch(() => undefined);
      if (storageError) {
        send({ agent: 1, kind: "event", event: { type: "error", sessionId: event.sessionId, message: "模型历史保存失败，请检查磁盘后继续；本轮不会自动重放工具" } });
        event = { ...event, reason: "error" };
      }
    }
    if (event.type !== "delta" && event.type !== "reasoning_delta" && event.type !== "tool_progress") snapshot();
    send({ agent: 1, kind: "event", event });
  });
  void outbound.catch(() => { process.exitCode = 1; });
}

rpc.handle("session.init", ([raw]) => {
  if (session) throw new Error("Agent session is already initialized");
  if (!raw || typeof raw !== "object" || !("sessionId" in raw) || typeof raw.sessionId !== "string"
    || !("workspaceRoot" in raw) || typeof raw.workspaceRoot !== "string" || !("bridges" in raw)
    || !raw.bridges || typeof raw.bridges !== "object") throw new Error("Invalid Agent initialization");
  const { bridges, hasModelFetch, hasApprovalGate, ...data } = raw as WorkerConfig;
  const callbacks: Record<string, unknown> = {};
  for (const key of BRIDGE_KEYS) {
    const names = bridges[key];
    if (!names) continue;
    const methods: Record<string, (...args: unknown[]) => unknown> = {};
    for (const name of names) {
      if (typeof name !== "string" || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(name)) throw new Error("Invalid Agent bridge method");
      if (key === "modelHistoryStore" && name === "loadFrameworkState") {
        methods[name] = () => writes.then(() => rpc.call(`${key}.${name}`, []));
      } else if (key === "modelHistoryStore") {
        methods[name] = (...args) => {
          // AgentSession mutates its message array immediately after enqueueing rewrite.
          // Snapshot now, not when a slow preceding database write finally completes.
          const snapshot = structuredClone(args);
          writes = writes.then(() => rpc.call(`${key}.${name}`, snapshot)).then(() => undefined);
          void writes.catch((error: unknown) => {
            if (storageError) return;
            storageError = error instanceof Error ? error : new Error("History write failed");
            // Stop additional side effects once their conversation history cannot be saved.
            void session?.cancel().catch(() => { process.exitCode = 1; });
          });
          return writes;
        };
      } else if (key === "servicesBridge") {
        methods[name] = name === "settle" ? (...args) => rpc.call(`${key}.${name}`, args, { timeoutMs: 0 }) : (...args) => {
          void rpc.call(`${key}.${name}`, args).catch(() => failWorker("命令进程登记失败，无法确认后台服务状态；本轮已中断"));
        };
      } else {
        methods[name] = (...args) => rpc.call(`${key}.${name}`, args, { timeoutMs: 0 });
      }
    }
    callbacks[key] = methods;
  }
  registerMcpRuntime(async () => ({
    callMcpTool: (server, tool, args, signal) => rpc.call("mcp.call", [server, tool, args], { signal, timeoutMs: 0 }),
  }));
  const config: AgentSessionConfig = {
    ...data, ...callbacks,
    modelFetch: hasModelFetch ? createAgentFetch(rpc) : undefined,
    approvalGate: hasApprovalGate ? (request) => rpc.call("approvalGate", [request]) : undefined,
    emit,
  };
  session = new AgentSession(config);
  snapshot();
});

const commands = ["start", "cancel", "pause", "resume", "updatePermissionMode", "approve", "reject", "insert", "resolveAsk", "retrySubAgent", "cancelSubAgent"] as const;
for (const command of commands) {
  rpc.handle(`session.${command}`, async (args) => {
    if (!session) throw new Error("Agent session is not initialized");
    const method = session[command];
    // The name is selected from the fixed list above, never from arbitrary renderer input.
    const result = await Reflect.apply(method, session, args);
    eventBuffer.flush();
    await outbound;
    await writes.catch(() => undefined);
    snapshot();
    return result;
  });
}

port.on("message", (event) => rpc.receive(event.data));
const heartbeat = setInterval(() => send({ agent: 1, kind: "heartbeat" }), 1000);
heartbeat.unref();
process.on("uncaughtException", () => {
  failWorker("Agent 工作进程发生异常，已中断本轮");
});
process.on("unhandledRejection", () => {
  failWorker("Agent 工作进程发生未处理错误，已中断本轮");
});
send({ agent: 1, kind: "ready" });
