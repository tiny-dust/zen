import { join } from "node:path";
import { utilityProcess } from "electron";
import type { AgentSession, AgentSessionConfig } from "@vela/agent-core";
import type { AgentStreamEvent, PermissionMode } from "@vela/shared";
import { AgentRpc } from "./agent-rpc";
import { serviceBridgeTimeout } from "./managed-services";
import { installFetchBridge } from "./agent-fetch-bridge";
import { terminateAgentCommands } from "./agent-process-cleanup";
import { BRIDGE_KEYS, IDLE_SESSION_STATE } from "./agent-process-types";
import type { AgentSessionHandle, SessionState, WorkerConfig } from "./agent-process-types";

interface AgentChild {
  postMessage(value: unknown): void;
  on(event: "message", listener: (value: unknown) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  kill(): boolean;
}
interface ProcessOptions {
  spawn?: () => AgentChild;
  startupMs?: number;
  heartbeatMs?: number;
  cancelMs?: number;
  bridgeMs?: number;
}
const live = new Set<ProcessAgentSession>();

/** Apply to every owned worker, including side chats and background sessions. */
export async function updateAgentProcessesPermissionMode(mode: PermissionMode): Promise<void> {
  const results = await Promise.allSettled([...live].map((session) => session.updatePermissionMode(mode)));
  if (results.some((result) => result.status === "rejected")) {
    throw new Error("部分 Agent 的权限更新失败，相关运行已停止；继续发送时将使用新权限");
  }
}

/** Each session has its own event loop. No network port or renderer-provided host methods. */
export class ProcessAgentSession implements AgentSessionHandle {
  readonly sessionId: string;
  private state: SessionState = { ...IDLE_SESSION_STATE };
  private tree: AgentSession["agentTree"] = null;
  private readonly child: AgentChild;
  private readonly rpc: AgentRpc;
  private readonly ready: Promise<void>;
  private resolveReady: () => void = () => undefined;
  private rejectReady: (error: Error) => void = () => undefined;
  private readonly wireConfig: WorkerConfig;
  private readonly timers: { startup?: ReturnType<typeof setTimeout>; heartbeat?: ReturnType<typeof setInterval>; idle?: ReturnType<typeof setTimeout> } = {};
  private lastHeartbeat = Date.now();
  private closed = false;
  private exited = false;
  private terminal = false;
  private initialized = false;
  private initialization: Promise<unknown> | null = null;
  private permissionUpdates: Promise<void> = Promise.resolve();
  private cancelRequested = false;
  private readonly cancellationError = new Error("Agent session cancelled");
  private cleanup: Promise<void> = Promise.resolve();
  private readonly trackedPids = new Set<number>();
  // Normal settlement hands background services to the registry. The worker may
  // still receive abort while awaiting that handoff and must be able to upgrade it.
  private readonly ownedPids = new Set<number>();
  private readonly inFlightBridges = new Set<Promise<unknown>>();
  private readonly exitedPromise: Promise<void>;
  private resolveExited: () => void = () => undefined;
  private readonly releaseFetch: () => void;

  constructor(private readonly config: AgentSessionConfig, private readonly options: ProcessOptions = {}) {
    this.sessionId = config.sessionId;
    this.exitedPromise = new Promise((resolve) => { this.resolveExited = resolve; });
    this.ready = new Promise<void>((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    // Constructor failures are surfaced by start(), without an unhandled ready rejection.
    void this.ready.catch(() => undefined);
    this.child = options.spawn?.() ?? utilityProcess.fork(join(__dirname, "agent-worker.js"), [], {
      serviceName: `Agent ${this.sessionId}`, stdio: "inherit",
    });
    this.rpc = new AgentRpc((message) => this.child.postMessage(message));
    this.releaseFetch = config.modelFetch ? installFetchBridge(this.rpc, async (input, init) => {
      const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const base = new URL(config.baseUrl);
      if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname.replace(/\/$/, "") + "/")) {
        throw new Error("Agent model fetch target is outside the configured provider");
      }
      return config.modelFetch!(input, init);
    }) : () => undefined;
    const { emit: _emit, modelFetch: _fetch, approvalGate: _gate, summarizeHistory: _summary, resourceLock: _lock, ...data } = config;
    // Only data and names cross the pipe; callback closures and Electron objects stay here.
    const snapshot: Record<string, unknown> = { ...data };
    const bridges: WorkerConfig["bridges"] = {};
    for (const key of BRIDGE_KEYS) {
      delete snapshot[key];
      const bridge = config[key];
      if (!bridge) continue;
      const methods = Object.entries(bridge).filter((entry): entry is [string, (...args: unknown[]) => unknown] => typeof entry[1] === "function" && entry[0] !== "beginRun" && entry[0] !== "endRun");
      bridges[key] = methods.map(([name]) => name);
      for (const [name, method] of methods) {
        this.rpc.handle(`${key}.${name}`, async (args, context) => {
          if (context.signal.aborted || this.closed) throw new Error("Agent session is closed");
          if (key === "servicesBridge" && name === "track") {
            const input = args[0];
            if (!input || typeof input !== "object" || !("pid" in input) || typeof input.pid !== "number"
              || !Number.isSafeInteger(input.pid) || input.pid <= 1 || input.pid === process.pid
              || !("sessionId" in input) || typeof input.sessionId !== "string"
              || (input.sessionId !== this.sessionId && !input.sessionId.startsWith(`${this.sessionId}::`))) {
              throw new Error("Invalid Agent command owner");
            }
            this.trackedPids.add(input.pid);
            this.ownedPids.add(input.pid);
          } else if (key === "servicesBridge" && name === "settle" && !this.ownedPids.has(args[0] as number)) {
            throw new Error("Agent command is not tracked by this run");
          }
          const operation = Promise.resolve().then(async () => {
            if (key === "servicesBridge" && name === "settle") {
              const outcome = args[1];
              if (outcome && typeof outcome === "object" && "interrupted" in outcome && outcome.interrupted === true) {
                const pid = Number(args[0]);
                if (!this.ownedPids.has(pid)) throw new Error("Agent command is not tracked by this run");
                this.trackedPids.add(pid);
                try { await terminateAgentCommands([pid]); }
                catch (error) {
                  // Never allow the worker to release its terminal ResourceLock and continue
                  // while a cancelled command still owns files or child processes.
                  this.fail("Agent 命令停止未确认，本轮已中断；清理完成前不会启动替代任务");
                  throw error;
                }
              }
            }
            return Reflect.apply(method, bridge, args);
          });
          this.inFlightBridges.add(operation);
          // A side-effect deadline retires the entire worker. Rejecting only this RPC would
          // release its ResourceLock while the host operation might still be changing a page.
          const serviceStart = key === "managedServicesBridge" && ["tryAcquireCommand", "acquire", "restart"].includes(name);
          const deadline = setTimeout(() => this.fail(`Agent 宿主工具 ${key}.${name} 无响应，本轮已中断；待清理完成后可继续`),
            options.bridgeMs ?? (serviceStart ? serviceBridgeTimeout : 30_000));
          try {
            const result = await operation;
            if (key === "servicesBridge" && name === "settle") {
              this.trackedPids.delete(Number(args[0]));
              if ((args[1] as { interrupted?: boolean } | undefined)?.interrupted) this.ownedPids.delete(Number(args[0]));
            }
            return result;
          } finally { clearTimeout(deadline); this.inFlightBridges.delete(operation); }
        });
      }
    }
    this.wireConfig = { ...snapshot, bridges, hasModelFetch: !!config.modelFetch, hasApprovalGate: !!config.approvalGate } as WorkerConfig;
    if (config.approvalGate) this.rpc.handle("approvalGate", ([request]) => config.approvalGate!(request as Parameters<NonNullable<AgentSessionConfig["approvalGate"]>>[0]));
    this.rpc.handle("mcp.call", async ([server, tool, args], { signal }) => {
      if (typeof server !== "string" || typeof tool !== "string"
        || !config.mcpTools?.some((item) => item.serverName === server && item.name === tool)) throw new Error("MCP tool is not enabled in this session");
      const { callMcpTool } = await import("./mcp-ipc");
      const onAbort = () => this.fail("MCP 调用已取消，本轮已中断；外部执行状态需确认，不会自动重试");
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) { onAbort(); throw new Error("MCP call cancelled"); }
      const operation = callMcpTool(server, tool, args, signal);
      this.inFlightBridges.add(operation);
      const timer = setTimeout(() => this.fail("MCP 工具长时间无响应，本轮已中断；外部执行状态需确认，不会自动重试"), 120_000);
      try { return await operation; }
      finally { clearTimeout(timer); signal.removeEventListener("abort", onAbort); this.inFlightBridges.delete(operation); }
    });
    this.child.on("message", (message) => this.receive(message));
    this.child.on("exit", (code) => {
      this.exited = true;
      this.resolveExited();
      if (!this.closed) this.fail(`Agent 独立进程意外退出（${code}），已保存收到的输出，可以继续发送消息`);
    });
    this.timers.startup = setTimeout(() => this.fail("Agent 独立进程启动超时，请重试"), options.startupMs ?? 15_000);
    const heartbeatMs = options.heartbeatMs ?? 15_000;
    this.timers.heartbeat = setInterval(() => {
      if (Date.now() - this.lastHeartbeat > heartbeatMs) this.fail("Agent 独立进程失去响应，已中断本轮，可以继续发送消息");
    }, Math.min(1000, Math.max(10, heartbeatMs / 2)));
    this.timers.heartbeat.unref?.();
    live.add(this);
  }

  get agentTree() { return this.tree; }
  getRunState(): SessionState { return { ...this.state }; }
  canInsert(): ReturnType<AgentSession["canInsert"]> {
    if (this.closed || !this.state.runActive) return { ok: false, error: "当前没有运行中的任务" };
    if (this.state.inserting) return { ok: false, error: "已有插入任务在执行" };
    if (this.state.waitingApproval || this.state.waitingAskCount) return { ok: false, error: "请先处理当前审批或提问" };
    return { ok: true };
  }

  async start(...args: Parameters<AgentSession["start"]>): Promise<void> {
    this.state = { ...IDLE_SESSION_STATE, runActive: true };
    await this.config.managedServicesBridge?.beginRun?.();
    await this.config.cuaBridge?.beginRun?.();
    try {
      await this.ready;
      this.initialization = this.rpc.call("session.init", [this.wireConfig]);
      await this.initialization;
      // A policy received during initialization must reach the worker before its first tool.
      await this.permissionUpdates;
      this.initialized = true;
      await this.rpc.call("session.start", args, { timeoutMs: 0 });
    } catch (error) {
      // 只有本会话主动停机关闭通道时才由 cancel() 收尾。提前 reject 会使
      // runner 在 done(cancelled) 之前发出 error，掩盖真实的取消结果。
      if (error !== this.cancellationError) throw error;
      await this.cleanup;
    }
  }
  async pause(): Promise<void> {
    await this.config.cuaBridge?.endRun?.();
    await this.config.managedServicesBridge?.endRun?.("pause");
    await this.config.discussionBridge?.endRun?.();
    await this.control("pause", []);
    await this.config.managedServicesBridge?.endRun?.("pause");
  }
  async resume(): Promise<void> {
    this.state.runActive = true;
    this.terminal = false;
    await this.config.managedServicesBridge?.beginRun?.();
    await this.config.cuaBridge?.beginRun?.();
    await this.control("resume", [], 0);
  }
  async approve(...args: Parameters<AgentSession["approve"]>): Promise<void> { await this.control("approve", args, 0); }
  async updatePermissionMode(...args: Parameters<AgentSession["updatePermissionMode"]>): Promise<void> {
    if (this.closed) return;
    // An update may arrive while the worker is still initializing.
    this.wireConfig.permissionMode = args[0];
    if (!this.initialization) return;
    const operation = this.permissionUpdates.then(async () => {
      try {
        await this.initialization;
        await this.control("updatePermissionMode", args, 5000);
      } catch (error) {
        if (this.closed) return;
        this.fail("权限更新未能同步到 Agent，本轮已停止；继续发送时将使用新权限");
        throw error;
      }
    });
    this.permissionUpdates = operation.catch(() => undefined);
    await operation;
  }
  async reject(...args: Parameters<AgentSession["reject"]>): Promise<void> { await this.control("reject", args, 0); }
  async insert(...args: Parameters<AgentSession["insert"]>): ReturnType<AgentSession["insert"]> { return this.control("insert", args, 0); }
  async resolveAsk(...args: Parameters<AgentSession["resolveAsk"]>): Promise<boolean> { return this.control<boolean>("resolveAsk", args); }
  async retrySubAgent(...args: Parameters<AgentSession["retrySubAgent"]>): Promise<boolean> {
    clearTimeout(this.timers.idle);
    this.state.runActive = true;
    this.terminal = false;
    await this.config.managedServicesBridge?.beginRun?.();
    await this.config.cuaBridge?.beginRun?.();
    const result = await this.control<boolean>("retrySubAgent", args);
    if (!result) {
      await this.config.cuaBridge?.endRun?.();
      this.state = { ...IDLE_SESSION_STATE };
      await this.config.managedServicesBridge?.endRun?.("done");
    }
    return result;
  }
  async cancelSubAgent(...args: Parameters<AgentSession["cancelSubAgent"]>): ReturnType<AgentSession["cancelSubAgent"]> {
    return this.control("cancelSubAgent", args);
  }

  async cancel(): Promise<void> {
    if (this.closed) return this.cleanup;
    this.cancelRequested = true;
    await this.config.cuaBridge?.endRun?.();
    await this.config.managedServicesBridge?.endRun?.("cancel");
    await this.config.discussionBridge?.endRun?.();
    try {
      if (this.initialized) await this.rpc.call("session.cancel", [], { timeoutMs: this.options.cancelMs ?? 3000 });
    } catch { /* hard termination below handles a blocked event loop or ignored abort */ }
    this.close(this.cancellationError, "cancel");
    await this.cleanup;
    if (!this.terminal) this.emitTerminal("cancelled");
  }

  /** Shutdown/idle release. Never replay a command or start an automatic replacement. */
  dispose(): void { this.close("Agent session closed", "dispose"); }

  private async control<T = unknown>(method: string, args: unknown[], timeoutMs?: number): Promise<T> {
    clearTimeout(this.timers.idle);
    await this.ready;
    return this.rpc.call<T>(`session.${method}`, args, { timeoutMs });
  }

  private receive(value: unknown): void {
    if (this.closed) return;
    if (this.rpc.receive(value)) return;
    if (!value || typeof value !== "object" || !("agent" in value) || value.agent !== 1 || !("kind" in value)) return;
    this.lastHeartbeat = Date.now();
    if (value.kind === "ready") { clearTimeout(this.timers.startup); this.resolveReady(); return; }
    if (value.kind === "fatal" && "message" in value && typeof value.message === "string") {
      this.fail(value.message);
      return;
    }
    if (value.kind === "state" && "state" in value && "tree" in value) {
      this.state = value.state as SessionState;
      this.tree = value.tree as AgentSession["agentTree"];
    } else if (value.kind === "event" && "event" in value) {
      const event = value.event as AgentStreamEvent;
      // Nested sessions are normalized by agent-core; only this parent gets a terminal lifecycle.
      if (event.sessionId === this.sessionId && event.type === "done" && event.phase !== "insert") {
        void this.config.cuaBridge?.endRun?.();
        void this.config.managedServicesBridge?.endRun?.(event.reason === "error" ? "failure" : "done");
        void this.config.discussionBridge?.endRun?.().catch(() => this.fail("团队讨论停止未确认，请稍后重试"));
        this.terminal = true;
        this.state = { ...IDLE_SESSION_STATE };
        // Keep retryable child state briefly; new user turns always construct a new process.
        this.timers.idle = setTimeout(() => this.dispose(), 5 * 60_000);
        this.timers.idle.unref?.();
      }
      this.emitEvent(event);
    }
  }

  private fail(message: string): void {
    if (this.closed) return;
    this.close(message, "failure");
    if (!this.terminal && !this.cancelRequested) {
      this.settleAgentTree("error", message);
      this.emitEvent({ type: "error", sessionId: this.sessionId, message });
      this.emitTerminal("error");
    }
  }

  private emitTerminal(reason: "error" | "cancelled"): void {
    if (this.terminal) return;
    this.terminal = true;
    this.settleAgentTree(reason, reason === "cancelled" ? "主会话已取消" : "Agent 工作进程中断，子任务未完成");
    this.emitEvent({ type: "done", sessionId: this.sessionId, reason });
  }

  private settleAgentTree(reason: "error" | "cancelled", message: string): void {
    if (!this.tree) return;
    let changed = false;
    const at = Date.now();
    const agents = this.tree.agents.map(node => {
      if (node.status === "done" || node.status === "error" || node.status === "cancelled") return node;
      changed = true;
      return { ...node, status: reason, reason, endedAt: at, waitingUser: false, busyResource: null,
        error: message, log: [...node.log, { t: at, text: message }] };
    });
    if (!changed) return;
    this.tree = { ...this.tree, agents, concurrency: { ...this.tree.concurrency, running: 0 } };
    // The renderer seals the run on error/done. Publish the last known children
    // first even when a dead/unresponsive worker cannot acknowledge cancellation.
    this.emitEvent({ type: "agent_tree", ...this.tree });
  }

  private emitEvent(event: AgentStreamEvent): void {
    try { this.config.emit(event); }
    catch {
      // Event listeners run in the Electron host. A persistence/UI listener must never
      // turn a worker failure into an uncaught exception that takes down the desktop.
      console.warn("[agent-process] 会话事件处理失败");
      this.fail("会话事件处理失败，本轮已中断，请检查存储后继续");
    }
  }

  private close(reason: string | Error, validationReason: "cancel" | "failure" | "dispose"): void {
    if (this.closed) return;
    this.closed = true;
    void this.config.cuaBridge?.endRun?.();
    const validationRelease = Promise.all([
      this.config.managedServicesBridge?.endRun?.(validationReason), this.config.discussionBridge?.endRun?.(),
    ]);
    this.state = { ...IDLE_SESSION_STATE };
    clearTimeout(this.timers.startup); clearTimeout(this.timers.idle); clearInterval(this.timers.heartbeat);
    const closedError = typeof reason === "string" ? new Error(reason) : reason;
    this.rejectReady(closedError);
    this.rpc.close(closedError);
    this.releaseFetch();
    live.delete(this);
    if (!this.exited) this.child.kill();
    // Cross-platform cleanup verifies the entire tracked process tree, including orphaned descendants.
    const commands = terminateAgentCommands([...this.trackedPids]);
    // A killed worker cannot acknowledge more calls. Wait for actual exit and already issued
    // host operations before permitting a replacement to modify the same workspace/browser.
    const settled = Promise.all([commands, validationRelease, this.exitedPromise, Promise.allSettled([...this.inFlightBridges])])
      .then(async()=>{
        await this.config.managedServicesBridge?.endRun?.(validationReason);
        await this.config.discussionBridge?.endRun?.();
        await this.config.mutationBridge?.abortPending?.();
        await this.config.mutationBridge?.complete?.();
      });
    this.cleanup = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Agent 清理尚未确认完成，请稍后再试；不会重复执行工具")), 5000);
      settled.then(() => { clearTimeout(timer); resolve(); }, (error) => { clearTimeout(timer); reject(error); });
    });
    // The first cleanup attempt may time out. Once the actual operations settle, a later
    // user request must be allowed to recover instead of inheriting a permanently rejected gate.
    void settled.then(() => { this.cleanup = Promise.resolve(); }, () => undefined);
    // Failure is retained for cancel()/next run; never emit an unhandled rejection.
    void this.cleanup.catch((error) => console.warn("[agent-process] 命令清理未确认:", error instanceof Error ? error.message : "cleanup failed"));
    this.trackedPids.clear();
    this.ownedPids.clear();
  }
}

export async function shutdownAgentProcesses(): Promise<void> {
  await Promise.allSettled([...live].map((session) => session.cancel()));
}
