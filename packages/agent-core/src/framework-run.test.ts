import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentStreamEvent } from "@vela/shared";
import type { AgentSessionConfig } from "./agent-config";
import { AgentSession } from "./agent-session";
import { assertTaskPath } from "./task-tool-scope";

const local = "deepseek-superagent-local";
type Framework = "openai-agents" | "deep-agents" | typeof local;
type Step = string | { name: string; args: Record<string, unknown> };
type Request = { messages: Array<{role: string; content: string}>; tools: Array<{function: {name: string}}> };
const roots: string[] = [];
function temp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vela-framework-")));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness(framework: Framework, steps: Step[], options?: Partial<AgentSessionConfig>) {
  const events: AgentStreamEvent[] = [];
  const requests: Request[] = [];
  const root = temp();
  let saved: string | undefined;
  const config: AgentSessionConfig = {
    framework, sessionId: "session", providerId: "example", workspaceRoot: root,
    protocol: "openai-chat", baseUrl: "https://mock.invalid", apiKey: "fixture", model: "test-model",
    permissionMode: "default", emit: (event) => { events.push(event); },
    modelHistoryStore: {
      append: vi.fn(), rewrite: vi.fn(), loadFrameworkState: async () => saved,
      saveFrameworkState: async state => { saved = state; },
    },
    ...options,
  };
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    if (String(input) !== "https://mock.invalid/v1/chat/completions") throw new Error("unexpected network request");
    requests.push(JSON.parse(String(init.body)));
    const step = steps.shift();
    if (!step) throw new Error("No scripted response");
    const delta = typeof step === "string" ? { role: "assistant", content: step } : {
      role: "assistant", tool_calls: [{ index: 0, id: "call_" + requests.length, type: "function",
        function: { name: step.name, arguments: JSON.stringify(step.args) } }],
    };
    const chunk = (delta: object, finish_reason: string | null, usage?: object) =>
      "data: " + JSON.stringify({ id: "chat-" + requests.length, object: "chat.completion.chunk", created: 1,
        model: "test-model", choices: [{ index: 0, delta, finish_reason }], usage }) + "\n\n";
    return new Response(chunk(delta, null) + chunk({}, typeof step === "string" ? "stop" : "tool_calls",
      { prompt_tokens: 15, completion_tokens: 7, total_tokens: 22, prompt_tokens_details: { cached_tokens: 5 } }) +
      "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });
  vi.stubGlobal("fetch", fetch);
  return { events, requests, config, fetch, root, session: new AgentSession(config), state: () => saved };
}

const write = { name: "writeFile", args: { path: "result.txt", content: "tested" } };
async function waitForApproval(events: AgentStreamEvent[]) {
  await vi.waitFor(() => {
    const error = events.find(event => event.type === "error");
    expect(error).toBeUndefined();
    expect(events.some(event => event.type === "approval_request")).toBe(true);
  }, { timeout: 5000 });
  return events.find(event => event.type === "approval_request")!.request.approvalId;
}

describe.each<Framework>(["openai-agents", "deep-agents", local])("%s adapter", framework => {
  it("runs real framework tools through a mock streaming provider, accounts for each step and restores history", async () => {
    const h = harness(framework, [{ name: "readFile", args: { path: "info.txt" } }, "done", "second"]);
    writeFileSync(join(h.root, "info.txt"), "sample-output");
    await h.session.start("first");
    expect(h.events.filter(event => event.type === "error")).toEqual([]);
    expect(h.events.filter(event => event.type === "done")).toEqual([{ type: "done", sessionId: "session", reason: "stop" }]);
    expect(h.events.filter(event => event.type === "usage")).toMatchObject([
      { inputTokens: 15, outputTokens: 7, cachedInputTokens: 5 }, { inputTokens: 15, outputTokens: 7, cachedInputTokens: 5 },
    ]);
    expect(h.requests[0]?.tools.map(item => item.function.name)).toContain(framework === local ? "researchTask" : framework === "openai-agents" ? "reviewCode" : "task");
    expect(h.requests[1]?.messages).toContainEqual(expect.objectContaining({ role: "tool", content: "sample-output" }));
    expect(h.state()).toBeTruthy();
    expect(h.state()).not.toContain("fixture");
    await new AgentSession(h.config).start("next");
    expect(h.events.filter(event => event.type === "error")).toEqual([]);
    const restored = JSON.stringify(h.requests[2]?.messages);
    if (framework === local) {
      expect(restored).toContain("first");
      expect(restored).toContain("done");
      expect(restored).not.toContain("sample-output");
    } else expect(restored).toContain("sample-output");
    expect(h.fetch).toHaveBeenCalledTimes(3);
  }, 12000);

  it.each([false, true])("requires a matching one-time decision before writing (%s)", async approved => {
    const h = harness(framework, [write, "done"]);
    const running = h.session.start("write");
    const approvalId = await waitForApproval(h.events);
    await h.session.approve({ approvalId: "stale", approved: true });
    expect(existsSync(join(h.root, "result.txt"))).toBe(false);
    await h.session.approve({ approvalId, approved });
    await running;
    expect(h.events.filter(event => event.type === "error")).toEqual([]);
    expect(h.events.filter(event => event.type === "tool_end")).toMatchObject([{ state: approved ? "ok" : "denied" }]);
    if (approved) expect(readFileSync(join(h.root, "result.txt"), "utf8")).toBe("tested");
    else expect(existsSync(join(h.root, "result.txt"))).toBe(false);
  });

  it("cancels during an approval and prevents late side effects", async () => {
    const h = harness(framework, [write]);
    const running = h.session.start("write");
    const approvalId = await waitForApproval(h.events);
    await h.session.cancel();
    await h.session.approve({ approvalId, approved: true });
    await running;
    expect(existsSync(join(h.root, "result.txt"))).toBe(false);
    expect(h.events.filter(event => event.type === "done")).toMatchObject([{ reason: "cancelled" }]);
  });

  it("delegates to read-only subagents and counts their usage once", async () => {
    const route = framework === "deep-agents"
      ? { name: "task", args: { description: "review this", subagent_type: "general-purpose" } }
      : { name: framework === local ? "researchTask" : "reviewCode", args: { task: "review this" } };
    const h = harness(framework, [route, "expert opinion", "answer"]);
    await h.session.start("inspect");
    expect(h.events.filter(event => event.type === "error")).toEqual([]);
    const names = h.requests[1]!.tools.map(item => item.function.name);
    expect(names).toContain("readFile");
    expect(names).not.toContain("writeFile");
    expect(names).not.toContain("runTerminal");
    expect(JSON.stringify(h.requests[2]!.messages)).toContain("expert opinion");
    expect(h.events.filter(event => event.type === "usage")).toHaveLength(3);
    expect(h.events.filter(event => event.type === "usage" && event.agentId)).toHaveLength(1);
    expect(h.events.filter(event => event.type === "tool_end")).toMatchObject([{ toolName: route.name, state: "ok" }]);
    expect(h.events.filter(event => event.type === "delta")).toMatchObject([{ text: "answer" }]);
  });

  it("holds a granted write while paused and resumes exactly once", async () => {
    const h = harness(framework, [write, "done"]);
    const running = h.session.start("write");
    const approvalId = await waitForApproval(h.events);
    await h.session.pause();
    await h.session.approve({ approvalId, approved: true });
    expect(existsSync(join(h.root, "result.txt"))).toBe(false);
    await h.session.resume();
    await running;
    expect(h.events.filter(event => event.type === "tool_end")).toMatchObject([{ state: "ok" }]);
    expect(h.events.filter(event => event.type === "done")).toMatchObject([{ reason: "stop" }]);
  });

  it("keeps shared planning read only in full mode and rejects image/OAuth incompatibilities", async () => {
    const h = harness(framework, ["plan"], { planReadOnly: true, permissionMode: "full" });
    await h.session.start("plan-only");
    const names = h.requests[0]!.tools.map(item => item.function.name);
    expect(names).toContain("readFile");
    expect(names).not.toContain("writeFile");
    expect(names).not.toContain("runTerminal");
    expect(() => new AgentSession({ ...h.config, chatgptPlan: true })).toThrow(/ChatGPT/);
    expect(() => new AgentSession({ ...h.config, taskScope: { tools: ["shell"], paths: [h.root] } })).toThrow(/shell/);
    await expect(new AgentSession(h.config).start("image", [], [{ name: "x.jpg", dataUrl: "x" }])).rejects.toThrow(/图片/);
  });

  it("enforces a worktree grant against links even under full permission", async () => {
    const root = temp();
    const other = temp();
    writeFileSync(join(other, "other.txt"), "not-for-model");
    symlinkSync(other, join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    const h = harness(framework, [{ name: "readFile", args: { path: "link/other.txt" } }, "done"], {
      workspaceRoot: root, permissionMode: "full", taskScope: { tools: ["read"], paths: [root] },
    });
    await h.session.start("read");
    expect(h.events.filter(event => event.type === "error")).toEqual([]);
    expect(h.requests[0]!.tools.map(t => t.function.name)).not.toContain("writeFile");
    expect(h.events.filter(event => event.type === "tool_end")).toMatchObject([{ state: "error" }]);
    expect(JSON.stringify(h.requests)).not.toContain("not-for-model");
  });
});

describe("DeepSeek local Engine", () => {
  it("persists the real decision and assignment, routes clarification to the same worker and finishes once", async () => {
    const h = harness(local, [{ name: "askUser", args: { question: "Which folder?" } }, "Completed", "Next result"],
      { frameworkRunId: "first-turn" });
    await h.session.start("Check the folder");
    expect(h.events.filter(e => e.type === "error")).toEqual([]);
    const waiting = JSON.parse(h.state()!).current;
    expect(waiting.decision).toMatchObject({ kind: "accept", strength: "explicit", ticketId: waiting.ticket.id });
    expect(waiting.ticket.attention.question).toBe("Which folder?");
    expect(waiting.thread.subscriptions).toEqual([waiting.ticket.id]);
    expect(waiting.ticket.assignments).toMatchObject([{ state: "running", report: { state: "waiting" } }]);
    expect(h.events.filter(e => e.type === "delta")).toMatchObject([{ text: "Which folder?" }]);

    await new AgentSession({ ...h.config, frameworkRunId: "clarification" }).start("src");
    expect(h.events.filter(e => e.type === "error")).toEqual([]);
    const done = JSON.parse(h.state()!).current;
    const assignmentId = waiting.ticket.assignments[0].id;
    expect(done.ticket).toMatchObject({
      id: waiting.ticket.id, ended: { outcome: "completed", by: "executor" },
      assignments: [{ id: assignmentId, state: "ended", report: { state: "ready" } }],
      inputs: [{ kind: "trigger", deliveredTo: assignmentId, readAt: expect.any(String) }],
      undelivered: [],
    });
    expect(done.ticket.attention).toBeUndefined();
    expect(h.requests[1]!.messages.slice(-3).map(m => m.content)).toEqual(["Check the folder", "Which folder?", "src"]);
    expect(h.events.filter(e => e.type === "delta").map(e => e.text)).toEqual(["Which folder?", "Completed"]);
    await new AgentSession({ ...h.config, frameworkRunId: "new-request" }).start("src");
    expect(JSON.parse(h.state()!).current.ticket.id).not.toBe(waiting.ticket.id);
    await new AgentSession(h.config).start("changed under the same id");
    expect(h.fetch).toHaveBeenCalledTimes(3);
    expect(h.events.filter(e => e.type === "error")).toMatchObject([{ message: expect.stringContaining("未重复执行") }]);
  });

  it("accepts a fresh request after an explicitly stopped ticket", async () => {
    const h = harness(local, [write, "started fresh"]);
    const run = h.session.start("write");
    await waitForApproval(h.events);
    await h.session.cancel();
    await run;
    await vi.waitFor(() => expect(JSON.parse(h.state()!).current.ticket.ended?.outcome).toBe("stopped"));
    await new AgentSession(h.config).start("new work");
    expect(h.events.filter(e => e.type === "error")).toEqual([]);
    expect(h.events.filter(e => e.type === "delta")).toMatchObject([{ text: "started fresh" }]);
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });

  it("commits the assignment before tools, reconciles a crash and never replays the old write", async () => {
    const h = harness(local, [write, "checked"], { frameworkRunId: "interrupted" });
    const run = h.session.start("write");
    const approvalId = await waitForApproval(h.events);
    const crash = h.state()!;
    expect(JSON.parse(crash).current.ticket.assignments[0].report.state).toBe("progress");
    await h.session.cancel();
    await run;
    await h.session.approve({ approvalId, approved: true });
    await vi.waitFor(() => expect(JSON.parse(h.state()!).current.ticket.ended?.outcome).toBe("stopped"));
    const store = h.config.modelHistoryStore!;
    let checkpoint = crash;
    const restart = {
      ...h.config, frameworkRunId: "check",
      modelHistoryStore: { ...store, loadFrameworkState: async () => checkpoint,
        saveFrameworkState: async (state: string) => { checkpoint = state; } },
    };
    await new AgentSession(restart).start("check");
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(checkpoint).current.ticket.assignments[0].report.state).toBe("failed");
    expect(h.events.filter(e => e.type === "error").at(-1)?.message).toContain("本次未执行");
    await new AgentSession(restart).start("check");
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(existsSync(join(h.root, "result.txt"))).toBe(false);
  });

  it("fails closed on a foreign session, damaged state or failed checkpoint write", async () => {
    const h = harness(local, ["ok", write], { permissionMode: "full" });
    await h.session.start("first");
    const store = h.config.modelHistoryStore!;
    const other = new AgentSession({ ...h.config, sessionId: "different" });
    await other.start("foreign");
    await new AgentSession({ ...h.config, modelHistoryStore: { ...store, loadFrameworkState: async () => "{" } }).start("bad");
    await new AgentSession({ ...h.config, modelHistoryStore: {
      ...store, saveFrameworkState: async () => { throw new Error("No disk space"); },
    } }).start("write");
    expect(h.events.filter(e => e.type === "error")).toHaveLength(3);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(existsSync(join(h.root, "result.txt"))).toBe(false);
  });
});

it("rejects a previously granted root replaced with a symlink or junction", async () => {
  const parent = temp();
  const root = join(parent, "allowed");
  mkdirSync(root);
  const scope = { tools: ["file_write" as const], paths: [root] };
  const path = join(root, "new-file.txt");
  await expect(assertTaskPath(scope, path)).resolves.toBeUndefined();
  renameSync(root, join(parent, "previous"));
  symlinkSync(temp(), root, process.platform === "win32" ? "junction" : "dir");
  await expect(assertTaskPath(scope, path)).rejects.toThrow(/授权目录/);
});

it("Deep Agents stores scratch files in thread state and does not write a project file", async () => {
  const h = harness("deep-agents", [
    { name: "write_file", args: { file_path: "/notes.txt", content: "private-note" } }, "saved",
    { name: "read_file", args: { file_path: "/notes.txt" } }, "done",
  ], { taskScope: { tools: [], paths: [] } });
  await h.session.start("keep a note");
  expect(h.events.filter(event => event.type === "error")).toEqual([]);
  expect(h.requests[0]?.tools.map(item => item.function.name)).not.toContain("writeFile");
  expect(existsSync(join(h.root, "notes.txt"))).toBe(false);
  await new AgentSession(h.config).start("read the note");
  expect(h.events.filter(event => event.type === "error")).toEqual([]);
  expect(h.events.filter(event => event.type === "tool_end")).toMatchObject([
    { toolName: "write_file", state: "ok" }, { toolName: "read_file", state: "ok", output: expect.stringContaining("private-note") },
  ]);
});

it("blocks an ambient external LangSmith tracer before starting the graph", async () => {
  vi.stubEnv("LANGSMITH_TRACING", "true");
  const h = harness("deep-agents", ["not called"]);
  await h.session.start("private");
  expect(h.fetch).not.toHaveBeenCalled();
  expect(h.events.filter(event => event.type === "done")).toMatchObject([{ reason: "error" }]);
});
