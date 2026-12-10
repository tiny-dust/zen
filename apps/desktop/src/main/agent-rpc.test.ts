import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRpc } from "./agent-rpc";

afterEach(() => vi.useRealTimers());

function pair() {
  let host: AgentRpc;
  let worker: AgentRpc;
  host = new AgentRpc((message) => queueMicrotask(() => worker.receive(message)));
  worker = new AgentRpc((message) => queueMicrotask(() => host.receive(message)));
  return { host, worker };
}

describe("private Agent RPC", () => {
  it("routes simultaneous replies by request id and rejects unknown methods", async () => {
    const { host, worker } = pair();
    worker.handle("double", async ([value]) => Number(value) * 2);
    expect(await Promise.all([host.call("double", [2]), host.call("double", [3])])).toEqual([4, 6]);
    await expect(host.call("constructor", [])).rejects.toThrow("Unknown Agent RPC");
    host.close(); worker.close();
  });

  it("bounds a hung request and ignores its late reply", async () => {
    vi.useFakeTimers();
    const { host, worker } = pair();
    let finish: (value: unknown) => void = () => undefined;
    worker.handle("hung", () => new Promise((resolve) => { finish = resolve; }));
    const result = host.call("hung", [], { timeoutMs: 30 }).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(31);
    expect(await result).toContain("timed out");
    finish("late");
    await vi.advanceTimersByTimeAsync(0);
    expect(host.pendingCount).toBe(0);
    worker.handle("healthy", () => "ok");
    expect(await host.call("healthy", [])).toBe("ok");
    host.close(); worker.close();
  });

  it("abort reaches the remote operation and removes its pending waiter", async () => {
    const { host, worker } = pair();
    let signal: AbortSignal | undefined;
    worker.handle("hung", (_args, context) => {
      signal = context.signal;
      return new Promise(() => undefined);
    });
    const controller = new AbortController();
    const result = host.call("hung", [], { signal: controller.signal }).catch((error: Error) => error.message);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    controller.abort();
    await result;
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(signal?.aborted).toBe(true);
    expect(host.pendingCount).toBe(0);
    host.close(); worker.close();
  });

  it("worker loss rejects even long running calls without a deadline", async () => {
    const { host, worker } = pair();
    worker.handle("start", () => new Promise(() => undefined));
    const result = host.call("start", [], { timeoutMs: 0 }).catch((error: Error) => error.message);
    host.close("Agent process exited");
    expect(await result).toBe("Agent process exited");
    await expect(host.call("start", [])).rejects.toThrow("Agent process exited");
    worker.close();
  });

  it("a send failure cannot leave a pending request", async () => {
    const rpc = new AgentRpc(() => { throw new Error("pipe closed"); });
    await expect(rpc.call("start", [])).rejects.toThrow("pipe closed");
    expect(rpc.pendingCount).toBe(0);
    rpc.close();
  });
});
