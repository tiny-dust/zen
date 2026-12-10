import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentEventBuffer } from "./agent-event-buffer";
afterEach(() => vi.useRealTimers());

describe("Agent delta IPC batching", () => {
  it("coalesces burst deltas before crossing into the Electron host", async () => {
    vi.useFakeTimers();
    const emit = vi.fn();
    const buffer = new AgentEventBuffer(emit);
    for (let i = 0; i < 100; i++) buffer.push({ type: "delta", sessionId: "s1", text: "a" });
    expect(emit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(16);
    expect(emit).toHaveBeenCalledExactlyOnceWith({ type: "delta", sessionId: "s1", text: "a".repeat(100) });
  });
  it("flushes before tool/terminal events and preserves reasoning and child ordering", () => {
    const emit = vi.fn();
    const buffer = new AgentEventBuffer(emit);
    buffer.push({ type: "reasoning_delta", sessionId: "s1", text: "think" });
    buffer.push({ type: "delta", sessionId: "s1", text: "answer" });
    buffer.push({ type: "delta", sessionId: "s1:child", text: "child" });
    buffer.push({ type: "done", sessionId: "s1", reason: "stop" });
    expect(emit.mock.calls.map(([event]) => event.type)).toEqual(["reasoning_delta", "delta", "delta", "done"]);
    expect(emit.mock.calls[1]?.[0].text).toBe("answer");
  });
});
