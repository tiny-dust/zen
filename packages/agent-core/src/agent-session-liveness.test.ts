import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import type { AgentStreamEvent } from "@vela/shared";

import { AgentSession } from "./agent-session";
import * as models from "./agent-model";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function sessionWith(model: MockLanguageModelV3, events: AgentStreamEvent[]) {
  vi.spyOn(models, "createLanguageModel").mockReturnValue(model);
  return new AgentSession({
    sessionId: "liveness", workspaceRoot: tmpdir(), protocol: "openai-chat",
    baseUrl: "http://unused.invalid", apiKey: "test", model: "test",
    permissionMode: "full", multiAgent: false, emit: (event) => events.push(event),
  });
}

describe("模型不再响应时会话必须收尾", () => {
  it("持续输出的长响应只按空闲时间判断，不因任务总时长中断", async () => {
    vi.useFakeTimers();
    const events: AgentStreamEvent[] = [];
    let push = (_text: string) => {};
    const session = sessionWith(new MockLanguageModelV3({
      doStream: { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "text-start", id: "text" });
        push = (delta) => controller.enqueue({ type: "text-delta", id: "text", delta });
      } }) },
    }), events);
    const run = session.start("long reasoning");
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      push(`progress ${i}`);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(events.filter((event) => event.type === "delta")).toHaveLength(5);
    expect(events.some((event) => event.type === "done" || event.type === "error")).toBe(false);
    await session.cancel();
    await run;
  });
  it("供应商建立流永不返回时仍有明确错误终态", async () => {
    vi.useFakeTimers();
    const events: AgentStreamEvent[] = [];
    const session = sessionWith(new MockLanguageModelV3({ doStream: () => new Promise(() => {}) }), events);
    let settled = false;
    const run = session.start("hello").then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(settled).toBe(true);
    expect(events.filter((event) => event.type === "done")).toMatchObject([{ reason: "error" }]);
    expect(events.some((event) => event.type === "error" && /超时/.test(event.message))).toBe(true);
    await run;
  });

  it("已有正文后模型流永久静默，保留正文并给出错误终态", async () => {
    vi.useFakeTimers();
    const events: AgentStreamEvent[] = [];
    const session = sessionWith(new MockLanguageModelV3({
      doStream: { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "text-start", id: "text" });
        controller.enqueue({ type: "text-delta", id: "text", delta: "partial" });
      } }) },
    }), events);
    let settled = false;
    const run = session.start("hello").then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(settled).toBe(true);
    expect(events.filter((event) => event.type === "delta")).toMatchObject([{ text: "partial" }]);
    expect(events.filter((event) => event.type === "done")).toMatchObject([{ reason: "error" }]);
    await run;
  });

  it("流永不结束且忽略 abort：取消必须解除 start 等待且只发一次终态", async () => {
    vi.useFakeTimers();
    const events: AgentStreamEvent[] = [];
    const session = sessionWith(new MockLanguageModelV3({
      doStream: { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "text-start", id: "text" });
        controller.enqueue({ type: "text-delta", id: "text", delta: "partial" });
      } }) },
    }), events);
    let settled = false;
    const run = session.start("hello").then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    await session.cancel();
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toBe(true);
    expect(events.filter((event) => event.type === "done")).toMatchObject([{ reason: "cancelled" }]);
    await run;
  });
});
