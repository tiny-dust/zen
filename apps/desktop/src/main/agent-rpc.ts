/** Private, bounded request/reply channel shared by the main and Agent processes. */
type RpcMessage =
  | { rpc: 1; kind: "request"; id: number; method: string; args: unknown[] }
  | { rpc: 1; kind: "reply"; id: number; value?: unknown; error?: string }
  | { rpc: 1; kind: "cancel"; id: number };

type Handler = (args: unknown[], context: { signal: AbortSignal }) => unknown | Promise<unknown>;
interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  clean(): void;
}

export class AgentRpc {
  private nextId = 0;
  private closed: Error | null = null;
  private readonly pending = new Map<number, Pending>();
  private readonly active = new Map<number, AbortController>();
  private readonly handlers = new Map<string, Handler>();

  constructor(private readonly send: (message: RpcMessage) => void) {}

  get pendingCount(): number { return this.pending.size; }

  handle(method: string, handler: Handler): void { this.handlers.set(method, handler); }

  call<T = unknown>(
    method: string,
    args: unknown[],
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    if (options.signal?.aborted) return Promise.reject(new Error("Agent RPC cancelled"));
    if (this.pending.size >= 256) return Promise.reject(new Error("Agent RPC queue is full"));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cancel = (message: string) => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        pending.clean();
        pending.reject(new Error(message));
        this.trySend({ rpc: 1, kind: "cancel", id });
      };
      const onAbort = () => cancel("Agent RPC cancelled");
      const timeoutMs = options.timeoutMs ?? 30_000;
      const clean = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      // Messages arrive only through the private, versioned parent/child pipe.
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, clean });
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs > 0) timer = setTimeout(() => cancel(`Agent RPC ${method} timed out`), timeoutMs);
      try {
        this.send({ rpc: 1, kind: "request", id, method, args });
      } catch (error) {
        this.pending.delete(id);
        clean();
        reject(error);
      }
    });
  }

  receive(value: unknown): boolean {
    if (this.closed || !value || typeof value !== "object" || !("rpc" in value) || value.rpc !== 1
      || !("id" in value) || !Number.isSafeInteger(value.id) || !("kind" in value)) return false;
    const id = Number(value.id);
    if (value.kind === "reply") {
      const pending = this.pending.get(id);
      if (!pending) return true; // cancelled/timed out response from this generation
      this.pending.delete(id);
      pending.clean();
      if ("error" in value && typeof value.error === "string") pending.reject(new Error(value.error));
      else pending.resolve("value" in value ? value.value : undefined);
      return true;
    }
    if (value.kind === "cancel") {
      this.active.get(id)?.abort();
      this.active.delete(id);
      return true;
    }
    if (value.kind !== "request" || !("method" in value) || typeof value.method !== "string"
      || !("args" in value) || !Array.isArray(value.args)) return false;
    const handler = this.handlers.get(value.method);
    if (!handler || this.active.size >= 256 || this.active.has(id)) {
      this.trySend({ rpc: 1, kind: "reply", id, error: "Unknown Agent RPC method or queue is full" });
      return true;
    }
    const controller = new AbortController();
    const args = value.args;
    this.active.set(id, controller);
    void Promise.resolve().then(() => handler(args, { signal: controller.signal })).then(
      (result) => {
        if (!controller.signal.aborted) this.trySend({ rpc: 1, kind: "reply", id, value: result });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) this.trySend({
          rpc: 1, kind: "reply", id,
          error: error instanceof Error ? error.message.slice(0, 1500) : "Agent RPC failed",
        });
      },
    ).finally(() => this.active.delete(id));
    return true;
  }

  close(reason: string | Error = "Agent channel closed"): void {
    if (this.closed) return;
    this.closed = typeof reason === "string" ? new Error(reason) : reason;
    for (const pending of this.pending.values()) { pending.clean(); pending.reject(this.closed); }
    this.pending.clear();
    for (const controller of this.active.values()) controller.abort();
    this.active.clear();
  }

  private trySend(message: RpcMessage): void {
    if (this.closed) return;
    try { this.send(message); } catch { this.close("Agent channel closed"); }
  }
}
