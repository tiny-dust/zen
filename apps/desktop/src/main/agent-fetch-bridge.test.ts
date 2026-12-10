import { describe, expect, it, vi } from "vitest";
import { AgentRpc } from "./agent-rpc";
import { installFetchBridge, createAgentFetch } from "./agent-fetch-bridge";

function setup(fetcher: typeof fetch) {
  let host: AgentRpc;
  let worker: AgentRpc;
  host = new AgentRpc((message) => queueMicrotask(() => worker.receive(message)));
  worker = new AgentRpc((message) => queueMicrotask(() => host.receive(message)));
  const dispose = installFetchBridge(host, fetcher);
  return { fetcher: createAgentFetch(worker), close: () => { dispose(); host.close(); worker.close(); } };
}

describe("Agent model fetch stream bridge", () => {
  it("streams without buffering the response or losing headers/status", async () => {
    const encoder = new TextEncoder();
    const bridge = setup(vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode("first")); controller.enqueue(encoder.encode("second")); controller.close(); },
    }), { headers: { "content-type": "text/event-stream" }, status: 201 })));
    const response = await bridge.fetcher("https://example.invalid/responses", { method: "POST", body: "{}" });
    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(await response.text()).toBe("firstsecond");
    bridge.close();
  });

  it("cancel after receiving response headers aborts the upstream request", async () => {
    let upstream: AbortSignal | null | undefined;
    const bridge = setup(vi.fn(async (_input, init) => {
      upstream = init?.signal;
      return new Response(new ReadableStream({ start() {} }));
    }));
    const controller = new AbortController();
    const response = await bridge.fetcher("https://example.invalid/responses", { signal: controller.signal });
    const read = response.body!.getReader().read().catch(() => "cancelled");
    controller.abort();
    await read;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(upstream?.aborted).toBe(true);
    bridge.close();
  });

  it("process disposal releases all upstream readers", async () => {
    const cancel = vi.fn();
    const bridge = setup(vi.fn(async () => new Response(new ReadableStream({ cancel }))));
    await bridge.fetcher("https://example.invalid/responses");
    bridge.close();
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledOnce();
  });
});
