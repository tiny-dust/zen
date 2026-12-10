import { AgentRpc } from "./agent-rpc";

interface FetchRequest {
  url: string;
  method: string;
  headers: [string, string][];
  body: string | null;
}
interface FetchOpened { id: number; status: number; statusText: string; headers: [string, string][]; hasBody: boolean }
interface FetchChunk { done: boolean; chunk?: Uint8Array }

/** Keep token refresh in its original host, but pull bytes only as the Agent consumes them. */
export function installFetchBridge(rpc: AgentRpc, fetcher: typeof fetch): () => void {
  let nextId = 0;
  const streams = new Map<number, { controller: AbortController; reader: ReadableStreamDefaultReader<Uint8Array> | null }>();
  const cancel = (id: number) => {
    const stream = streams.get(id);
    if (!stream) return;
    streams.delete(id);
    stream.controller.abort();
    void stream.reader?.cancel().catch(() => undefined);
  };
  rpc.handle("fetch.open", async ([raw], context): Promise<FetchOpened> => {
    if (!raw || typeof raw !== "object" || !("url" in raw) || typeof raw.url !== "string"
      || !("method" in raw) || typeof raw.method !== "string" || !("headers" in raw) || !Array.isArray(raw.headers)
      || !("body" in raw) || !(raw.body === null || typeof raw.body === "string")) throw new Error("Invalid Agent fetch request");
    if (streams.size >= 8) throw new Error("Too many Agent model streams");
    const request = raw as FetchRequest;
    const id = ++nextId;
    const controller = new AbortController();
    const entry = { controller, reader: null as ReadableStreamDefaultReader<Uint8Array> | null };
    streams.set(id, entry);
    const abort = () => cancel(id);
    context.signal.addEventListener("abort", abort, { once: true });
    try {
      const response = await fetcher(request.url, {
        method: request.method, headers: request.headers, body: request.body, signal: controller.signal,
      });
      if (controller.signal.aborted) throw new Error("Agent fetch cancelled");
      entry.reader = response.body?.getReader() ?? null;
      if (!entry.reader) streams.delete(id);
      return { id, status: response.status, statusText: response.statusText, headers: [...response.headers], hasBody: entry.reader !== null };
    } catch (error) { cancel(id); throw error; }
    finally { context.signal.removeEventListener("abort", abort); }
  });
  rpc.handle("fetch.read", async ([id], context): Promise<FetchChunk> => {
    const entry = streams.get(Number(id));
    if (!entry?.reader) throw new Error("Agent model stream is closed");
    const abort = () => cancel(Number(id));
    context.signal.addEventListener("abort", abort, { once: true });
    try {
      const result = await entry.reader.read();
      if (result.done) { streams.delete(Number(id)); entry.reader.releaseLock(); return { done: true }; }
      return { done: false, chunk: result.value };
    } catch (error) { cancel(Number(id)); throw error; }
    finally { context.signal.removeEventListener("abort", abort); }
  });
  rpc.handle("fetch.cancel", ([id]) => cancel(Number(id)));
  return () => { for (const id of streams.keys()) cancel(id); };
}

export function createAgentFetch(rpc: AgentRpc): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const opened = await rpc.call<FetchOpened>("fetch.open", [{
      url: request.url, method: request.method, headers: [...request.headers],
      body: request.body ? await request.text() : null,
    } satisfies FetchRequest], { signal: request.signal });
    if (!opened.hasBody) return new Response(null, opened);
    const cancel = () => { void rpc.call("fetch.cancel", [opened.id]).catch(() => undefined); };
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const abort = () => {
      cancel();
      streamController?.error(new Error("Agent model stream cancelled"));
    };
    request.signal.addEventListener("abort", abort, { once: true });
    if (request.signal.aborted) { cancel(); throw new Error("Agent fetch cancelled"); }
    const body = new ReadableStream<Uint8Array>({
      start(controller) { streamController = controller; },
      async pull(controller) {
        try {
          // Model idle/abort is enforced in agent-core, not a fixed total stream duration.
          const result = await rpc.call<FetchChunk>("fetch.read", [opened.id], { timeoutMs: 0, signal: request.signal });
          if (result.done) { request.signal.removeEventListener("abort", abort); controller.close(); }
          else if (result.chunk) controller.enqueue(new Uint8Array(result.chunk));
        } catch (error) {
          request.signal.removeEventListener("abort", abort);
          cancel();
          if (!request.signal.aborted) controller.error(error);
        }
      },
      cancel() { request.signal.removeEventListener("abort", abort); cancel(); },
    }, { highWaterMark: 0 });
    return new Response(body, { status: opened.status, statusText: opened.statusText, headers: opened.headers });
  };
}
