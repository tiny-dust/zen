import { tmpdir } from "node:os";
import { tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AgentStreamEvent } from "@vela/shared";
import * as models from "../agent-model";
import { FrameworkTurn } from "../framework-run";
import { ModelWait } from "../model-wait";
import { runWorker } from "./worker";

const call = (toolName: string, args: object, toolCallId = "first") =>
  ({ type: "tool-call", toolName, toolCallId, input: JSON.stringify(args) } as const);
const read = call("readFile", { path: "a.ts" });
const write = call("writeFile", { path: "b.ts" });
const ask = call("askUser", { question: "Which version?" }, "ask");
const delegate = (id = "first") => call("researchTask", { task: "Check fields" }, id);
type Step = string | ReturnType<typeof call>[] | null;
const waiters: ModelWait[] = [];

afterEach(() => {
  for (const wait of waiters.splice(0)) wait.dispose();
  vi.restoreAllMocks();
});

function setup(steps: Step[], background = false) {
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const result = steps.shift();
      if (result === undefined) throw new Error("Unexpected model call");
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        if (Array.isArray(result)) {
          for (const item of result) controller.enqueue(item);
        } else {
          controller.enqueue({ type: "text-start", id: "text" });
          controller.enqueue({ type: "text-delta", id: "text", delta: result ?? "partial" });
          controller.enqueue({ type: "text-end", id: "text" });
        }
        controller.enqueue({ type: "finish",
          finishReason: { unified: result === null ? "length" : Array.isArray(result) ? "tool-calls" : "stop", raw: undefined },
          usage: {
            inputTokens: { total: 12, noCache: 7, cacheRead: 5, cacheWrite: undefined },
            outputTokens: { total: 4, text: 4, reasoning: undefined },
          },
        });
        controller.close();
      } }) };
    },
  });
  vi.spyOn(models, "createLanguageModel").mockReturnValue(model);
  const events: AgentStreamEvent[] = [];
  const review = vi.fn(async (): Promise<string | undefined> => undefined);
  const execute = vi.fn(async () => "source code");
  const controller = new AbortController();
  const wait = new ModelWait(controller.signal);
  waiters.push(wait);
  const file = tool({ inputSchema: z.object({ path: z.string() }), execute });
  const turn = new FrameworkTurn({
    config: {
      sessionId: "chat", workspaceRoot: tmpdir(), protocol: "openai-chat",
      model: "test", providerId: "provider", permissionMode: "default",
      baseUrl: "https://unused.invalid", apiKey: "credential", emit: event => events.push(event),
      taskScope: background ? { tools: [], paths: [] } : undefined,
    },
    instructions: "host rules", messages: [], review, wait, openTools: new Map(), signal: controller.signal,
    tools: { readFile: file, writeFile: file, askUser: file },
  });
  const run = () => runWorker(turn, { messages: [{ role: "user", content: "private input" }] });
  return { events, turn, controller, run, review, execute, requests: model.doStreamCalls };
}

it("answers a simple request in one generation and leaves publication to the Engine", async () => {
  const h = setup(["hello"]);
  await expect(h.run()).resolves.toEqual({ kind: "ready", text: "hello" });
  expect(h.requests).toHaveLength(1);
  expect(h.events.map(event => event.type)).toEqual(["step_start", "usage"]);
  expect(JSON.stringify(h.requests)).not.toContain("credential");
});

it("isolates a read-only researcher even if provider call IDs overlap, with one usage per generation", async () => {
  const h = setup([[delegate()], [read], "evidence", "answer"]);
  await expect(h.run()).resolves.toEqual({ kind: "ready", text: "answer" });
  expect(h.requests[1]!.tools?.map(tool => tool.name)).toEqual(["readFile"]);
  expect(JSON.stringify(h.requests[1]!.prompt)).not.toContain("private input");
  expect(JSON.stringify(h.requests[2]!.prompt)).toContain("source code");
  expect(JSON.stringify(h.requests[3]!.prompt)).toContain("evidence");
  const starts = h.events.filter(event => event.type === "tool_start");
  expect(starts.map(item => item.toolName)).toEqual(["researchTask", "readFile"]);
  expect(starts[0]!.toolCallId).not.toBe(starts[1]!.toolCallId);
  const usage = h.events.filter(event => event.type === "usage");
  expect(usage).toHaveLength(4);
  for (const event of usage) expect(event).toMatchObject({ inputTokens: 12, cachedInputTokens: 5, outputTokens: 4 });
  expect(usage.map(event => event.agentId)).toEqual([undefined, starts[0]!.toolCallId, starts[0]!.toolCallId, undefined]);
  expect(h.review).toHaveBeenCalledOnce();
  expect(h.turn.host.openTools.size).toBe(0);
});

it("returns a durable question without executing the live user callback", async () => {
  const h = setup([[ask]]);
  await expect(h.run()).resolves.toEqual({ kind: "waiting", text: "Which version?" });
  expect(h.execute).not.toHaveBeenCalled();
});

it("reports blockers on background tasks without leaving them waiting or marking success", async () => {
  const blocked = setup([[call("reportBlocked", { reason: "Missing file" })]], true);
  await expect(blocked.run()).rejects.toThrow(/Missing file/);
  expect(blocked.requests[0]!.tools?.map(tool => tool.name)).not.toContain("askUser");
  const attempted = setup([[ask]], true);
  await expect(attempted.run()).rejects.toThrow(/后台任务/);
  expect(attempted.execute).not.toHaveBeenCalled();
});

it("rejects ambiguous, duplicate and incomplete responses before a write", async () => {
  for (const step of [[write, ask], [write, write], null]) {
    const h = setup([step]);
    await expect(h.run()).rejects.toThrow();
    expect(h.execute).not.toHaveBeenCalled();
  }
});

it("does not repeat a provider tool call on another step of the same worker", async () => {
  const h = setup([[write], [write]]);
  await expect(h.run()).rejects.toThrow(/重复/);
  expect(h.execute).toHaveBeenCalledOnce();
});

it("holds tool side effects through pause and cancellation during review", async () => {
  const h = setup([[write]]);
  h.review.mockImplementation(async () => { h.turn.pause(); return undefined; });
  const running = h.run();
  await vi.waitFor(() => expect(h.review).toHaveBeenCalledOnce());
  expect(h.execute).not.toHaveBeenCalled();
  h.controller.abort();
  await expect(running).rejects.toThrow();
  h.turn.resume();
  expect(h.execute).not.toHaveBeenCalled();
});

it("enforces read-only, no recursive delegation, step and child budgets", async () => {
  for (const step of [delegate(), write]) {
    const h = setup([[delegate()], [step]]);
    await expect(h.run()).rejects.toThrow();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.requests).toHaveLength(2);
  }
  const repeated = setup([[delegate()], ...Array.from({ length: 8 }, (_, n) => [call("readFile", { path: "x" }, String(n))])]);
  await expect(repeated.run()).rejects.toThrow(/步骤上限/);
  expect(repeated.requests).toHaveLength(9);
  const many = setup([[delegate("a"), delegate("b")], "first", "second", [delegate("c")]]);
  await expect(many.run()).rejects.toThrow(/次数上限/);
  expect(many.requests).toHaveLength(4);
});
