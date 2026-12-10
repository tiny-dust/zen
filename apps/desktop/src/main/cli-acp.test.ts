import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { startAcpRun } from "./cli-acp";
import { startCliRun } from "./cli-runtime";

/**
 * ACP 客户端用假服务端验证：脚本读 stdin 的 JSON-RPC，按 ACP 的顺序回应。
 * 这些用例覆盖握手、会话创建、正文分片、权限拒绝与异常退出；
 * 真实 ACP CLI（gemini/opencode/kimi…）本机未安装，未做端到端联调。
 */

const dir = mkdtempSync(join(tmpdir(), "zen-acp-"));

function fakeServer(name: string, body: string[]): string {
  const path = join(dir, name);
  writeFileSync(
    path,
    [
      "#!/usr/bin/env node",
      "const readline = require('node:readline');",
      "const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');",
      "const rl = readline.createInterface({ input: process.stdin });",
      "rl.on('line', (line) => {",
      "  let frame; try { frame = JSON.parse(line); } catch { return; }",
      ...body.map((item) => `  ${item}`),
      "});",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return path;
}

/** 标准三段式：initialize → session/new → session/prompt */
const handshake = [
  "if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1 } });",
  "if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId: 's-1' } });",
];

function collect(path: string, prompt = "hi", extra: Partial<Parameters<typeof startAcpRun>[0]> = {}) {
  const chunks: string[] = [];
  const run = startAcpRun({
    path,
    args: [],
    cwd: dir,
    prompt,
    onDelta: (text) => chunks.push(text),
    ...extra,
  });
  return { run, text: () => chunks.join("") };
}

describe("ACP 握手与正文", () => {
  it("initialize → session/new → session/prompt，正文按通知拼接", async () => {
    const path = fakeServer("acp-ok", [
      ...handshake,
      "if (frame.method === 'session/prompt') {",
      "  send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考中' } } } });",
      "  send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } } } });",
      "  send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '，世界' } } } });",
      "  send({ id: frame.id, result: { stopReason: 'end_turn' } });",
      "}",
    ]);
    const { run, text } = collect(path);
    const result = await run.done;
    expect(result.ok).toBe(true);
    // 思考分片不进正文
    expect(text()).toBe("你好，世界");
  });

  it("session/new 没有 sessionId 时明确报错", async () => {
    const path = fakeServer("acp-no-session", [
      "if (frame.method === 'initialize') send({ id: frame.id, result: {} });",
      "if (frame.method === 'session/new') send({ id: frame.id, result: {} });",
    ]);
    const { run } = collect(path);
    const result = await run.done;
    expect(result.ok).toBe(false);
    expect(result.error).toContain("sessionId");
  });
});

describe("ACP 权限", () => {
  // options 用标准 kind：allow_once / reject_once
  const permissionFrame =
    "send({ id: 'perm-1', method: 'session/request_permission', params: { sessionId: 's-1', toolCall: { title: '编辑 src/a.ts', kind: 'edit' }, options: [ { optionId: 'allow', kind: 'allow_once', name: '允许' }, { optionId: 'deny', kind: 'reject_once', name: '拒绝' } ] } });";

  it("没有审批通道时一律回 cancelled，并在正文里体现", async () => {
    const path = fakeServer("acp-deny", [
      ...handshake,
      "if (frame.method === 'session/prompt') {",
      "  globalThis.promptId = frame.id;",
      `  ${permissionFrame}`,
      "}",
      "if (frame.id === 'perm-1') {",
      "  const denied = frame.result && frame.result.outcome && frame.result.outcome.outcome === 'cancelled';",
      "  send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: denied ? '已拒绝' : '被放行' } } } });",
      "  send({ id: globalThis.promptId, result: {} });",
      "}",
    ]);
    const seen: string[] = [];
    const { run, text } = collect(path, "hi", {
      onPermissionRequest: (request) => seen.push(`${request.tool}:${request.title}`),
    });
    const result = await run.done;
    expect(result.ok).toBe(true);
    expect(text()).toBe("已拒绝");
    expect(seen).toEqual(["edit:编辑 src/a.ts"]);
  });

  it("只有上层明确 allow 才选 allow 选项", async () => {
    const path = fakeServer("acp-allow", [
      ...handshake,
      "if (frame.method === 'session/prompt') {",
      "  globalThis.promptId = frame.id;",
      `  ${permissionFrame}`,
      "}",
      "if (frame.id === 'perm-1') {",
      "  const selected = frame.result?.outcome?.optionId;",
      "  send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: selected || 'none' } } } });",
      "  send({ id: globalThis.promptId, result: {} });",
      "}",
    ]);
    const { run, text } = collect(path, "hi", { onPermission: () => true });
    await run.done;
    expect(text()).toBe("allow");
  });

  it("服务端请求未实现的方法时明确回错，不会挂住对面", async () => {
    const path = fakeServer("acp-unknown", [
      ...handshake,
      "if (frame.method === 'session/prompt') {",
      "  globalThis.promptId = frame.id;",
      "  send({ id: 'q-1', method: 'fs/read_text_file', params: {} });",
      "}",
      "if (frame.id === 'q-1') {",
      "  send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: frame.error ? '已回错' : '无回应' } } } });",
      "  send({ id: globalThis.promptId, result: {} });",
      "}",
    ]);
    const { run, text } = collect(path);
    await run.done;
    expect(text()).toBe("已回错");
  });
});

describe("ACP 异常", () => {
  it.skipIf(process.platform === "win32")("done waits for actual exit after a prompt result, so old permissions cannot outlive completion", async () => {
    const path = fakeServer("acp-delayed-exit", [
      ...handshake,
      "if (frame.method === 'initialize') process.on('SIGTERM', () => setTimeout(() => process.exit(0), 180));",
      "if (frame.method === 'session/prompt') send({ id: frame.id, result: {} });",
    ]);
    const { run } = collect(path);
    try {
      await run.done;
      let alive = false;
      if (run.pid) { try { process.kill(run.pid, 0); alive = true; } catch { /* confirmed exit */ } }
      expect(alive).toBe(false);
    } finally {
      if (run.pid) { try { process.kill(-run.pid, "SIGKILL"); } catch { /* fixture already stopped */ } }
    }
  });

  it("进程非零退出时透出 stderr", async () => {
    const path = fakeServer("acp-fail", ["process.stderr.write('not logged in'); process.exit(1);"]);
    const { run } = collect(path);
    const result = await run.done;
    expect(result.ok).toBe(false);
    expect(result.error).toContain("not logged in");
  });

  it("stop() 终止进程并结束这一轮", async () => {
    const path = fakeServer("acp-long", [...handshake, "if (frame.method === 'session/prompt') { /* 永不回应 */ }"]);
    const { run } = collect(path);
    // 等握手完成后再停
    await new Promise((resolve) => setTimeout(resolve, 300));
    run.stop();
    const result = await run.done;
    expect(result.ok).toBe(false);
    expect(result.exitCode === null || result.exitCode !== 0).toBe(true);
  });
});

describe("适配器分发", () => {
  it("ACP 类 id（gemini）走双向协议，而不是单向 stdout 解析", async () => {
    const path = fakeServer("acp-gemini", [
      ...handshake,
      "if (frame.method === 'session/prompt') {",
      "  send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '来自 ACP' } } } });",
      "  send({ id: frame.id, result: { stopReason: 'end_turn' } });",
      "}",
    ]);
    const chunks: string[] = [];
    const run = startCliRun({
      id: "gemini",
      path,
      prompt: "hi",
      cwd: dir,
      onDelta: (text) => chunks.push(text),
    });
    const result = await run.done;
    expect(result.ok).toBe(true);
    expect(chunks.join("")).toBe("来自 ACP");
  });
});

describe("ACP 权限：异步与并发", () => {
  const permissionFor = (id: string, title: string) =>
    "send({ id: '" + id + "', method: 'session/request_permission', params: { sessionId: 's-1', toolCall: { title: '" + title + "', kind: 'edit' }, options: [ { optionId: 'allow', kind: 'allow_once', name: '允许' }, { optionId: 'deny', kind: 'reject_once', name: '拒绝' } ] } });";

  it("等待用户决定的异步回调：答应后才回 selected", async () => {
    const path = fakeServer("acp-async", [
      ...handshake,
      "if (frame.method === 'session/prompt') { globalThis.promptId = frame.id; " + permissionFor("perm-a", "写文件") + " }",
      "if (frame.id === 'perm-a') {",
      "  send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: frame.result?.outcome?.optionId || 'denied' } } } });",
      "  send({ id: globalThis.promptId, result: {} });",
      "}",
    ]);
    const { run, text } = collect(path, "hi", {
      // 模拟用户 80ms 后点「允许」
      onPermission: () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 80)),
    });
    await run.done;
    expect(text()).toBe("allow");
  });

  it("回调抛错按拒绝处理，不会让会话挂住", async () => {
    const path = fakeServer("acp-throw", [
      ...handshake,
      "if (frame.method === 'session/prompt') { globalThis.promptId = frame.id; " + permissionFor("perm-b", "执行命令") + " }",
      "if (frame.id === 'perm-b') {",
      "  send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: frame.result?.outcome?.outcome || 'none' } } } });",
      "  send({ id: globalThis.promptId, result: {} });",
      "}",
    ]);
    const { run, text } = collect(path, "hi", {
      onPermission: () => {
        throw new Error("审批通道挂了");
      },
    });
    const result = await run.done;
    expect(result.ok).toBe(true);
    expect(text()).toBe("cancelled");
  });

  it("同一轮里的多个权限请求按 id 分别应答，不会串", async () => {
    const path = fakeServer("acp-multi", [
      ...handshake,
      "if (frame.method === 'session/prompt') {",
      "  globalThis.promptId = frame.id;",
      "  globalThis.answers = [];",
      "  " + permissionFor("perm-1", "第一个"),
      "  " + permissionFor("perm-2", "第二个"),
      "}",
      "if (frame.id === 'perm-1' || frame.id === 'perm-2') {",
      "  globalThis.answers.push(frame.id + '=' + (frame.result?.outcome?.optionId || frame.result?.outcome?.outcome));",
      "  if (globalThis.answers.length === 2) {",
      "    send({ method: 'session/update', params: { sessionId: 's-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: globalThis.answers.sort().join(',') } } } });",
      "    send({ id: globalThis.promptId, result: {} });",
      "  }",
      "}",
    ]);
    const decisions: Record<string, boolean> = { "perm-1": true, "perm-2": false };
    const { run, text } = collect(path, "hi", {
      onPermission: (request) => Boolean(decisions[request.id]),
    });
    await run.done;
    expect(text()).toBe("perm-1=allow,perm-2=cancelled");
  });
});
