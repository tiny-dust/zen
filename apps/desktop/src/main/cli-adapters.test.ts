import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { detectCliRuntimes, spawnCliProcess, startCliRun } from "./cli-runtime";

/**
 * 适配器行为用假 CLI 验证：脚本原样打印 argv（验证启动参数）或打印厂商的
 * 结构化事件（验证解析与分帧）。真实 CLI 的输出样本见各用例注释。
 */

const dir = mkdtempSync(join(tmpdir(), "zen-cli-adapters-"));

function script(name: string, lines: string[]): string {
  const path = join(dir, name);
  writeFileSync(path, ["#!/usr/bin/env node", ...lines].join("\n"));
  chmodSync(path, 0o755);
  return path;
}

/** 回显 argv（用于断言参数配方）；数组开头不是 {，解析器按原文透传 */
function echoArgs(name: string): string {
  return script(name, ["process.stdout.write(JSON.stringify(process.argv.slice(2)));"]);
}

/** 按给定的 [延迟ms, 文本] 序列分片输出 */
function emit(name: string, chunks: Array<[number, string]>): string {
  return script(name, [
    "const chunks = " + JSON.stringify(chunks) + ";",
    "let delay = 0;",
    "for (const [wait, text] of chunks) {",
    "  delay += wait;",
    "  setTimeout(() => process.stdout.write(text), delay);",
    "}",
  ]);
}

function collect(id: Parameters<typeof startCliRun>[0]["id"], path: string, prompt = "hi") {
  const chunks: string[] = [];
  const run = startCliRun({
    id,
    path,
    prompt,
    cwd: dir,
    onDelta: (text) => chunks.push(text),
  });
  return run.done.then((result) => ({ result, text: chunks.join("") }));
}

describe("适配器启动参数", () => {
  it("Claude 走 stream-json（-p 下必须带 --verbose）", async () => {
    const { result, text } = await collect("claude", echoArgs("claude-args"));
    expect(result.ok).toBe(true);
    expect(JSON.parse(text)).toEqual(["-p", "hi", "--output-format", "stream-json", "--verbose"]);
  });

  it("Codex 走 exec --json，不套用 Claude 的参数", async () => {
    const { text } = await collect("codex", echoArgs("codex-args"));
    expect(JSON.parse(text)).toEqual(["exec", "--json", "hi"]);
  });

  it("Cursor 走 -p stream-json，Pi 走 -p --mode json", async () => {
    const cursor = await collect("cursor", echoArgs("cursor-args"));
    expect(JSON.parse(cursor.text)).toEqual(["-p", "hi", "--output-format", "stream-json"]);
    const pi = await collect("pi", echoArgs("pi-args"));
    expect(JSON.parse(pi.text)).toEqual(["-p", "hi", "--mode", "json"]);
  });
});

describe("结构化输出解析", () => {
  // 样本形状取自 Claude Code stream-json：system / assistant / result 三类事件
  const claudeEvents = [
    { type: "system", subtype: "init", session_id: "s-1" },
    {
      type: "assistant",
      message: { content: [{ type: "text", text: "第一段" }] },
      session_id: "s-1",
    },
    {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", name: "Read", input: {} },
          { type: "text", text: "第二段" },
        ],
      },
      session_id: "s-1",
    },
    { type: "result", subtype: "success", result: "第一段\n第二段", session_id: "s-1" },
  ];

  it("Claude：只取 assistant 的 text 块，丢掉 system/result/tool_use", async () => {
    const path = emit("claude-stream", [
      [0, claudeEvents.slice(0, 2).map((event) => JSON.stringify(event)).join("\n") + "\n"],
      [10, JSON.stringify(claudeEvents[2]) + "\n"],
      [10, JSON.stringify(claudeEvents[3]) + "\n"],
    ]);
    const { result, text } = await collect("claude", path);
    expect(result.ok).toBe(true);
    expect(text).toBe("第一段\n第二段\n");
  });

  it("跨 chunk 的半行会被缓冲，不会丢字或重复", async () => {
    const line = JSON.stringify(claudeEvents[1]) + "\n";
    const path = emit("claude-half", [
      [0, line.slice(0, 20)],
      [20, line.slice(20)],
    ]);
    const { text } = await collect("claude", path);
    expect(text).toBe("第一段\n");
  });

  // 样本形状取自本机 codex 0.146 的 exec --json 实测输出
  it("Codex：只取 item.completed 里的 agent_message，error/warning 不进正文", async () => {
    const path = emit("codex-stream", [
      [0, JSON.stringify({ type: "thread.started", thread_id: "t-1" }) + "\n"],
      [
        10,
        JSON.stringify({
          type: "item.completed",
          item: { id: "item_0", type: "error", message: "service tier omitted" },
        }) + "\n",
      ],
      [10, JSON.stringify({ type: "turn.started" }) + "\n"],
      [
        10,
        JSON.stringify({
          type: "item.completed",
          item: { id: "item_1", type: "agent_message", text: "改好了" },
        }) + "\n",
      ],
    ]);
    const { text } = await collect("codex", path);
    expect(text).toBe("改好了\n");
  });

  // Pi 的 session 行来自本机实测；消息格式尚未取到样本（无 provider 凭据）
  it("Pi：session 行不显示，非 JSON 的登录提示按原文透出", async () => {
    const path = emit("pi-stream", [
      [0, JSON.stringify({ type: "session", version: 3, id: "s-9" }) + "\n"],
      [10, "No API key found for the selected model.\n"],
    ]);
    const { text } = await collect("pi", path);
    expect(text).toContain("No API key found");
    expect(text).not.toContain("session");
  });

  it("结构化输出里的 ANSI 着色仍会被剥掉", async () => {
    const path = emit("claude-ansi", [
      [0, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "红" }] } }) + "\n"],
    ]);
    const { text } = await collect("claude", path);
    expect(text).toBe("红\n");
  });

  it("最后一行没有换行符也会在退出时结算", async () => {
    const path = emit("claude-tail", [
      [0, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "收尾" }] } })],
    ]);
    const { text } = await collect("claude", path);
    expect(text).toBe("收尾\n");
  });
});

describe("spawnCliProcess 直连（不走适配器）", () => {
  it("未给 extract 时保持原始分片输出", async () => {
    const path = emit("plain-cli", [
      [0, "raw "],
      [10, "chunk"],
    ]);
    const chunks: string[] = [];
    const run = spawnCliProcess({
      path,
      args: [],
      cwd: dir,
      onDelta: (text) => chunks.push(text),
    });
    const result = await run.done;
    expect(result.ok).toBe(true);
    expect(chunks.join("")).toBe("raw chunk");
  });
});

describe("探测结果", () => {
  it("四个适配器都参与探测，未安装时 path 为 null", () => {
    const result = detectCliRuntimes(join(dir, "missing"));
    expect(result.map((item) => item.id)).toEqual([
      "claude", "codex", "cursor", "pi", "opencode", "gemini", "kimi", "codebuddy", "omp",
    ]);
    expect(result.every((item) => item.path === null)).toBe(true);
  });
});
