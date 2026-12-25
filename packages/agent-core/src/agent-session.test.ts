import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as childProcess from "node:child_process";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { AgentStreamEvent, ChatTurn, ExpertProfile } from "@vela/shared";

import {
  AgentSession,
  insertUserContent,
  rewriteSubAgentPanelEvent,
} from "./agent-session";
import type { AgentImageAttachment } from "./agent-session";
import { MAX_TOOL_RESULT_CHARS } from "./agent-tools";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn: vi.fn(() => { throw new Error("测试禁止启动进程"); }) };
});

/**
 * AgentSession 缺口补测：
 * - 纯函数 insertUserContent / rewriteSubAgentPanelEvent
 * - 无 run 时的状态守卫（pause/resume/canInsert/approve/resolveAsk/cancel）
 * - 假 OpenAI 服务集成：history/图片、tasks 版本归一化、审批 always 记忆、
 *   askUser 挂起取消、子 Agent 派生（tasks 改挂 / ask 上抛 / 错误收尾）
 */

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await delay(20);
  }
  throw new Error("pollUntil 超时");
}

// ---------- 纯函数 ----------

describe("insertUserContent / rewriteSubAgentPanelEvent", () => {
  it("插入消息前置最高优先级指令，原文保留在末尾", () => {
    const text = insertUserContent("补充要求");
    expect(text.startsWith("【用户插入 · 最高优先级】")).toBe(true);
    expect(text.trimEnd().endsWith("补充要求")).toBe(true);
  });

  it("tasks_updated 改挂父会话并给条目 id 加 agent 前缀", () => {
    const rewritten = rewriteSubAgentPanelEvent(
      {
        type: "tasks_updated",
        sessionId: "sess-child",
        version: 3,
        items: [{ id: "t1", label: "a", done: false }],
      },
      "sess-parent",
      "sub-1",
      "助手",
    );
    expect(rewritten).toEqual({
      type: "tasks_updated",
      sessionId: "sess-parent",
      version: 0,
      agentName: "助手",
      items: [{ id: "sub-1-t1", label: "a", done: false, agentName: "助手" }],
    });
  });

  it("reference_found 改挂父会话并打 agent 标识；其余事件返回 null", () => {
    const rewritten = rewriteSubAgentPanelEvent(
      {
        type: "reference_found",
        sessionId: "sess-child",
        reference: { id: "r1", title: "t", url: "https://x.test", source: "web" },
      },
      "sess-parent",
      "sub-1",
      "助手",
    );
    expect(rewritten).toMatchObject({
      type: "reference_found",
      sessionId: "sess-parent",
      reference: { agent: "助手", id: "r1" },
    });

    expect(
      rewriteSubAgentPanelEvent(
        { type: "status", sessionId: "s", status: "thinking" },
        "sess-parent",
        "sub-1",
        "助手",
      ),
    ).toBeNull();
  });
});

// ---------- 无 run 状态守卫 ----------

function makeSession(events: AgentStreamEvent[] = []): AgentSession {
  return new AgentSession({
    sessionId: "sess-guard",
    workspaceRoot: "/tmp/w",
    protocol: "openai-chat",
    baseUrl: "http://127.0.0.1:1",
    apiKey: "k",
    model: "m",
    permissionMode: "default",
    multiAgent: false,
    emit: (event) => events.push(event),
  });
}

describe("AgentSession 状态守卫（未启动 run）", () => {
  it("getRunState / agentTree 初始快照", () => {
    const session = makeSession();
    expect(session.getRunState()).toEqual({
      runActive: false,
      paused: false,
      waitingApproval: false,
      waitingAskCount: 0,
      inserting: false,
    });
    expect(session.agentTree).toBeNull();
    expect(session.sessionId).toBe("sess-guard");
  });

  it("未启动时 pause/resume/approve 直接返回", async () => {
    const session = makeSession();
    await session.pause();
    await session.resume();
    await session.approve({ approvalId: "a1", approved: true });
    await session.reject({ approvalId: "a1", approved: false });
    expect(session.getRunState().paused).toBe(false);
  });

  it("canInsert 未运行时拦截", () => {
    const session = makeSession();
    expect(session.canInsert()).toEqual({ ok: false, error: "当前没有运行中的任务" });
  });

  it("resolveAsk 未知 askId 返回 false", () => {
    const session = makeSession();
    expect(session.resolveAsk("nope", "答")).toBe(false);
    expect(session.getRunState().waitingAskCount).toBe(0);
  });

  it("cancel 未运行时静默收尾", async () => {
    const events: AgentStreamEvent[] = [];
    const session = makeSession(events);
    await session.cancel();
    expect(events.filter((event) => event.type === "done")).toEqual([]);
  });
});

// ---------- 假 OpenAI 服务集成 ----------

type Behavior =
  | "text"
  | "manual-skill"
  | "spawn-manual-skill"
  | "tasks"
  | "approve-write"
  | "permission-repeated-write"
  | "permission-batched-writes"
  | "approve-terminal"
  | "write-then-read"
  | "ask"
  | "spawn-tasks"
  | "spawn-detached"
  | "spawn-parent-error"
  | "spawn-large"
  | "spawn-ask"
  | "spawn-approval"
  | "spawn-error"
  | "spawn-retry"
  | "spawn-expert"
  | "spawn-team-skip"
  | "overflow-retry"
  | "auto-compact"
  | "compact-reinject"
  | "clear-tool-results"
  | "repair-tool-input"
  | "repair-tool-name"
  | "missing-finish-reason";

let server: Server;
let origin = "";
let workspaceRoot = "";
const routes = new Map<string, Behavior>();
const requestBodies: string[] = [];
/** 每个请求命中的路径（协议改写断言用：/v1/chat/completions vs /v1/messages） */
const requestPaths: string[] = [];
/** 每个请求的 Authorization 头（跨供应商凭据覆盖断言用），与 requestBodies 同下标 */
const requestAuth: string[] = [];
/** 打到 /v1/messages 的请求体（anthropic 原生协议改写断言用） */
const anthropicBodies: string[] = [];

/** anthropic messages SSE：单段文本回复（协议改写测试的应答） */
function anthropicTextBlocks(text: string): string[] {
  return [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_zen_test",
        model: "claude-fable-5",
        role: "assistant",
        content: [],
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 5 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
}
const childSeq = new Map<string, number>();
const parentSeq = new Map<string, number>();
const detachedChildRelease = new Map<string, () => void>();
const createdSessions: AgentSession[] = [];

afterEach(async () => {
  for (const session of createdSessions.splice(0)) {
    await session.cancel();
    await pollUntil(() => !session.getRunState().runActive);
  }
});

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function chunk(delta: Record<string, unknown>, finishReason: string | null): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-zen-session",
    object: "chat.completion.chunk",
    created: 0,
    model: "zen-test-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

/** 带 usage 的收尾 chunk（步间主动压缩依赖 finish-step 的真实输入 tokens） */
function chunkWithUsage(finishReason: string | null, usage: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-zen-session",
    object: "chat.completion.chunk",
    created: 0,
    model: "zen-test-model",
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    usage,
  })}\n\n`;
}

function toolCall(name: string, args: Record<string, unknown>, id: string): string[] {
  return [
    chunk({ role: "assistant", content: "" }, null),
    chunk(
      {
        tool_calls: [
          { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } },
        ],
      },
      null,
    ),
    chunk({}, "tool_calls"),
    "data: [DONE]\n\n",
  ];
}

function textBlocks(text: string): string[] {
  return [
    chunk({ role: "assistant", content: "" }, null),
    chunk({ content: text }, null),
    chunk({}, "stop"),
    "data: [DONE]\n\n",
  ];
}

function blocksFor(behavior: Behavior, isChild: boolean, seq: number): string[] {
  if (behavior === "manual-skill" || behavior === "spawn-manual-skill") {
    if (behavior === "spawn-manual-skill" && !isChild) {
      return seq === 1
        ? toolCall("spawnAgent", { name: "技能检查", task: "执行 /skill:vela-only-test" }, "spawn_skill")
        : seq === 2 ? toolCall("waitForAgents", {}, "wait_skill") : textBlocks("结束");
    }
    return seq === 1
      ? toolCall("loadSkill", { skillId: "vela-only-test" }, "load_skill")
      : textBlocks("结束");
  }
  if (behavior === "spawn-large") {
    if (isChild) return textBlocks(`子任务大结果 ${seq}\n${"x".repeat(16_000)}`);
    return seq <= 3
      ? toolCall("spawnAgent", { name: `large-${seq}`, task: "返回详细结果" }, `large_spawn_${seq}`)
      : textBlocks(seq === 4 ? "子任务之后会验收" : "父会话完成大结果验收");
  }
  if (behavior === "spawn-detached" || behavior === "spawn-parent-error") {
    if (isChild) return textBlocks("子任务最终结果：已完成验收");
    return seq === 1
      ? toolCall("spawnAgent", { name: "detached", task: "延迟返回最终结果" }, "detached_spawn")
      : textBlocks(seq === 2 ? "子任务仍在执行，之后会验收" : "父会话已根据子任务结果完成验收");
  }
  if (behavior === "spawn-approval") {
    if (isChild) return seq === 1
      ? toolCall("writeFile", { path: "child-approved.txt", content: "approved" }, "child_write")
      : textBlocks("child completed after approval");
    return seq === 1
      ? toolCall("spawnAgent", { name: "审批子任务", task: "写文件" }, "spawn_approval")
      : seq === 2 ? toolCall("waitForAgents", {}, "wait_approval") : textBlocks("parent completed");
  }
  if (behavior === "text") {
    return textBlocks("hello");
  }
  if (behavior === "tasks") {
    return seq === 1
      ? toolCall(
          "updateTasks",
          { startNew: true, tasks: [{ id: "t1", label: "任务一", done: false }] },
          "call_tasks_1",
        )
      : seq === 2
        ? toolCall(
            "updateTasks",
            { tasks: [{ id: "t1", label: "任务一", done: true }] },
            "call_tasks_2",
          )
        : textBlocks("done");
  }
  if (behavior === "approve-write") {
    return seq === 1
      ? toolCall("writeFile", { path: "approve.txt", content: "x" }, "call_write_1")
      : textBlocks("written");
  }
  if (behavior === "permission-repeated-write") {
    return seq % 2 === 1
      ? toolCall("writeFile", { path: "permission-refresh.txt", content: String(seq) }, `permission_write_${seq}`)
      : textBlocks("written");
  }
  if (behavior === "permission-batched-writes") {
    return seq === 1
      ? [
          chunk({ role: "assistant", content: "" }, null),
          chunk({ tool_calls: ["first", "second"].map((name, index) => ({
            index, id: `queued_write_${name}`, type: "function",
            function: { name: "writeFile", arguments: JSON.stringify({ path: `queued-${name}.txt`, content: name }) },
          })) }, null),
          chunk({}, "tool_calls"),
          "data: [DONE]\n\n",
        ]
      : textBlocks("batch completed");
  }
  if (behavior === "approve-terminal") {
    return seq === 1
      ? toolCall("runTerminal", {
          command: "echo probe > approval-probe.txt",
          progressLabel: "写入测试文件以验证审批流程",
        }, "call_terminal_probe")
      : textBlocks("rejected");
  }
  if (behavior === "write-then-read") {
    return seq === 1
      ? [
          chunk({ role: "assistant", content: "" }, null),
          chunk(
            {
              tool_calls: [
                {
                  index: 0,
                  id: "call_order_write",
                  type: "function",
                  function: {
                    name: "writeFile",
                    arguments: JSON.stringify({ path: "ordered.txt", content: "ready" }),
                  },
                },
                {
                  index: 1,
                  id: "call_order_read",
                  type: "function",
                  function: {
                    name: "readFile",
                    arguments: JSON.stringify({ path: "ordered.txt" }),
                  },
                },
              ],
            },
            null,
          ),
          chunk({}, "tool_calls"),
          "data: [DONE]\n\n",
        ]
      : textBlocks("done");
  }
  if (behavior === "ask") {
    return seq === 1
      ? toolCall(
          "askUser",
          { question: "主会话问题？", options: [{ label: "A", priority: "strong" }, { label: "B", priority: "avoid" }] },
          "call_ask_1",
        )
      : textBlocks("answered");
  }
  if (behavior === "spawn-tasks") {
    if (isChild) {
      return seq === 1
        ? toolCall(
            "updateTasks",
            { startNew: true, tasks: [{ id: "t1", label: "子任务清单", done: false }] },
            "call_child_tasks",
          )
        : textBlocks("子任务完成");
    }
    return seq === 1
      ? toolCall("spawnAgent", { name: "helper", task: "跑子任务" }, "call_spawn_1")
      : textBlocks("父完成");
  }
  if (behavior === "spawn-ask") {
    if (isChild) {
      return seq === 1
        ? toolCall(
            "askUser",
            { question: "子任务问题？", options: [{ label: "A", priority: "strong" }, { label: "B", priority: "avoid" }] },
            "call_child_ask",
          )
        : textBlocks("子任务已回答");
    }
    return seq === 1
      ? toolCall("spawnAgent", { name: "helper", task: "跑子任务并提问" }, "call_spawn_2")
      : textBlocks("父完成");
  }
  // 步间主动压缩：第 1 步工具调用并回传大 usage（900/1000 窗口 ≥ 75% 阈值），第 2 步正常完成
  if (behavior === "auto-compact") {
    if (seq === 1) {
      return [
        chunk({ role: "assistant", content: "" }, null),
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_ac_1",
              type: "function",
              function: {
                name: "updateTasks",
                arguments: JSON.stringify({ tasks: [{ id: "t1", label: "清单", done: false }] }),
              },
            },
          ],
        }, null),
        chunkWithUsage("tool_calls", { prompt_tokens: 900, completion_tokens: 10 }),
        "data: [DONE]\n\n",
      ];
    }
    return textBlocks("完成");
  }
  // 压缩回灌：第 1 步 readFile，随后多步工具调用把它推出尾窗，第 7 步回传大 usage 触发压缩
  if (behavior === "compact-reinject") {
    if (seq === 1) {
      return toolCall("readFile", { path: "note.md" }, "call_rf_1");
    }
    if (seq < 7) {
      return toolCall(
        "updateTasks",
        { tasks: [{ id: "t1", label: `步骤${seq}`, done: false }] },
        `call_step_${seq}`,
      );
    }
    if (seq === 7) {
      return [
        chunk({ role: "assistant", content: "" }, null),
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_step_7",
              type: "function",
              function: {
                name: "updateTasks",
                arguments: JSON.stringify({ tasks: [{ id: "t1", label: "步骤7", done: false }] }),
              },
            },
          ],
        }, null),
        chunkWithUsage("tool_calls", { prompt_tokens: 900, completion_tokens: 10 }),
        "data: [DONE]\n\n",
      ];
    }
    return textBlocks("完成");
  }
  // 工具结果清理：第 1 步 readFile 大文件，多步工具调用把它推出尾窗，
  // 第 7 步回传 650/1000（≥ 60% 清理阈值、< 75% 摘要阈值）
  if (behavior === "clear-tool-results") {
    if (seq === 1) {
      return toolCall("readFile", { path: "big.md" }, "call_big_1");
    }
    if (seq < 7) {
      return toolCall(
        "updateTasks",
        { tasks: [{ id: "t1", label: `步骤${seq}`, done: false }] },
        `call_clear_${seq}`,
      );
    }
    if (seq === 7) {
      return [
        chunk({ role: "assistant", content: "" }, null),
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_clear_7",
              type: "function",
              function: {
                name: "updateTasks",
                arguments: JSON.stringify({ tasks: [{ id: "t1", label: "步骤7", done: false }] }),
              },
            },
          ],
        }, null),
        chunkWithUsage("tool_calls", { prompt_tokens: 650, completion_tokens: 10 }),
        "data: [DONE]\n\n",
      ];
    }
    return textBlocks("完成");
  }
  // GPT 系修复：入参字段名写错（缺必填 tasks）→ repairToolCall 模型重写 → 工具执行成功
  if (behavior === "repair-tool-input") {
    return seq === 1
      ? toolCall("updateTasks", { task: [{ id: "t1", label: "坏字段", done: false }] }, "call_repair_1")
      : textBlocks("done");
  }
  // 工具名被写成 snake_case → NoSuchTool 归一化修复（不产生修复请求）
  if (behavior === "repair-tool-name") {
    return seq === 1
      ? toolCall(
          "update_tasks",
          { startNew: true, tasks: [{ id: "t1", label: "改名修复", done: false }] },
          "call_name_1",
        )
      : textBlocks("done");
  }
  // 流结束缺 finish_reason：半截工具步被丢弃重放（第二次请求正常带 finish_reason），
  // 工具走正常执行流续跑，而不是 error 终态
  if (behavior === "missing-finish-reason") {
    if (seq === 1) {
      return [
        chunk({ role: "assistant", content: "" }, null),
        chunk(
          {
            tool_calls: [
              {
                index: 0,
                id: "call_mf_1",
                type: "function",
                function: {
                  name: "updateTasks",
                  arguments: JSON.stringify({
                    startNew: true,
                    tasks: [{ id: "t1", label: "无finish", done: false }],
                  }),
                },
              },
            ],
          },
          null,
        ),
        chunk({}, null),
        "data: [DONE]\n\n",
      ];
    }
    if (seq === 2) {
      // 重放的本步：代理这次收尾正常，同一工具调用带 finish_reason 重发
      return toolCall(
        "updateTasks",
        { startNew: true, tasks: [{ id: "t1", label: "无finish", done: false }] },
        "call_mf_2",
      );
    }
    return textBlocks("完成");
  }
  if (behavior === "spawn-retry") {
    return isChild ? textBlocks("子任务修复成功") : seq === 1
      ? toolCall("spawnAgent", { name: "helper", task: "重试任务" }, "call_spawn_retry")
      : seq === 2 ? textBlocks("父会话先结束") : textBlocks("父会话根据结果继续完成");
  }
  if (behavior === "spawn-expert") {
    if (isChild) {
      return textBlocks("专家完成");
    }
    return seq === 1
      ? toolCall(
          "spawnAgent",
          { name: "helper", task: "领域任务", expert: "tpl-frontend" },
          "call_spawn_expert",
        )
      : textBlocks("父完成");
  }
  if (behavior === "spawn-team-skip") {
    return isChild ? textBlocks("专家完成") : seq === 1
      ? toolCall("spawnAgent", {
          name: "helper",
          task: "简单任务",
          skipDiscussionReason: "只需修改一处明确的文案",
        }, "call_spawn_team_skip")
      : textBlocks("父完成");
  }
  // spawn-error
  if (isChild) {
    return [];
  }
  return seq === 1
    ? toolCall("spawnAgent", { name: "helper", task: "会失败的子任务" }, "call_spawn_3")
    : textBlocks("父完成");
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readBody(req);
  requestBodies.push(body);
  requestAuth.push(String(req.headers.authorization ?? ""));
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  requestPaths.push(path);
  // anthropic 原生端点：直接回 SSE 文本，不查 routes/seq（协议改写测试专用）
  if (path.endsWith("/v1/messages")) {
    anthropicBodies.push(body);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const blocks = anthropicTextBlocks("fable ok");
    for (const block of path.includes("/interrupted/") ? blocks.slice(0, -2) : blocks) {
      res.write(block);
      await delay(2);
    }
    res.end();
    return;
  }
  const behavior = routes.get(path) ?? "text";
  const isChild = body.includes("派生的子 Agent");
  const counters = isChild ? childSeq : parentSeq;
  const seq = (counters.get(path) ?? 0) + 1;
  counters.set(path, seq);
  if ((behavior === "spawn-detached" || behavior === "spawn-parent-error") && isChild) {
    await new Promise<void>((resolve) => detachedChildRelease.set(path, resolve));
  }

  if (behavior === "spawn-parent-error" && !isChild && seq > 1) {
    await pollUntil(() => detachedChildRelease.has(path));
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Our servers are currently overloaded. Please try again later.", type: "invalid_request_error" } }));
    return;
  }

  if ((behavior === "spawn-error" || behavior === "spawn-retry" && seq === 1) && isChild) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "child boom", type: "invalid_request_error" } }));
    return;
  }
  // 上下文超限：首次请求返回 400 超限报错，等 agent-core 裁剪重试后走正常流
  if (behavior === "overflow-retry" && seq === 1) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: {
          message:
            "This model's maximum context length is 8192 tokens. However, you requested 20000 tokens (19000 in the messages, 1000 in the completion). Please reduce the length of the messages or completion.",
        },
        type: "invalid_request_error",
      }),
    );
    return;
  }
  // repairToolCall 的结构化重写请求（generateText 非流式）：返回修正后的入参 JSON。
  // 按请求体识别（含修复提示词），与 seq 计数解耦——修复请求会占用一个 seq。
  if (behavior === "repair-tool-input" && body.includes("tried to call the tool")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-zen-repair",
        object: "chat.completion",
        created: 0,
        model: "zen-test-model",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: JSON.stringify({
                startNew: true,
                tasks: [{ id: "t1", label: "修复后", done: false }],
              }),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }),
    );
    return;
  }
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  for (const block of blocksFor(behavior, isChild, seq)) {
    res.write(block);
    await delay(2);
  }
  res.end();
}

function createSession(
  events: AgentStreamEvent[],
  name: string,
  behavior: Behavior,
  overrides: Partial<ConstructorParameters<typeof AgentSession>[0]> = {},
): AgentSession {
  const path = `/${name}`;
  routes.set(`${path}/v1/chat/completions`, behavior);
  const session = new AgentSession({
    sessionId: `sess-${name}`,
    workspaceRoot,
    protocol: "openai-chat",
    baseUrl: `${origin}${path}`,
    apiKey: "key",
    model: "zen-test-model",
    permissionMode: "default",
    emit: (event) => events.push(event),
    ...overrides,
  });
  createdSessions.push(session);
  return session;
}

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "zen-agent-session-"));
  server = createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      res.destroy(error instanceof Error ? error : undefined);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address == null || typeof address === "string") {
    throw new Error("agent-session test server has no port");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  if (workspaceRoot) {
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

describe("AgentSession 消息组装", () => {
  it("动态记忆只随本轮请求发送，工具续步位置固定，不改系统前缀和持久化历史", async () => {
    requestBodies.length = 0;
    const stored: string[] = [];
    const session = createSession([], "recall", "tasks", {
      memoryContext: "稳定偏好",
      memoryRecall: "临时摘录 /skill:private",
      modelHistoryStore: {
        append: (messages) => { stored.push(JSON.stringify(messages)); },
        rewrite: (history) => { stored.push(JSON.stringify(history)); },
      },
    });
    await session.start("本轮任务", [{ role: "assistant", content: "历史回答" }]);
    expect(requestBodies.length).toBeGreaterThan(1);
    for (const body of requestBodies) {
      const { messages } = JSON.parse(body);
      expect(messages[0].content).toContain("稳定偏好");
      expect(messages[1].content).toBe("历史回答");
      expect(messages[2].content).toContain("临时摘录");
      expect(messages[3].content).toBe("本轮任务");
      expect(body.match(/临时摘录/g)).toHaveLength(1);
    }
    expect(stored.join("")).toContain("本轮任务");
    expect(stored.join("")).not.toContain("临时摘录");
  });

  it("history 的 system 轮并入 instructions，图片作为多模态 part 随用户消息发出", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const session = createSession(events, "sess-hist", "text");
    const history: ChatTurn[] = [
      { role: "system", content: "历史压缩摘要" },
      { role: "user", content: "上一轮用户" },
      { role: "assistant", content: "上一轮回复" },
    ];
    const images: AgentImageAttachment[] = [
      { name: "shot.png", dataUrl: "data:image/png;base64,AAAA" },
    ];

    await session.start("看看这张图", history, images);

    const body = requestBodies.at(-1) ?? "";
    expect(body).toContain("历史压缩摘要");
    expect(body).toContain("上一轮用户");
    expect(body).toContain("看看这张图");
    expect(body).toContain("data:image/png;base64,AAAA");
    const messages = (JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> })
      .messages;
    // history 的 system 轮只进 instructions（请求里合为一条 system），不作为历史轮直发
    expect(messages.filter((message) => message.role === "system").length).toBeLessThanOrEqual(1);
    expect(
      messages.some((message) => Array.isArray(message.content) && message.content.length === 2),
    ).toBe(true);
  });
});

describe("AgentSession 工具事件与审批", () => {
  it.each(["manual-skill", "spawn-manual-skill"] as const)("%s 仅本轮点名生效，历史或子任务标签不能授予手动调用", async (behavior) => {
    const dir = mkdtempSync(join(workspaceRoot, "manual-"));
    writeFileSync(join(dir, "SKILL.md"), "---\nname: vela-only-test\ndisable-model-invocation: true\n---\nUSER_SELECTED_SKILL_BODY");
    for (const explicit of [false, true]) {
      requestBodies.length = 0;
      const session = createSession([], behavior + explicit, behavior, {
        skillExtraPaths: [dir], multiAgent: true, permissionMode: "full",
      });
      await session.start(explicit ? "请用/skill:vela-only-test" : "继续", [
        { role: "user", content: "/skill:vela-only-test" },
        { role: "assistant", content: "已完成" },
      ]);
      const transcript = requestBodies.join("\n");
      expect(transcript.includes("USER_SELECTED_SKILL_BODY")).toBe(explicit);
      if (!explicit) expect(transcript).toContain("skill not found or not allowed");
    }
  });

  it("运行中切换完全访问会放行已挂起的工具审批", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const session = createSession(events, "permission-upgrade", "approve-write");
    try {
      await session.start("写文件");
      expect(session.getRunState().waitingApproval).toBe(true);
      await session.updatePermissionMode("full");
      await pollUntil(() => !session.getRunState().runActive);
      expect(events.some(event => event.type === "approval_resolved" && event.approved)).toBe(true);
      expect(events.some(event => event.type === "tool_end" && event.toolName === "writeFile" && event.ok)).toBe(true);
      expect(requestBodies[0]).toContain("当前权限模式：default");
      expect(requestBodies.at(-1)).toContain("当前权限模式：full");
      expect(requestBodies.at(-1)).not.toContain("当前权限模式：default");
    } finally { await session.cancel(); }
  });

  it("审批事件刚到达就切完全访问，仍等完整审批checkpoint再继续", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "permission-approval-checkpoint", "approve-write", {
      emit: event => {
        events.push(event);
        if (event.type === "approval_request") void session.updatePermissionMode("full");
      },
    });
    try {
      await session.start("写文件");
      await pollUntil(() => !session.getRunState().runActive);
      expect(events.some(event => event.type === "error")).toBe(false);
      expect(events.some(event => event.type === "tool_end" && event.toolName === "writeFile" && event.ok)).toBe(true);
    } finally { await session.cancel(); }
  });

  it("异步审批闸等待期间升级完全访问，不留下旧权限的人工审批", async () => {
    const events: AgentStreamEvent[] = [];
    let releaseGate: (() => void) | undefined;
    const gate = vi.fn(() => new Promise<{ approved: boolean }>(resolve => {
      releaseGate = () => resolve({ approved: false });
    }));
    const session = createSession(events, "permission-gate-update", "approve-write", { approvalGate: gate });
    const running = session.start("写文件");
    try {
      await pollUntil(() => gate.mock.calls.length === 1);
      await session.updatePermissionMode("full");
      releaseGate?.();
      await running;
      expect(session.getRunState().waitingApproval).toBe(false);
      expect(events.some(event => event.type === "approval_request")).toBe(false);
      expect(events.some(event => event.type === "tool_end" && event.toolName === "writeFile" && event.ok)).toBe(true);
    } finally { releaseGate?.(); await session.cancel(); await running; }
  });

  it("审批审阅无响应时切完全访问立即继续，并吸收审阅的迟到拒绝", async () => {
    const events: AgentStreamEvent[] = [];
    let rejectReview: ((error: Error) => void) | undefined;
    const gate = vi.fn(() => new Promise<{ approved: boolean }>((_resolve, reject) => {
      rejectReview = reject;
    }));
    const session = createSession(events, "permission-hanging-gate", "approve-write", { approvalGate: gate });
    const running = session.start("写文件");
    try {
      await pollUntil(() => gate.mock.calls.length === 1);
      await session.updatePermissionMode("full");
      await pollUntil(() => events.some(event => event.type === "tool_end" && event.toolName === "writeFile" && event.ok), 1000);
      expect(events.some(event => event.type === "approval_request")).toBe(false);
      rejectReview?.(new Error("late reviewer failure"));
      await running;
      await delay(0);
      expect(events.some(event => event.type === "error")).toBe(false);
      expect(session.getRunState().runActive).toBe(false);
    } finally {
      rejectReview?.(new Error("test cleanup"));
      await session.cancel();
      await running;
    }
  });

  it("降权后新工具调用重新审批，旧的全部允许记忆失效", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "permission-downgrade", "permission-repeated-write");
    try {
      await session.start("首次写入");
      const request = events.find(event => event.type === "approval_request");
      if (request?.type !== "approval_request") throw new Error("缺少首轮审批");
      await session.approve({ approvalId: request.request.approvalId, approved: true, always: true });
      await session.updatePermissionMode("full");
      await session.updatePermissionMode("default");
      await session.start("再次写入");
      expect(events.filter(event => event.type === "approval_request")).toHaveLength(2);
      expect(session.getRunState().waitingApproval).toBe(true);
      expect(events.filter(event => event.type === "tool_end" && event.toolName === "writeFile" && event.ok)).toHaveLength(1);
    } finally { await session.cancel(); }
  });

  it("完全访问降权后排队副作用工具失效，已开始的写入仍正常完成", async () => {
    const events: AgentStreamEvent[] = [];
    const root = mkdtempSync(join(workspaceRoot, "queued-permission-"));
    let releaseFirst: (() => void) | undefined;
    const backup = vi.fn((path: string) => path.endsWith("queued-first.txt")
      ? new Promise<null>(resolve => { releaseFirst = () => resolve(null); })
      : Promise.resolve(null));
    const session = createSession(events, "permission-queued-downgrade", "permission-batched-writes", {
      workspaceRoot: root,
      permissionMode: "full",
      checkpointBridge: { backupFile: backup },
    });
    const running = session.start("批量写入");
    try {
      await pollUntil(() => backup.mock.calls.length === 1 && events.filter(event => event.type === "tool_start").length === 2);
      await session.updatePermissionMode("default");
      releaseFirst?.();
      await running;
      expect(existsSync(join(root, "queued-first.txt"))).toBe(true);
      expect(existsSync(join(root, "queued-second.txt"))).toBe(false);
      expect(events.some(event => event.type === "tool_end" && event.toolCallId === "queued_write_second" && !event.ok && event.summary.includes("权限已变更"))).toBe(true);
    } finally { releaseFirst?.(); await session.cancel(); await running; }
  });

  it("切换权限同步已有子 Agent 的挂起审批", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "permission-child-upgrade", "spawn-approval");
    const running = session.start("派子任务写文件");
    try {
      await pollUntil(() => session.getRunState().waitingApproval);
      await session.updatePermissionMode("full");
      await pollUntil(() => session.agentTree?.agents[0]?.status === "done");
      expect(events.some(event => event.type === "approval_resolved" && event.approved)).toBe(true);
      expect(events.some(event => event.type === "tool_end" && event.toolName === "writeFile" && event.ok)).toBe(true);
    } finally { await session.cancel(); await running; }
  });

  it("后续子 Agent 继承最新权限，不沿用创建父会话时的完全访问", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "permission-child-downgrade", "spawn-approval", { permissionMode: "full" });
    let running: Promise<void> | undefined;
    try {
      await session.updatePermissionMode("default");
      running = session.start("派子任务写文件");
      await pollUntil(() => session.getRunState().waitingApproval);
      expect(events.some(event => event.type === "tool_end" && event.toolName === "writeFile" && event.ok)).toBe(false);
    } finally { await session.cancel(); await running; }
  });

  it("切换完全访问不回答 askUser，也不绕过计划只读限制", async () => {
    const askEvents: AgentStreamEvent[] = [];
    const asking = createSession(askEvents, "permission-ask", "ask");
    const running = asking.start("询问用户");
    try {
      await pollUntil(() => asking.getRunState().waitingAskCount === 1);
      await asking.updatePermissionMode("full");
      expect(asking.getRunState().waitingAskCount).toBe(1);
    } finally { await asking.cancel(); await running; }
    const planEvents: AgentStreamEvent[] = [];
    const planRoot = mkdtempSync(join(workspaceRoot, "permission-plan-"));
    const planning = createSession(planEvents, "permission-plan", "approve-write", { planReadOnly: true, workspaceRoot: planRoot });
    try {
      await planning.updatePermissionMode("full");
      await planning.start("计划中的写入");
      expect(planEvents.some(event => event.type === "approval_request")).toBe(false);
      expect(planEvents.some(event => event.type === "tool_end" && event.toolName === "writeFile" && event.ok)).toBe(false);
      expect(existsSync(join(planRoot, "approve.txt"))).toBe(false);
    } finally { await planning.cancel(); }
  });

  it.each([false, true])("smart 可疑命令等待人工审批，不启动进程（自动闸=%s）", async (withGate) => {
    const events: AgentStreamEvent[] = [];
    const gate = vi.fn(async () => ({ approved: false }));
    const spawn = vi.spyOn(childProcess, "spawn").mockImplementation(() => { throw new Error("测试禁止启动进程"); });
    const session = createSession(events, `terminal-confirm-${withGate}`, "approve-terminal", {
      permissionMode: "smart",
      approvalGate: withGate ? gate : undefined,
    });
    try {
      await session.start("审批探针");
      const body = JSON.parse(requestBodies.at(-1) ?? "{}") as { tools: unknown[] };
      expect(body.tools).toContainEqual(expect.objectContaining({
        function: expect.objectContaining({
          name: "runTerminal",
          parameters: expect.objectContaining({
            properties: expect.objectContaining({ progressLabel: expect.objectContaining({ type: "string" }) }),
            required: ["command"],
          }),
        }),
      }));
      const input = { command: "echo probe > approval-probe.txt" };
      expect(events.find(event => event.type === "tool_start")).toMatchObject({
        toolName: "runTerminal", args: { ...input, progressLabel: "写入测试文件以验证审批流程" },
      });
      if (withGate) expect(gate).toHaveBeenCalledWith(expect.objectContaining({ input }));
      const request = events.find((event) => event.type === "approval_request");
      expect(request?.request.input).toEqual(input);
      expect(session.getRunState().waitingApproval).toBe(true);
      expect(spawn).not.toHaveBeenCalled();
      expect(gate).toHaveBeenCalledTimes(withGate ? 1 : 0);
      if (request?.type !== "approval_request") {
        throw new Error("未产生人工审批请求");
      }
      await session.reject({ approvalId: request.request.approvalId, approved: false });
      expect(spawn).not.toHaveBeenCalled();
      expect(events.some((event) => event.type === "tool_end" && event.state === "denied")).toBe(true);
    } finally {
      await session.cancel();
      spawn.mockRestore();
    }
  });

  it("同一步的写入先完成，再读取新文件", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "sess-ordered-tools", "write-then-read", {
      permissionMode: "full",
    });
    await session.start("先写后读");

    const results = events.filter((event) => event.type === "tool_end");
    expect(results.map((event) => event.toolName)).toEqual(["writeFile", "readFile"]);
    expect(results.every((event) => event.ok)).toBe(true);
    expect(results[1]?.output).toBe("ready");
    expect(events.some((event) => event.type === "done" && event.reason === "stop")).toBe(true);
  });

  it("updateTasks 的 version 哨兵归一化为会话内版本号", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "sess-tasks", "tasks");
    await session.start("建清单");

    const versions = events
      .filter((event) => event.type === "tasks_updated")
      .map((event) => (event.type === "tasks_updated" ? event.version : null));
    expect(versions).toEqual([1, 1]);
  });

  it("taskListSeed 续用已落库版本：新一轮 startNew 递增而不是回到 1", async () => {
    const events: AgentStreamEvent[] = [];
    // 上一轮已落库 v3：本轮 startNew 应开 v4，普通更新落在 v4（不再覆盖旧版）
    const session = createSession(events, "tasks-seeded", "tasks", {
      taskListSeed: { version: 3, items: [{ id: "t0", label: "上一轮任务", done: true }] },
    });
    await session.start("继续推进");

    const versions = events
      .filter((event) => event.type === "tasks_updated")
      .map((event) => (event.type === "tasks_updated" ? event.version : null));
    expect(versions).toEqual([4, 4]);
  });

  it("审批「全部允许」记忆该工具，拒绝发 denied 工具终态", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "sess-approve", "approve-write");
    const running = session.start("写文件");
    await pollUntil(() => events.some((event) => event.type === "approval_request"));

    const request = events.find((event) => event.type === "approval_request");
    expect(request?.type).toBe("approval_request");
    if (request?.type !== "approval_request") {
      return;
    }
    expect(session.getRunState().waitingApproval).toBe(true);

    // approvalId 不匹配的裁决被忽略
    await session.approve({ approvalId: "wrong-id", approved: true });
    expect(session.getRunState().waitingApproval).toBe(true);

    await session.approve({
      approvalId: request.request.approvalId,
      approved: true,
      always: true,
    });
    await running;
    expect(events.filter((event) => event.type === "done").map((event) => (event.type === "done" ? event.reason : null))).toEqual([
      "stop",
    ]);
    // 批准后真实执行工具（tool_end 来自执行结果，不是审批伪造的）
    const end = events.find((event) => event.type === "tool_end");
    expect(end?.type === "tool_end" && end.ok).toBe(true);
  });

  it("askUser 挂起等待用户回答，cancel 补终态并拒绝挂起问询", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "sess-ask", "ask");
    const running = session.start("问问题");
    await pollUntil(() => events.some((event) => event.type === "ask_user"));

    expect(session.getRunState().waitingAskCount).toBe(1);
    await session.cancel();
    await running;

    const done = events.find((event) => event.type === "done");
    expect(done?.type === "done" && done.reason).toBe("cancelled");
    expect(session.getRunState().waitingAskCount).toBe(0);
  });
});

describe("AgentSession 子 Agent 派生", () => {
  it("宿主未能解析专家模型快照时安全回落父模型，不把陌生模型发到父端点", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const session = createSession(events, "expert-unresolved", "spawn-expert", {
      providerId: "p1", modelOverrides: [],
      experts: [{ id: "tpl-frontend", name: "前端专家", scope: "页面", instructions: "", enabled: true, model: { providerId: "p1", modelId: "unresolved-model" } }],
    });
    await session.start("派给专家");
    await pollUntil(() => session.agentTree?.agents[0]?.status === "done");
    const body = requestBodies.find((value) => value.includes("【专家角色：前端专家】"));
    expect(JSON.parse(body ?? "{}").model).toBe("zen-test-model");
    expect(session.agentTree?.agents[0]?.log.some((entry) => entry.text.includes("配置未就绪"))).toBe(true);
  });
  it("同供应商专家切换协议时使用确切模型快照，不沿用父模型端点与凭据", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    requestPaths.length = 0;
    requestAuth.length = 0;
    const session = createSession(events, "expert-protocol", "spawn-expert", {
      providerId: "p1",
      experts: [{ id: "tpl-frontend", name: "前端专家", scope: "页面", instructions: "", enabled: true, model: { providerId: "p1", modelId: "expert-claude" } }],
      modelOverrides: [{ providerId: "p1", model: "expert-claude", protocol: "anthropic-messages", baseUrl: `${origin}/exact-expert`, apiKey: "exact-key", reasoning: false, contextWindow: 32000 }],
    });
    await session.start("派给专家");
    await pollUntil(() => session.agentTree?.agents[0]?.status === "done");
    const index = requestPaths.findIndex((path) => path === "/exact-expert/v1/messages");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(requestBodies[index] ?? "{}").model).toBe("expert-claude");
    expect(session.agentTree?.agents[0]?.result).toContain("fable ok");
    expect(events.filter(event => event.type === "usage" && event.agentId)).toMatchObject([{
      sessionId: session.sessionId, agentId: session.agentTree?.agents[0]?.id,
      modelId: "expert-claude", providerId: "p1", inputTokens: 10, outputTokens: 5,
    }]);
  });
  it("子 Agent 等待审批时保持活跃，父会话裁决路由到子会话后正常汇总", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "child-approval", "spawn-approval");
    const run = session.start("派发写入");
    try {
      await pollUntil(() => events.some((event) => event.type === "approval_request"), 500);
      const request = events.find((event) => event.type === "approval_request");
      if (request?.type !== "approval_request") throw new Error("missing child approval");
      expect(request.sessionId).toBe(session.sessionId);
      expect(session.agentTree?.agents[0]?.status).not.toBe("error");
      await session.approve({ approvalId: request.request.approvalId, approved: true });
      await run;
      expect(session.agentTree?.agents[0]).toMatchObject({ status: "done", result: "child completed after approval" });
    } finally {
      await session.cancel();
    }
  });
  it("spawnAgent 派生子会话：tasks 事件改挂父会话，结果收进 agentTree", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "sess-spawn", "spawn-tasks");
    await session.start("拆分子任务");

    await pollUntil(() => {
      const tree = session.agentTree;
      return tree?.agents[0]?.status === "done";
    });

    const tree = session.agentTree;
    const node = tree?.agents[0];
    expect(node?.name).toBe("helper");
    expect(node?.result).toContain("子任务完成");
    // 子会话的 tasks_updated 改挂父会话（agentName + 条目 id 前缀）
    const update = events.find((event) => event.type === "tasks_updated");
    expect(update).toBeTruthy();
    if (update?.type === "tasks_updated") {
      expect(update.sessionId).toBe(session.sessionId);
      expect(update.agentName).toBe("helper");
      // 条目 id 加 agentId 前缀（agentId 是节点 id，不是显示名）
      expect(update.items[0]?.id.endsWith("-t1")).toBe(true);
    }
  });

  it("父模型先 stop 时继续等待子任务并回灌验收，不能提前宣布完成", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "detached-drain", "spawn-detached");
    const path = "/detached-drain/v1/chat/completions";
    try {
      await session.start("派发任务后必须收集结果");
      await pollUntil(() => detachedChildRelease.has(path));
      expect(events.some(event => event.type === "done")).toBe(false);
      expect(session.getRunState().runActive).toBe(true);
      detachedChildRelease.get(path)?.();
      await pollUntil(() => events.some(event => event.type === "done"));
      expect(events.filter(event => event.type === "done")).toMatchObject([{ reason: "stop" }]);
      expect(requestBodies.at(-1)).toContain("子任务最终结果：已完成验收");
      expect(events.some(event => event.type === "delta" && event.text.includes("父会话已根据子任务结果完成验收"))).toBe(true);
    } finally {
      detachedChildRelease.get(path)?.();
      await session.cancel();
    }
  });

  it("父会话等待子任务期间取消会收尾，迟到子结果不再唤醒主模型", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "detached-cancel", "spawn-detached");
    const path = "/detached-cancel/v1/chat/completions";
    try {
      await session.start("派发任务后取消");
      await pollUntil(() => detachedChildRelease.has(path));
      expect(session.getRunState().runActive).toBe(true);
      await session.cancel();
      await pollUntil(() => events.some(event => event.type === "done"));
      detachedChildRelease.get(path)?.();
      await delay(30);
      expect(events.filter(event => event.type === "done")).toMatchObject([{ reason: "cancelled" }]);
      expect(parentSeq.get(path)).toBe(2);
    } finally {
      detachedChildRelease.get(path)?.();
      await session.cancel();
    }
  });

  it("父模型派发子任务后报错：先取消子任务并发送真实终态，再结束父会话", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "parent-error-child", "spawn-parent-error");
    const path = "/parent-error-child/v1/chat/completions";
    try {
      await session.start("派发任务后供应商报错");
      const errorIndex = events.findIndex(event => event.type === "error");
      expect(errorIndex).toBeGreaterThan(0);
      expect(events.filter(event => event.type === "done")).toMatchObject([{ reason: "error" }]);
      expect(session.agentTree?.agents[0]?.status).toBe("cancelled");
      const terminalIndex = events.findIndex(event => event.type === "agent_status" && event.agent.status === "cancelled");
      expect(terminalIndex).toBeGreaterThan(0);
      expect(terminalIndex).toBeLessThan(errorIndex);
      const terminalCount = events.filter(event => event.type === "done").length;
      detachedChildRelease.get(path)?.();
      await delay(30);
      expect(session.agentTree?.agents[0]?.status).toBe("cancelled");
      expect(events.filter(event => event.type === "done")).toHaveLength(terminalCount);
      expect(parentSeq.get(path)).toBe(2);
    } finally {
      detachedChildRelease.get(path)?.();
      await session.cancel();
    }
  });

  it("多子任务大结果的自动回灌有总预算，原始结果仍可按需读取", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "large-drain", "spawn-large");
    await session.start("收集三个子任务的详细结果");
    await pollUntil(() => events.some(event => event.type === "done"));
    const finalRequest = JSON.parse(requestBodies.at(-1)!) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const summary = finalRequest.messages.find(message =>
      typeof message.content === "string" && message.content.startsWith("[子任务完成汇总 · 系统自动收集]"),
    )?.content;
    expect(typeof summary).toBe("string");
    expect(String(summary).length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    expect(summary).toContain("汇总已截断");
    expect(summary).toContain("collectAgentResults");
    expect(session.agentTree?.agents).toHaveLength(3);
    expect(session.agentTree?.agents.every(node => node.status === "done" && (node.result?.length ?? 0) > 16_000)).toBe(true);
    expect(events.filter(event => event.type === "done")).toMatchObject([{ reason: "stop" }]);
  });

  it("专家角色注入子 Agent 提示；同供应商模型覆盖并写入轨迹", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const expert: ExpertProfile = {
      id: "tpl-frontend",
      name: "前端专家",
      scope: "页面实现",
      instructions: "复用既有组件，交付文件清单。",
      model: { providerId: "p1", modelId: "expert-model" },
      enabled: true,
    };
    const session = createSession(events, "sess-expert-same", "spawn-expert", {
      providerId: "p1",
      experts: [expert],
    });
    await session.start("派给专家");

    await pollUntil(() => session.agentTree?.agents[0]?.status === "done");
    const childBody = requestBodies.find((body) => body.includes("【专家角色：前端专家】"));
    expect(childBody).toBeTruthy();
    if (!childBody) {
      return;
    }
    // 专家角色段包含名称/适用任务/角色指令，且排在前缀之后、父提示之前
    expect(childBody).toContain("适用任务：页面实现");
    expect(childBody).toContain("复用既有组件");
    expect(childBody.indexOf("子 Agent「helper」")).toBeLessThan(
      childBody.indexOf("【专家角色：前端专家】"),
    );
    // 同供应商：子会话模型被专家模型覆盖
    expect((JSON.parse(childBody) as { model: string }).model).toBe("expert-model");
    // 轨迹快照记录专家与实际生效的模型
    expect(session.agentTree?.agents[0]?.expert).toEqual({
      id: "tpl-frontend",
      name: "前端专家",
      model: "expert-model",
    });
    // 主 Agent 提示词注入已启用专家的名称 + 适用任务
    const parentBody = requestBodies.find((body) => body.includes("【专家配置】"));
    expect(parentBody).toContain("前端专家");
    expect(parentBody).toContain("页面实现");
  });

  it("专家模型跨供应商时回退会话模型，并写一行日志", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const expert: ExpertProfile = {
      id: "tpl-frontend",
      name: "前端专家",
      scope: "页面实现",
      instructions: "复用既有组件。",
      model: { providerId: "other-provider", modelId: "expert-model" },
      enabled: true,
    };
    const session = createSession(events, "sess-expert-cross", "spawn-expert", {
      providerId: "p1",
      experts: [expert],
    });
    await session.start("派给专家");

    await pollUntil(() => session.agentTree?.agents[0]?.status === "done");
    const childBody = requestBodies.find((body) => body.includes("【专家角色：前端专家】"));
    expect(childBody).toBeTruthy();
    if (!childBody) {
      return;
    }
    // 跨供应商不覆盖模型：仍是会话模型
    expect((JSON.parse(childBody) as { model: string }).model).toBe("zen-test-model");
    const node = session.agentTree?.agents[0];
    // 轨迹按专家指定记录展示模型；实际回落会话模型由日志说明
    expect(node?.expert).toEqual({ id: "tpl-frontend", name: "前端专家", model: "expert-model" });
    expect(
      node?.log.some((line) => line.text.includes("专家模型与当前供应商不同，已使用会话模型")),
    ).toBe(true);
  });

  it("跨供应商命中 providerOverrides：子会话凭据与模型整体覆盖", async () => {
    const events: AgentStreamEvent[] = [];
    // 三个记录数组按请求同下标对齐：本用例同时断言 path/body/auth，必须一起清
    requestBodies.length = 0;
    requestPaths.length = 0;
    requestAuth.length = 0;
    const expert: ExpertProfile = {
      id: "tpl-frontend",
      name: "前端专家",
      scope: "页面实现",
      instructions: "复用既有组件。",
      model: { providerId: "other-provider", modelId: "expert-model" },
      enabled: true,
    };
    const session = createSession(events, "sess-expert-override", "spawn-expert", {
      providerId: "p1",
      experts: [expert],
      providerOverrides: {
        "other-provider": {
          protocol: "openai-chat",
          baseUrl: `${origin}/cross-override`,
          apiKey: "override-key",
        },
      },
    });
    await session.start("派给专家");

    await pollUntil(() => session.agentTree?.agents[0]?.status === "done");
    // 子会话请求打到 override 的端点与密钥，而不是父会话的 baseUrl/apiKey
    const index = requestPaths.findIndex((path) => path.startsWith("/cross-override/"));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(requestPaths[index]).toBe("/cross-override/v1/chat/completions");
    expect((JSON.parse(requestBodies[index] ?? "") as { model: string }).model).toBe("expert-model");
    expect(requestAuth[index]).toBe("Bearer override-key");
    const node = session.agentTree?.agents[0];
    expect(node?.expert).toEqual({ id: "tpl-frontend", name: "前端专家", model: "expert-model" });
    expect(node?.log.some((line) => line.text.includes("使用专家模型：expert-model"))).toBe(true);
  });

  it("子 Agent 的 askUser 上抛父会话，resolveAsk 按 askId 路由到子会话", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "sess-spawn-ask", "spawn-ask");
    const running = session.start("子任务要提问");
    await running;

    await pollUntil(() => events.some((event) => event.type === "ask_user"));
    const ask = events.find((event) => event.type === "ask_user");
    expect(ask?.type).toBe("ask_user");
    if (ask?.type !== "ask_user") {
      return;
    }
    expect(ask.question.agentName).toBe("helper");
    expect(ask.question.sourceSessionId?.startsWith(`${session.sessionId}::`)).toBe(true);
    expect(session.getRunState().runActive).toBe(true);
    expect(events.some(event => event.type === "done")).toBe(false);

    expect(session.resolveAsk(ask.question.askId, "选 A")).toBe(true);
    await pollUntil(() => {
      const tree = session.agentTree;
      return tree?.agents[0]?.status === "done";
    });
    expect(session.agentTree?.agents[0]?.result).toContain("子任务已回答");
    await pollUntil(() => events.some(event => event.type === "done"));
    expect(events.filter(event => event.type === "done")).toMatchObject([{ reason: "stop" }]);
    expect(session.resolveAsk("unknown-ask", "x")).toBe(false);
  });

  it("团队跳过讨论先独立问询，用户同意后才派发专家", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "sess-team-skip", "spawn-team-skip", {
      collaborationEnabled: true,
      discussionBridge: { run: async () => ({
        topic: "", status: "completed", rounds: 0, completedRounds: 0,
        members: [], conclusion: null, absent: [],
      }) },
    });
    const running = session.start("执行简单任务");
    try {
      await pollUntil(() => events.some((event) => event.type === "ask_user"));
      const ask = events.find((event) => event.type === "ask_user");
      expect(ask?.type).toBe("ask_user");
      if (ask?.type !== "ask_user") throw new Error("缺少团队讨论问询");
      expect(ask.question.sourceSessionId).toBe(`${session.sessionId}::team-decision`);
      expect(ask.question.question).toContain("只需修改一处明确的文案");
      expect(ask.question.options?.map((item) => typeof item === "string" ? item : item.label))
        .toEqual(["先讨论", "直接执行"]);
      expect(session.agentTree?.agents).toHaveLength(0);
      expect(session.resolveAsk(ask.question.askId, "直接执行")).toBe(true);
      await running;
      await pollUntil(() => session.agentTree?.agents[0]?.status === "done");
      expect(events.some((event) => event.type === "ask_resolved" && event.askId === ask.question.askId)).toBe(true);

      parentSeq.set("/sess-team-skip/v1/chat/completions", 0);
      const second = session.start("下一项简单任务");
      await pollUntil(() => events.filter((event) => event.type === "ask_user").length === 2);
      const nextAsk = events.filter((event) => event.type === "ask_user")[1];
      if (nextAsk?.type !== "ask_user") throw new Error("下一轮缺少团队讨论问询");
      expect(nextAsk.question.askId).not.toBe(ask.question.askId);
      expect(session.resolveAsk(nextAsk.question.askId, "直接执行")).toBe(true);
      await second;
    } finally {
      await session.cancel();
    }
  });

  it("主会话结束后手动重试子 Agent：结果唤醒主会话并再次正常收尾", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const session = createSession(events, "sess-manual-retry", "spawn-retry");
    await session.start("完成任务");
    await pollUntil(() => session.agentTree?.agents[0]?.status === "error");
    await pollUntil(() => events.some(event => event.type === "done"));
    const agentId = session.agentTree?.agents[0]?.id;
    expect(agentId).toBeTruthy();
    expect(session.getRunState().runActive).toBe(false);
    expect(events.filter((event) => event.type === "done")).toHaveLength(1);

    expect(session.retrySubAgent(agentId!)).toBe(true);
    expect(session.getRunState().runActive).toBe(true);
    await pollUntil(() => events.filter((event) => event.type === "done").length === 2);

    expect(session.agentTree?.agents[0]?.result).toContain("子任务修复成功");
    expect(requestBodies.at(-1)).toContain("子任务修复成功");
    expect(events.some((event) => event.type === "delta" && event.text.includes("父会话根据结果继续完成"))).toBe(true);
    expect(events.filter((event) => event.type === "done").at(-1)).toMatchObject({ reason: "stop" });
    expect(session.getRunState().runActive).toBe(false);
  });

  it("子 Agent 手动重试仍失败时，主会话也收到失败结果并收尾", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "sess-manual-retry-fails", "spawn-error");
    await session.start("完成任务");
    await pollUntil(() => session.agentTree?.agents[0]?.status === "error");
    await pollUntil(() => events.some(event => event.type === "done"));
    const agentId = session.agentTree?.agents[0]?.id;
    expect(session.retrySubAgent(agentId!)).toBe(true);
    await pollUntil(() => events.filter((event) => event.type === "done").length === 2);
    expect(events.filter((event) => event.type === "done").at(-1)).toMatchObject({ reason: "stop" });
    expect(session.getRunState().runActive).toBe(false);
  });

  it("子 Agent 服务端错误收尾为 error 节点", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "sess-spawn-err", "spawn-error");
    await session.start("子任务会失败");

    await pollUntil(() => {
      const status = session.agentTree?.agents[0]?.status;
      return status === "error" || status === "cancelled";
    });
    const node = session.agentTree?.agents[0];
    expect(node?.status).toBe("error");
    expect(node?.error).toBeTruthy();
  });
});

  it("cancelSubAgent 只取消指定子任务，并清理其挂起问询", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "sess-cancel-sub", "spawn-ask");
    await session.start("子任务要提问");
    await pollUntil(() => events.some((event) => event.type === "ask_user"));

    const agentId = session.agentTree?.agents[0]?.id;
    const ask = events.find((event) => event.type === "ask_user");
    expect(agentId).toBeTruthy();

    const result = await session.cancelSubAgent(agentId!);
    expect(result).toMatchObject({ ok: true, status: "cancelled" });
    expect(session.agentTree?.agents[0]?.status).toBe("cancelled");
    // 子会话已清理：已取消子任务的挂起问询不能再被回答
    if (ask?.type === "ask_user") {
      expect(session.resolveAsk(ask.question.askId, "A")).toBe(false);
    }
    // 重复取消幂等
    expect(await session.cancelSubAgent(agentId!)).toMatchObject({ ok: true, status: "cancelled" });
    // 主会话本身没有被取消
    await pollUntil(() => events.some(event => event.type === "done"));
    expect(session.getRunState().runActive).toBe(false);
  });

  it("cancelSubAgent 对未知目标与禁用多 Agent 如实回报失败原因", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "sess-cancel-missing", "text");
    const missing = await session.cancelSubAgent("nope");
    expect(missing).toMatchObject({ ok: false, status: "unknown" });
    expect(missing.error).toContain("未找到");

    const single = createSession(events, "sess-cancel-disabled", "text", { multiAgent: false });
    const disabled = await single.cancelSubAgent("nope");
    expect(disabled.ok).toBe(false);
    expect(disabled.error).toContain("多 Agent 已禁用");
  });

describe("AgentSession 上下文超限自动恢复", () => {
  it("首次超限报错 → 确定性裁剪历史 → 重试成功并上报 context_overflow", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const filler = "x".repeat(2000);
    const history: ChatTurn[] = [];
    for (let i = 0; i < 6; i += 1) {
      history.push({ role: "user", content: `旧问题${i} ${filler}` });
      history.push({ role: "assistant", content: `旧回答${i} ${filler}` });
    }
    const session = createSession(events, "sess-overflow", "overflow-retry");
    await session.start("当前任务", history);

    const overflowEvents = events.filter((event) => event.type === "context_overflow");
    expect(overflowEvents).toHaveLength(1);
    expect(overflowEvents[0]?.type === "context_overflow" && overflowEvents[0].phase).toBe(
      "retrying",
    );
    expect(
      overflowEvents[0]?.type === "context_overflow" && overflowEvents[0].droppedMessages,
    ).toBeGreaterThan(0);
    // 重试成功：正常完成而非 error 终态
    expect(
      events.some((event) => event.type === "done" && event.reason === "stop"),
    ).toBe(true);
    // 裁剪生效：重试请求的消息数少于首次请求，且当前任务仍在
    const bodies = requestBodies.map(
      (body) =>
        (JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> }).messages,
    );
    expect(bodies.length).toBe(2);
    const firstMessages = bodies[0];
    const retryMessages = bodies[1];
    expect(firstMessages).toBeDefined();
    expect(retryMessages).toBeDefined();
    if (!firstMessages || !retryMessages) {
      return;
    }
    expect(retryMessages.length).toBeLessThan(firstMessages.length);
    const retryBody = requestBodies.at(-1) ?? "";
    expect(retryBody).toContain("当前任务");
    expect(retryBody).not.toContain("旧问题0");
  });

  it("无可裁剪内容（单条超大 prompt）不重发：上报 failed 并收尾 error", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const session = createSession(events, "sess-overflow-none", "overflow-retry");
    await session.start("短任务");

    expect(
      events.some(
        (event) => event.type === "context_overflow" && event.phase === "failed",
      ),
    ).toBe(true);
    expect(
      events.some((event) => event.type === "done" && event.reason === "error"),
    ).toBe(true);
    // 只发过一次请求（不重发注定失败的请求）
    expect(requestBodies.length).toBe(1);
  });
});

describe("AgentSession 步间主动压缩", () => {
  function bigHistory(): ChatTurn[] {
    const filler = "x".repeat(1500);
    const history: ChatTurn[] = [];
    for (let i = 0; i < 6; i += 1) {
      history.push({ role: "user", content: `旧问题${i} ${filler}` });
      history.push({ role: "assistant", content: `旧回答${i} ${filler}` });
    }
    return history;
  }

  it("usage 逼近窗口：步间 LLM 摘要压缩，重试请求含摘要且无早期历史", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const session = createSession(events, "sess-autocompact", "auto-compact", {
      contextWindow: 1000,
      summarizeHistory: async () => "摘要：用户此前处理过若干旧问题；当前任务是继续完成工作。",
    });
    await session.start("当前任务", bigHistory());

    console.log(
      "DEBUG events:",
      JSON.stringify(
        events.map((event) =>
          event.type === "usage" ? event : { type: event.type },
        ),
      ),
    );

    const compacted = events.find(
      (event): event is Extract<AgentStreamEvent, { type: "context_compacted" }> =>
        event.type === "context_compacted",
    );
    expect(compacted?.mode).toBe("llm");
    expect(compacted?.droppedMessages).toBeGreaterThan(0);
    expect(events.some((event) => event.type === "done" && event.reason === "stop")).toBe(true);
    // 压缩后的第二次请求：摘要进 instructions，早期历史不再直发，尾部与当前任务保留
    expect(requestBodies.length).toBe(2);
    const retryBody = requestBodies.at(-1) ?? "";
    expect(retryBody).toContain("上下文已压缩");
    expect(retryBody).toContain("用户此前处理过若干旧问题");
    // 任务清单跨压缩存活：updateTasks 在压缩前执行，清单注入 instructions
    expect(retryBody).toContain("上下文任务清单");
    expect(retryBody).toContain("t1 清单");
    expect(retryBody).not.toContain("旧问题0");
    expect(retryBody).toContain("当前任务");
  });

  it.each(["pause", "cancel"] as const)("摘要挂起时 %s 立即收尾，迟到结果不改历史", async (action) => {
    const events: AgentStreamEvent[] = [];
    const rewrites: string[] = [];
    let summarySignal: AbortSignal | undefined;
    let finishSummary: (value: string) => void = () => { throw new Error("摘要器尚未启动"); };
    const summary = new Promise<string>((resolve) => { finishSummary = resolve; });
    const session = createSession(events, `compact-${action}`, "auto-compact", {
      contextWindow: 1000,
      summarizeHistory: (_messages, _instructions, signal) => {
        summarySignal = signal;
        return summary;
      },
      modelHistoryStore: {
        append: () => {},
        rewrite: (history) => { rewrites.push(JSON.stringify(history)); },
      },
    });
    let settled = false;
    const run = session.start("当前任务", bigHistory()).then(() => { settled = true; });
    await pollUntil(() => summarySignal !== undefined);
    const rewriteCount = rewrites.length;
    await session[action]();
    await pollUntil(() => settled, 1000);
    await run;
    expect(summarySignal?.aborted).toBe(true);
    expect(events.some((event) => event.type === "context_compacted" || event.type === "error")).toBe(false);
    if (action === "pause") {
      expect(events.some((event) => event.type === "status" && event.status === "paused")).toBe(true);
      expect(events.some((event) => event.type === "done")).toBe(false);
      // 不等旧摘要完成就恢复；旧结果不能覆盖恢复后的历史。
      await session.resume();
      expect(events.some((event) => event.type === "done" && event.reason === "stop")).toBe(true);
    } else {
      expect(events.filter((event) => event.type === "done")).toEqual([
        { type: "done", sessionId: session.sessionId, reason: "cancelled" },
      ]);
    }
    finishSummary("不应写回的迟到摘要");
    await delay(20);
    expect(rewrites.length).toBe(rewriteCount);
    expect(events.some((event) => event.type === "context_compacted" || event.type === "error")).toBe(false);
  });

  it("摘要器永不返回时按模型等待上限回退确定性裁剪并继续执行", async () => {
    const events: AgentStreamEvent[] = [];
    let signal: AbortSignal | undefined;
    const session = createSession(events, "compact-timeout", "auto-compact", {
      contextWindow: 1000, modelIdleTimeoutMs: 100,
      summarizeHistory: (_messages, _instructions, summarySignal) => {
        signal = summarySignal;
        return new Promise(() => {});
      },
    });
    let settled = false;
    const run = session.start("当前任务", bigHistory()).then(() => { settled = true; });
    try {
      await pollUntil(() => signal !== undefined);
      await delay(250);
      expect(settled).toBe(true);
      expect(signal?.aborted).toBe(true);
      expect(events.some((event) => event.type === "context_compacted" && event.mode === "deterministic")).toBe(true);
      await run;
    } finally {
      await session.cancel();
      await run;
    }
  });

  it("摘要取消后的迟到拒绝被消费，不触发裁剪或错误终态", async () => {
    const events: AgentStreamEvent[] = [];
    let started = false;
    let rejectSummary: (error: Error) => void = () => { throw new Error("摘要器尚未启动"); };
    const summary = new Promise<string>((_resolve, reject) => { rejectSummary = reject; });
    const session = createSession(events, "compact-late-reject", "auto-compact", {
      contextWindow: 1000,
      summarizeHistory: () => { started = true; return summary; },
    });
    const run = session.start("当前任务", bigHistory());
    await pollUntil(() => started);
    await session.cancel();
    rejectSummary(new Error("迟到的上游错误"));
    await run;
    await delay(20);
    expect(events.some((event) => event.type === "error" || event.type === "context_compacted")).toBe(false);
    expect(events.filter((event) => event.type === "done")).toHaveLength(1);
  });

  it("未知 contextWindow 不主动压缩：全量直发且摘要器未被调用", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const session = createSession(events, "sess-autocompact-off", "auto-compact", {
      summarizeHistory: async () => "不应被调用",
    });
    await session.start("当前任务", bigHistory());

    expect(events.some((event) => event.type === "context_compacted")).toBe(false);
    expect(
      requestBodies.some((body) => body.includes("不应被调用")),
    ).toBe(false);
    // 两次请求都携带全量历史（未压缩）
    expect(
      requestBodies.every((body) => body.includes("旧问题0") && body.includes("当前任务")),
    ).toBe(true);
  });

  it("摘要失败回退确定性裁剪并继续 run", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const session = createSession(events, "sess-autocompact-fb", "auto-compact", {
      contextWindow: 1000,
      summarizeHistory: async () => null,
    });
    await session.start("当前任务", bigHistory());

    const compacted = events.find(
      (event): event is Extract<AgentStreamEvent, { type: "context_compacted" }> =>
        event.type === "context_compacted",
    );
    expect(compacted?.mode).toBe("deterministic");
    expect(compacted?.droppedMessages).toBeGreaterThan(0);
    expect(events.some((event) => event.type === "done" && event.reason === "stop")).toBe(true);
    const retryBody = requestBodies.at(-1) ?? "";
    expect(retryBody).not.toContain("旧问题0");
    expect(retryBody).toContain("当前任务");
  });

  it("压缩回灌：早期 readFile 的文件被重读注入 instructions（超长截断）", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const content = "回灌标记内容\n" + "f".repeat(5000);
    writeFileSync(join(workspaceRoot, "note.md"), content, "utf8");
    const session = createSession(events, "sess-reinject", "compact-reinject", {
      contextWindow: 1000,
      permissionMode: "full",
      summarizeHistory: async () => "摘要：曾读取 note.md 并维护任务清单。",
    });
    await session.start("当前任务");

    const compacted = events.find(
      (event): event is Extract<AgentStreamEvent, { type: "context_compacted" }> =>
        event.type === "context_compacted",
    );
    expect(compacted?.mode).toBe("llm");
    expect(events.some((event) => event.type === "done" && event.reason === "stop")).toBe(true);
    // 回灌生效：重读当前内容进 instructions，超长部分截断并留路径提示；任务清单同样在
    const retryBody = requestBodies.at(-1) ?? "";
    expect(retryBody).toContain("压缩回灌 · 最近触及的文件");
    expect(retryBody).toContain("回灌标记内容");
    expect(retryBody).toContain("已截断，完整文件仍在 note.md");
    expect(retryBody).toContain("上下文任务清单");
    expect(retryBody).toContain("步骤7");
    // readFile 那一步已被摘要进 head：早期历史不再直发
    expect(retryBody).not.toContain("旧问题0");
  });

  it("usage 在 60%~75%：只清理尾窗外的大块工具输出，不调用摘要器、不丢消息", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    let summarized = false;
    const marker = "大文件标记" + "g".repeat(4000);
    writeFileSync(join(workspaceRoot, "big.md"), marker, "utf8");
    const session = createSession(events, "sess-clear-results", "clear-tool-results", {
      contextWindow: 1000,
      permissionMode: "full",
      summarizeHistory: async () => {
        summarized = true;
        return "不应被调用";
      },
    });
    await session.start("当前任务");

    const compacted = events.filter(
      (event): event is Extract<AgentStreamEvent, { type: "context_compacted" }> =>
        event.type === "context_compacted",
    );
    expect(compacted).toHaveLength(1);
    expect(compacted[0]?.mode).toBe("tool-results");
    expect(compacted[0]?.droppedMessages).toBe(1);
    expect(summarized).toBe(false);
    expect(events.some((event) => event.type === "done" && event.reason === "stop")).toBe(true);
    // 清理前的请求仍带原文；清理后的请求换成占位，调用记录与当前任务都在
    expect(requestBodies.at(-2) ?? "").toContain("大文件标记");
    const lastBody = requestBodies.at(-1) ?? "";
    expect(lastBody).toContain("工具结果已清理");
    expect(lastBody).not.toContain("大文件标记");
    expect(lastBody).toContain("call_big_1");
    expect(lastBody).toContain("当前任务");
    expect(lastBody).not.toContain("上下文已压缩");
  });
});

describe("GPT 系工具调用修复与缺 finish_reason 兜底", () => {
  it("入参不合 schema：repairToolCall 模型重写后执行，无 error 事件", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const session = createSession(events, "sess-repair-input", "repair-tool-input");
    await session.start("建清单");

    // 重写请求的真实开销以 source=repair 上报恰好一次（夹具对该请求返回 10/10）
    expect(events.filter((event) => event.type === "usage" && event.source)).toEqual([
      { type: "usage", sessionId: session.sessionId, source: "repair", inputTokens: 10, outputTokens: 10 },
    ]);

    // 确实发起过一次模型结构化重写请求
    expect(requestBodies.some((body) => body.includes("tried to call the tool"))).toBe(true);
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    expect(events.some((event) => event.type === "tasks_updated")).toBe(true);
    const toolEnds = events.filter(
      (event): event is Extract<AgentStreamEvent, { type: "tool_end" }> =>
        event.type === "tool_end",
    );
    expect(toolEnds.length).toBeGreaterThan(0);
    expect(toolEnds.every((event) => event.ok)).toBe(true);
    const done = events.find((event) => event.type === "done");
    expect(done?.type === "done" && done.reason).toBe("stop");
  });

  it("工具名 snake_case 变形：归一化修复后执行，无修复请求与 error 事件", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const session = createSession(events, "sess-repair-name", "repair-tool-name");
    await session.start("建清单");

    expect(requestBodies.some((body) => body.includes("tried to call the tool"))).toBe(false);
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    expect(events.some((event) => event.type === "tasks_updated")).toBe(true);
    const done = events.find((event) => event.type === "done");
    expect(done?.type === "done" && done.reason).toBe("stop");
  });

  it("入参不合 schema 时的重写请求：透传会话推理档位（GPT-6 不再按默认档慢速空转）", async () => {
    const events: AgentStreamEvent[] = [];
    requestBodies.length = 0;
    const session = createSession(events, "sess-repair-effort", "repair-tool-input", {
      reasoningEffort: "high",
    });
    await session.start("建清单");

    const repairBody = requestBodies.find((body) => body.includes("tried to call the tool"));
    expect(repairBody).toBeTruthy();
    expect(repairBody).toContain('"reasoning_effort":"high"');
    expect(events.filter((event) => event.type === "error")).toEqual([]);
  });

  it("流缺 finish_reason 但工具已完整产出：不误报 error，续跑后 stop 收尾", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "sess-missing-finish", "missing-finish-reason");
    await session.start("建清单");

    expect(events.filter((event) => event.type === "error")).toEqual([]);
    expect(events.some((event) => event.type === "tasks_updated")).toBe(true);
    const done = events.find((event) => event.type === "done");
    expect(done?.type === "done" && done.reason).toBe("stop");
  });
});

describe("adaptive Claude 协议改写（fable 等新一代模型）", () => {
  it("Anthropic 流有正文却缺少结束事件：不能误报正常完成", async () => {
    const events: AgentStreamEvent[] = [];
    const session = createSession(events, "interrupted", "text", {
      protocol: "anthropic-messages",
      model: "claude-fable-5",
    });
    await session.start("你好");

    expect(events.some((event) => event.type === "delta")).toBe(true);
    expect(events.some((event) => event.type === "error")).toBe(true);
    expect(events.filter((event) => event.type === "done")).toEqual([
      expect.objectContaining({ reason: "error" }),
    ]);
  });

  it("openai-chat + fable：请求改走 /v1/messages 原生端点，body 带 adaptive 思考与 output_config.effort", async () => {
    const events: AgentStreamEvent[] = [];
    requestPaths.length = 0;
    anthropicBodies.length = 0;
    const session = createSession(events, "sess-fable-route", "text", {
      model: "claude-fable-5",
      reasoning: true,
      reasoningEffort: "high",
    });
    await session.start("你好");

    // 不再打 chat/completions（网关在那里把 reasoning_effort 误译成 thinking.enabled）
    expect(requestPaths.some((path) => path.endsWith("/v1/chat/completions"))).toBe(false);
    expect(anthropicBodies.length).toBeGreaterThan(0);
    const body = anthropicBodies[0] ?? "";
    expect(body).toContain('"model":"claude-fable-5"');
    expect(body).toContain('"thinking"');
    expect(body).toContain('"adaptive"');
    expect(body).toContain('"output_config"');
    expect(body).toContain('"effort":"high"');
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    const done = events.find((event) => event.type === "done");
    expect(done?.type === "done" && done.reason).toBe("stop");
  });

  it("openai-chat + 旧 Claude（haiku-4-5）：不改写，仍走 chat/completions", async () => {
    const events: AgentStreamEvent[] = [];
    requestPaths.length = 0;
    anthropicBodies.length = 0;
    const session = createSession(events, "sess-haiku-route", "text", {
      model: "claude-haiku-4-5",
    });
    await session.start("你好");

    expect(requestPaths.some((path) => path.endsWith("/v1/chat/completions"))).toBe(true);
    expect(anthropicBodies).toEqual([]);
  });
});
