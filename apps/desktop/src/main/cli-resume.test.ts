// 原生续聊配方与厂商会话 ID 提取：
// - claude 用 --resume、codex 用 exec resume；其余单向下标流 CLI 忽略 resumeSessionId；
// - 会话 ID 从结构化事件里取（claude system/init+result、codex thread.started、pi session），
//   同一次运行同一 id 只回调一次；
// - 参数由假 CLI 回显 argv 验证，真实 CLI 的续聊行为未在本机验证。
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { startCliRun } from "./cli-runtime";

const dir = mkdtempSync(join(tmpdir(), "zen-cli-resume-"));

function script(name: string, lines: string[]): string {
  const path = join(dir, name);
  writeFileSync(path, ["#!/usr/bin/env node", ...lines].join("\n"));
  chmodSync(path, 0o755);
  return path;
}

/** 回显 argv（数组开头不是 {，解析器按原文透传，便于断言参数配方） */
function echoArgs(name: string): string {
  return script(name, ["process.stdout.write(JSON.stringify(process.argv.slice(2)));"]);
}

/** 逐行输出给定事件（每行一个 JSON），用于验证会话 ID 提取 */
function emit(name: string, events: unknown[]): string {
  return script(name, [
    "const events = " + JSON.stringify(events) + ";",
    "for (const event of events) process.stdout.write(JSON.stringify(event) + '\\n');",
  ]);
}

function runArgs(
  id: Parameters<typeof startCliRun>[0]["id"],
  path: string,
  resumeSessionId?: string,
): Promise<string> {
  const chunks: string[] = [];
  const run = startCliRun({
    id,
    path,
    prompt: "hi",
    cwd: dir,
    ...(resumeSessionId ? { resumeSessionId } : {}),
    onDelta: (text) => chunks.push(text),
  });
  return run.done.then(() => chunks.join(""));
}

describe("续聊参数配方", () => {
  it("claude 带 --resume <id>，不带时保持单轮配方", async () => {
    const path = echoArgs("claude-args");
    expect(JSON.parse(await runArgs("claude", path, "sess-1"))).toEqual([
      "-p",
      "hi",
      "--resume",
      "sess-1",
      "--output-format",
      "stream-json",
      "--verbose",
    ]);
    expect(JSON.parse(await runArgs("claude", path))).toEqual([
      "-p",
      "hi",
      "--output-format",
      "stream-json",
      "--verbose",
    ]);
  });

  it("codex 带 exec resume --json <id> <prompt>", async () => {
    const path = echoArgs("codex-args");
    expect(JSON.parse(await runArgs("codex", path, "thread-1"))).toEqual([
      "exec",
      "resume",
      "--json",
      "thread-1",
      "hi",
    ]);
    expect(JSON.parse(await runArgs("codex", path))).toEqual(["exec", "--json", "hi"]);
  });

  it("不支持续聊的 CLI 收到 resumeSessionId 也忽略（不崩、不加参数）", async () => {
    for (const id of ["cursor", "pi"] as const) {
      const path = echoArgs(`${id}-args`);
      const withResume = JSON.parse(await runArgs(id, path, "should-ignore"));
      const without = JSON.parse(await runArgs(id, path));
      expect(withResume).toEqual(without);
      expect(withResume.join(" ")).not.toContain("should-ignore");
    }
  });
});

describe("厂商会话 ID 提取", () => {
  it("claude：system/init 与 result 同 id 只回调一次", async () => {
    const path = emit("claude-events", [
      { type: "system", subtype: "init", session_id: "sess-abc" },
      { type: "assistant", message: { content: [{ type: "text", text: "hi" }] } },
      { type: "result", session_id: "sess-abc" },
    ]);
    const ids: string[] = [];
    const run = startCliRun({
      id: "claude",
      path,
      prompt: "hi",
      cwd: dir,
      onDelta: () => undefined,
      onSession: (id) => ids.push(id),
    });
    const result = await run.done;
    expect(result.ok).toBe(true);
    expect(ids).toEqual(["sess-abc"]);
  });

  it("codex：thread.started 的 thread_id", async () => {
    const path = emit("codex-events", [
      { type: "thread.started", thread_id: "thread-xyz" },
      { type: "item.completed", item: { type: "agent_message", text: "done" } },
    ]);
    const ids: string[] = [];
    const run = startCliRun({
      id: "codex",
      path,
      prompt: "hi",
      cwd: dir,
      onDelta: () => undefined,
      onSession: (id) => ids.push(id),
    });
    await run.done;
    expect(ids).toEqual(["thread-xyz"]);
  });

  it("cursor 同 claude 结构；pi 取 session 的 id；没有会话事件时不回调", async () => {
    const cursor = emit("cursor-events", [{ type: "system", subtype: "init", session_id: "cursor-1" }]);
    const cursorIds: string[] = [];
    await startCliRun({
      id: "cursor",
      path: cursor,
      prompt: "hi",
      cwd: dir,
      onDelta: () => undefined,
      onSession: (id) => cursorIds.push(id),
    }).done;
    expect(cursorIds).toEqual(["cursor-1"]);

    const pi = emit("pi-events", [{ type: "session", id: "pi-1" }, { text: "hello" }]);
    const piIds: string[] = [];
    await startCliRun({
      id: "pi",
      path: pi,
      prompt: "hi",
      cwd: dir,
      onDelta: () => undefined,
      onSession: (id) => piIds.push(id),
    }).done;
    expect(piIds).toEqual(["pi-1"]);

    const plain = script("claude-plain", ["process.stdout.write('no events');"]);
    const noneIds: string[] = [];
    await startCliRun({
      id: "claude",
      path: plain,
      prompt: "hi",
      cwd: dir,
      onDelta: () => undefined,
      onSession: (id) => noneIds.push(id),
    }).done;
    expect(noneIds).toEqual([]);
  });
});
