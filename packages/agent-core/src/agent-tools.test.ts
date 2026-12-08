import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { AgentStreamEvent, BrowserAgentBridge } from "@zen/shared";

import { buildToolSet, MAX_TOOL_RESULT_CHARS } from "./agent-tools";
import type { ToolHooks } from "./agent-tools";
import type { AgentSessionConfig } from "./agent-config";
import { registerMcpRuntime } from "./mcp-runtime";
import { ResourceLock } from "./resource-lock";

/**
 * 工具集行为回归（直接驱动 tool.execute）：
 * - fs 工具在工作区内读写/编辑/列目录/搜索
 * - runTerminal 输出拼接（stdout + [stderr]）、失败退出码、超时、abort、tool_progress、servicesBridge
 * - askUser / updateTasks / webSearch / loadSkill / updateMemory 事件与结果
 * - browser.* 走 browserBridge；mcp.* 走延迟注册的 MCP 运行时
 */

type Exec = (
  input: unknown,
  options: { toolCallId: string; messages: []; abortSignal?: AbortSignal },
) => Promise<unknown>;

function execTool(
  tool: unknown,
  input: unknown,
  options: Partial<Parameters<Exec>[1]> = {},
): Promise<unknown> {
  const fn = (tool as { execute?: Exec }).execute;
  if (!fn) {
    throw new Error("tool has no execute");
  }
  return fn(input, { toolCallId: "tc-1", messages: [], ...options });
}

let workspaceRoot = "";
const events: AgentStreamEvent[] = [];
const emit = (event: AgentStreamEvent) => {
  events.push(event);
};

function config(overrides: Partial<AgentSessionConfig> = {}): AgentSessionConfig {
  return {
    sessionId: "sess-tools",
    workspaceRoot,
    protocol: "openai-chat",
    baseUrl: "http://127.0.0.1:9",
    apiKey: "k",
    model: "m",
    permissionMode: "full",
    emit,
    ...overrides,
  };
}

const noopHooks: ToolHooks = {
  waitForUserAnswer: async () => "ok",
  emitAskEvent: () => {},
  emitAskResolved: () => {},
};

function build(overrides: Partial<AgentSessionConfig> = {}, hooks: ToolHooks = noopHooks) {
  return buildToolSet(workspaceRoot, emit, "sess-tools", config(overrides), hooks);
}

beforeAll(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "zen-tools-"));
  writeFileSync(join(workspaceRoot, "readme.txt"), "hello workspace");
  mkdirSync(join(workspaceRoot, "sub"));
  writeFileSync(join(workspaceRoot, "sub", "a.txt"), "aaa");
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

afterEach(() => {
  events.length = 0;
  vi.unstubAllGlobals();
});

describe("fs 工具", () => {
  it("readFile / writeFile / editFile / listDir / searchFiles", async () => {
    const tools = build();

    await expect(execTool(tools.readFile, { path: "readme.txt" })).resolves.toBe("hello workspace");

    const written = (await execTool(tools.writeFile, {
      path: "new.txt",
      content: "content-1",
    })) as { path: string; content: string };
    expect(written.path).toContain("new.txt");
    expect(written.content).toBe("content-1");

    const edited = (await execTool(tools.editFile, {
      path: "new.txt",
      oldString: "content-1",
      newString: "content-2",
    })) as { replacements: number };
    expect(edited.replacements).toBe(1);
    await expect(execTool(tools.readFile, { path: "new.txt" })).resolves.toBe("content-2");

    const listing = (await execTool(tools.listDir, {})) as string;
    expect(listing).toContain("d sub");
    expect(listing).toContain("- new.txt");
    const subListing = (await execTool(tools.listDir, { path: "sub" })) as string;
    expect(subListing).toBe("- a.txt");

    const byName = (await execTool(tools.searchFiles, {
      query: "new.txt",
      mode: "name",
    })) as string;
    expect(byName).toContain("new.txt");
    const byContent = (await execTool(tools.searchFiles, {
      query: "content-2",
      mode: "content",
    })) as string;
    expect(byContent).toContain("new.txt:1:");
    await expect(
      execTool(tools.searchFiles, { query: "nothing-matches-xyz", mode: "content" }),
    ).resolves.toBe("no matches");
  });

  it("editFile 未命中 oldString 抛错", async () => {
    const tools = build();
    await expect(
      execTool(tools.editFile, {
        path: "readme.txt",
        oldString: "missing",
        newString: "x",
      }),
    ).rejects.toThrow(/oldString not found/);
  });

  it("配置 checkpointBridge 时写入前备份、写入后记改后副本，备份失败不阻塞写入", async () => {
    const calls: string[] = [];
    let seq = 0;
    const tools = build({
      checkpointBridge: {
        backupFile: async (relativePath) => {
          calls.push(`backup:${relativePath}`);
          return `cp-${++seq}`;
        },
        afterFile: async (relativePath, checkpointId) => {
          calls.push(`after:${relativePath}:${checkpointId}`);
        },
      },
    });
    await execTool(tools.writeFile, { path: "cp.txt", content: "v1" });
    await execTool(tools.editFile, { path: "cp.txt", oldString: "v1", newString: "v2" });
    // 每次写入：先改前备份、写完带检查点 id 记改后副本（供撤销/重套用）
    expect(calls).toEqual([
      "backup:cp.txt",
      "after:cp.txt:cp-1",
      "backup:cp.txt",
      "after:cp.txt:cp-2",
    ]);
    await expect(execTool(tools.readFile, { path: "cp.txt" })).resolves.toBe("v2");

    // editFile 未命中不产生改后副本（没有成功写入）
    await expect(
      execTool(tools.editFile, { path: "cp.txt", oldString: "missing", newString: "x" }),
    ).rejects.toThrow(/oldString not found/);
    expect(calls.filter((call) => call.startsWith("after:"))).toHaveLength(2);

    // 备份抛错：写入照常完成（afterFile 未提供时不阻塞）
    const failing = build({
      checkpointBridge: {
        backupFile: async () => {
          throw new Error("disk full");
        },
      },
    });
    await expect(
      execTool(failing.writeFile, { path: "cp-fail.txt", content: "still-written" }),
    ).resolves.toMatchObject({ content: "still-written" });
    await expect(
      execTool(failing.readFile, { path: "cp-fail.txt" }),
    ).resolves.toBe("still-written");
  });
});

describe("工具输出截断", () => {
  it("readFile 超长内容截断并带路径与检索提示", async () => {
    const tools = build();
    const big = "x".repeat(MAX_TOOL_RESULT_CHARS + 5000);
    await execTool(tools.writeFile, { path: "big.txt", content: big });

    const result = (await execTool(tools.readFile, { path: "big.txt" })) as string;
    expect(result.startsWith("x")).toBe(true);
    expect(result).toContain(
      `[文件内容已截断：原始 ${MAX_TOOL_RESULT_CHARS + 5000} 字符，仅保留前 ${MAX_TOOL_RESULT_CHARS}`,
    );
    expect(result).toContain("完整文件仍在 big.txt");
    expect(result.endsWith("可用 searchFiles content 模式按片段检索]")).toBe(true);
    // 后缀计入上限：readFile 自身截断后总长恰为上限，通用包装层不再二次截断
    expect(result.length).toBe(MAX_TOOL_RESULT_CHARS);
    expect(result).not.toContain("工具输出已截断");
  });

  it("通用工具超长 string 截断并带说明；正常长度与对象结果原样透传", async () => {
    const long = "y".repeat(MAX_TOOL_RESULT_CHARS + 100);
    const seenOptions: unknown[] = [];
    const tools = buildToolSet(workspaceRoot, emit, "sess-tools", config(), noopHooks, {
      multiAgentTools: {
        echoLong: { description: "d", inputSchema: {}, execute: async () => long },
        echoShort: { description: "d", inputSchema: {}, execute: async () => "short-ok" },
        echoObj: { description: "d", inputSchema: {}, execute: async () => ({ a: 1 }) },
        echoOpts: {
          description: "d",
          inputSchema: {},
          execute: async (_input: unknown, options: unknown) => {
            seenOptions.push(options);
            return "opts-ok";
          },
        },
      } as never,
    });

    const truncated = (await execTool(tools.echoLong, {})) as string;
    expect(truncated).toContain(
      `[工具输出已截断：原始 ${MAX_TOOL_RESULT_CHARS + 100} 字符，仅保留前 ${MAX_TOOL_RESULT_CHARS}；请缩小查询范围或分次读取获取完整信息]`,
    );
    expect(truncated.slice(0, MAX_TOOL_RESULT_CHARS)).toBe(long.slice(0, MAX_TOOL_RESULT_CHARS));

    await expect(execTool(tools.echoShort, {})).resolves.toBe("short-ok");
    await expect(execTool(tools.echoObj, {})).resolves.toEqual({ a: 1 });
    await expect(execTool(tools.echoOpts, {})).resolves.toBe("opts-ok");
    expect(seenOptions[0]).toEqual({ toolCallId: "tc-1", messages: [] });
  });
});

describe("runTerminal", () => {
  it("成功执行返回 stdout，失败拼接 [stderr] 并标记 ok=false", async () => {
    const tools = build();
    const ok = (await execTool(tools.runTerminal, { command: "echo hi" })) as {
      ok: boolean;
      output: string;
    };
    expect(ok.ok).toBe(true);
    expect(ok.output).toContain("hi");

    const failed = (await execTool(tools.runTerminal, {
      command: "printf failure >&2; exit 7",
    })) as { ok: boolean; exitCode: number; output: string };
    expect(failed.ok).toBe(false);
    expect(failed.exitCode).toBe(7);
    expect(failed.output).toContain("[stderr]");
    expect(failed.output).toContain("failure");
  });

  it("超时杀进程返回失败，abort 立即中断", async () => {
    const tools = build();
    const timedOut = (await execTool(tools.runTerminal, {
      command: "sleep 5",
      timeoutMs: 50,
    })) as { ok: boolean };
    expect(timedOut.ok).toBe(false);

    const controller = new AbortController();
    const running = execTool(
      tools.runTerminal,
      { command: "sleep 5" },
      { abortSignal: controller.signal },
    );
    setTimeout(() => controller.abort(), 30);
    const aborted = (await running) as { ok: boolean; output: string };
    expect(aborted.ok).toBe(false);
    expect(aborted.output).toBe("已中断（暂停或取消）");
  });

  it("推送 tool_progress 并登记 servicesBridge", async () => {
    const tracked: Array<{ pid: number }> = [];
    const settled: number[] = [];
    const tools = build({
      servicesBridge: {
        track: (request) => tracked.push({ pid: request.pid }),
        settle: (pid) => settled.push(pid),
      },
    });

    const result = (await execTool(tools.runTerminal, { command: "echo progress" })) as {
      ok: boolean;
    };
    expect(result.ok).toBe(true);
    const progress = events.find((event) => event.type === "tool_progress");
    expect(progress).toBeTruthy();
    expect(tracked).toHaveLength(1);
    expect(settled).toEqual(tracked.map((item) => item.pid));
  });
});

describe("runTerminal 卡死回归（孙进程持有 stdio 管道）", () => {
  // close 事件要等 stdio 管道的所有持有者（含孙进程）关闭；孙进程存活时工具必须仍能结算，
  // 否则 exclusive 锁不释放，整个会话停在「运行中」（用户报障：执行终端一直运行中、没有下文）
  const raceWith = async (promise: Promise<unknown>, ms: number, label: string) => {
    let timer: NodeJS.Timeout | undefined;
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}：工具未在时限内结算（疑似挂死）`)), ms);
    });
    try {
      return await Promise.race([promise, guard]);
    } finally {
      clearTimeout(timer);
    }
  };

  it("shell 退出但后台孙进程持有管道：收尾窗口后结算，不再无限等待", async () => {
    const tools = build();
    const result = (await raceWith(
      execTool(tools.runTerminal, { command: "echo hello; sleep 120 &", timeoutMs: 120_000 }),
      8000,
      "daemon-shell-exit",
    )) as { ok: boolean; output: string };
    expect(result.ok).toBe(true);
    expect(result.output).toContain("hello");
  });

  it("超时杀 shell 后孙进程仍持管道：超时即结算，不再挂死", async () => {
    const tools = build();
    const result = (await raceWith(
      execTool(tools.runTerminal, { command: "echo start && sleep 120", timeoutMs: 1200 }),
      6000,
      "timeout-orphan",
    )) as { ok: boolean; output: string };
    expect(result.ok).toBe(false);
    expect(result.output).toContain("start");
  });
});

describe("runTerminal 环境准备超时 + 等锁可见性", () => {
  type TerminalResult = { ok: boolean; exitCode: number; output: string };
  const progressEvents = () =>
    events.filter(
      (event): event is Extract<AgentStreamEvent, { type: "tool_progress" }> =>
        event.type === "tool_progress",
    );

  it("shell 环境快照永不 resolve：120s deadline 结算为 timeout:env_prepare，不挂死", async () => {
    // 计时器只在 spawn 之后才装时，这里的快照挂住会让工具永久「运行中」
    const tools = buildToolSet(workspaceRoot, emit, "sess-tools", config(), noopHooks, {
      shellEnv: () => new Promise(() => {}),
    });
    vi.useFakeTimers();
    try {
      let settled = false;
      const pending = (
        execTool(tools.runTerminal, { command: "echo hi" }) as Promise<TerminalResult>
      ).then((result) => {
        settled = true;
        return result;
      });

      await vi.advanceTimersByTimeAsync(119_000);
      // 默认上限仍是 120s，没有被缩短
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);

      const result = await pending;
      expect(result.ok).toBe(false);
      expect(result.exitCode).toBe(-1);
      expect(result.output).toContain("timeout:env_prepare");
    } finally {
      vi.useRealTimers();
    }
  });

  it("等终端锁时透出 waiting-lock:terminal，拿到锁后该字段消失", async () => {
    const lock = new ResourceLock();
    let releaseHolder!: () => void;
    const holder = lock.run("other-agent", "terminal", async () => {
      await new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
      return "held";
    });
    // 让持锁任务真正拿到锁（run 的 holder 在第一个 microtask 后才落定）
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lock.currentHolder).toBe("other-agent");
    const tools = buildToolSet(workspaceRoot, emit, "sess-tools", config(), noopHooks, {
      resourceLock: lock,
      ownerLabel: "agent",
    });

    const running = execTool(tools.runTerminal, { command: "echo locked" }) as Promise<TerminalResult>;
    await new Promise((resolve) => setTimeout(resolve, 30));

    const waiting = progressEvents()[0];
    expect(waiting?.event.message).toBe("waiting-lock:terminal");
    expect(waiting?.event.waitingLock).toBe("terminal");
    expect(waiting?.event.toolCallId).toBe("tc-1");

    releaseHolder();
    const result = await running;
    await holder;
    expect(result.ok).toBe(true);
    expect(result.output).toContain("locked");

    // 拿到锁后补一条不带 waitingLock 的进度：界面据此把「排队」改回「在跑」
    const cleared = progressEvents().find((event) => !event.event.waitingLock);
    expect(cleared?.event.message).toBe("运行中");
  });
});

describe("askUser / updateTasks / webSearch / loadSkill / updateMemory", () => {
  it("askUser 挂起等待并回发 ask_resolved", async () => {
    const asked: string[] = [];
    const resolved: string[] = [];
    const hooks: ToolHooks = {
      waitForUserAnswer: async () => "用户答复",
      // 与 AgentSession 的接线一致：ask 事件经 emit 上抛 UI
      emitAskEvent: (question) => {
        asked.push(question.question);
        emit({ type: "ask_user", sessionId: "sess-tools", question });
      },
      emitAskResolved: (askId, toolCallId, answer) => resolved.push(`${askId}:${answer}`),
    };
    const tools = build({}, hooks);

    const result = (await execTool(tools.askUser, {
      question: "选哪个？",
      options: [
        { label: "A", priority: "strong" },
        { label: "B", priority: "recommended" },
        { label: "C", priority: "neutral" },
        { label: "D", priority: "avoid" },
        { label: "E" },
        { label: "F" },
        { label: "G" },
      ],
      multiSelect: true,
      allowFreeText: false,
    })) as { answer: string; picked: Array<{ label: string; priority?: string }> };

    expect(result.answer).toBe("用户答复");
    // 选项等级随事件展示；回答命中选项时不回带等级（自由输入视为未命中）
    expect(result.picked).toEqual([]);
    expect(asked).toEqual(["选哪个？"]);
    expect(resolved[0]).toContain(":用户答复");
    const askEvent = events.find((event) => event.type === "ask_user");
    expect(askEvent).toBeTruthy();
    if (askEvent?.type === "ask_user") {
      // 超过 6 个的预设选项被裁剪
      expect(askEvent.question.options).toHaveLength(6);
      expect(askEvent.question.multiSelect).toBe(true);
      expect(askEvent.question.allowFreeText).toBe(false);
      expect(askEvent.question.options[0]).toEqual({ label: "A", priority: "strong" });
      // 缺省等级按 neutral 兜底
      expect(askEvent.question.options[4]).toEqual({ label: "E", priority: "neutral" });
    }
  });

  it("updateTasks 用 version 哨兵表达开新版/更新当前版", async () => {
    const tools = build();
    await execTool(tools.updateTasks, {
      startNew: true,
      tasks: [{ id: "t1", label: "a", done: false }],
    });
    await execTool(tools.updateTasks, {
      tasks: [{ id: "t1", label: "a", done: true }],
    });

    const updates = events.filter((event) => event.type === "tasks_updated");
    expect(updates.map((event) => (event.type === "tasks_updated" ? event.version : null))).toEqual([
      -1, 0,
    ]);
  });

  it("webSearch 发出 reference_found 并返回结果", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        text: async () =>
          '<li class="b_algo"><h2><a target="_blank" href="https://ref.test/1">Ref One</a></h2></li>',
      })),
    );
    const tools = build();

    const result = (await execTool(tools.webSearch, { query: "ref" })) as {
      results: Array<{ title: string; url: string }>;
    };
    expect(result.results).toEqual([{ title: "Ref One", url: "https://ref.test/1" }]);
    const found = events.find((event) => event.type === "reference_found");
    expect(found).toBeTruthy();
    if (found?.type === "reference_found") {
      expect(found.reference.source).toBe("web");
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, text: async () => "<html></html>" })),
    );
    await expect(execTool(tools.webSearch, { query: "none" })).resolves.toEqual({
      query: "none",
      provider: "bing",
      results: [],
      note: "no results",
    });
  });

  it("loadSkill 读取技能全文，未找到抛错", async () => {
    const skillRoot = mkdtempSync(join(tmpdir(), "zen-skills-"));
    const skillDir = join(skillRoot, "demo-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: demo\ndescription: demo skill\n---\n\n技能正文",
    );
    const tools = build({ skillExtraPaths: [skillRoot] });

    try {
      await expect(execTool(tools.loadSkill, { skillId: skillDir })).resolves.toEqual({
        name: "demo",
        body: "技能正文",
      });
      await expect(execTool(tools.loadSkill, { skillId: "no-such-skill-xyz" })).rejects.toThrow(
        /skill not found or not allowed/,
      );
    } finally {
      rmSync(skillRoot, { recursive: true, force: true });
    }
  });

  it("updateMemory 落盘成功返回 ok，失败抛错", async () => {
    const notes: string[] = [];
    const okTools = build({
      memoryBridge: {
        appendNote: async (scope, text) => {
          notes.push(`${scope}:${text}`);
          return { ok: true };
        },
      },
    });
    await expect(
      execTool(okTools.updateMemory, { scope: "device", text: "记住这个" }),
    ).resolves.toEqual({ ok: true });
    expect(notes).toEqual(["device:记住这个"]);

    const failTools = build({
      memoryBridge: { appendNote: async () => ({ ok: false, error: "磁盘只读" }) },
    });
    await expect(
      execTool(failTools.updateMemory, { scope: "user", text: "x" }),
    ).rejects.toThrow("磁盘只读");
  });
});

describe("browser / mcp 工具桥接", () => {
  it("browser.* 走 browserBridge，独占类经资源锁", async () => {
    const calls: string[] = [];
    const bridge: BrowserAgentBridge = {
      status: async () => {
        calls.push("status");
        return { url: "https://x.test", title: "t" } as never;
      },
      ensureRunning: async () => ({}) as never,
      open: async (url) => {
        calls.push(`open:${url}`);
        return { ok: true, url, title: "t" };
      },
      snapshot: async () => ({
        url: "https://x.test",
        title: "Page",
        text: "body text",
        links: [{ text: "L", href: "https://x.test/l" }],
        a11y: null,
        outline: "main",
      }),
      extract: async () => ({
        url: "https://x.test",
        title: "Page",
        text: "body text",
        links: [],
        inputs: [
          { selector: "#i", tag: "input", type: "text", name: "n", placeholder: "p", label: "" },
        ],
        buttons: [{ selector: "#b", text: "Go", disabled: false }],
      }),
      click: async (selector) => {
        calls.push(`click:${selector}`);
        return { ok: true };
      },
      type: async (selector, text) => {
        calls.push(`type:${selector}:${text}`);
        return { ok: true };
      },
      console: async () => ({ entries: [{ level: "error", text: "boom", url: "u", line: 3, ts: 1 }] }),
      performance: async () => ({ metrics: { Nodes: 5 } }),
      screenshot: async () => ({ ok: true, path: "/tmp/shot.png" }),
      evaluate: async (expression) => ({ ok: true, value: expression }),
    };
    const tools = build({ browserBridge: bridge });

    expect(await execTool(tools.browserStatus, {})).toMatchObject({ url: "https://x.test" });
    await execTool(tools.browserOpen, { url: "https://open.test" });
    expect(await execTool(tools.browserSnapshot, {})).toContain("body text");
    expect(await execTool(tools.browserExtract, {})).toContain("#b :: Go");
    await execTool(tools.browserClick, { selector: "#b" });
    await execTool(tools.browserType, { selector: "#i", text: "hi", submit: true });
    expect(await execTool(tools.browserConsole, { limit: 5 })).toContain("[error] boom");
    expect(await execTool(tools.browserPerformance, {})).toContain("Nodes=5");
    expect(await execTool(tools.browserScreenshot, {})).toEqual({
      ok: true,
      path: "/tmp/shot.png",
    });
    expect(await execTool(tools.browserEvaluate, { expression: "1+1" })).toEqual({
      ok: true,
      value: "1+1",
    });
    expect(calls).toEqual([
      "status",
      "open:https://open.test",
      "click:#b",
      "type:#i:hi",
    ]);
  });

  it("未注入 browserBridge 时没有 browser.* 工具", () => {
    const tools = build();
    expect(tools.browserStatus).toBeUndefined();
    expect(tools.browserOpen).toBeUndefined();
  });

  it("mcp__<server>__<tool> 延迟调用 MCP 运行时，失败抛错", async () => {
    registerMcpRuntime(async () => ({
      callMcpTool: async (serverName, toolName) =>
        serverName === "lark" && toolName === "ok"
          ? { ok: true, text: "mcp-done" }
          : { ok: false, text: "", error: "mcp 失败" },
    }));
    const tools = build({
      mcpTools: [
        { serverName: "lark", name: "ok", inputSchema: { type: "object", properties: {} } },
        { serverName: "lark", name: "bad", inputSchema: { type: "object", properties: {} } },
      ],
    });

    expect(tools["mcp__lark__ok"]).toBeTruthy();
    await expect(execTool(tools["mcp__lark__ok"], { a: 1 })).resolves.toBe("mcp-done");
    await expect(execTool(tools["mcp__lark__bad"], {})).rejects.toThrow("mcp 失败");
  });

  it("MCP 工具把 abortSignal 传给运行时；取消结果按失败抛出", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    registerMcpRuntime(async () => ({
      callMcpTool: async (_serverName, _toolName, _args, signal) => {
        seen.push(signal);
        return signal?.aborted
          ? { ok: false, text: "", error: "MCP tools/call 已取消" }
          : { ok: true, text: "mcp-done" };
      },
    }));
    const tools = build({
      mcpTools: [{ serverName: "lark", name: "ok", inputSchema: { type: "object", properties: {} } }],
    });

    const abort = new AbortController();
    await expect(
      execTool(tools["mcp__lark__ok"], {}, { abortSignal: abort.signal }),
    ).resolves.toBe("mcp-done");
    expect(seen[0]).toBe(abort.signal);

    abort.abort();
    await expect(
      execTool(tools["mcp__lark__ok"], {}, { abortSignal: abort.signal }),
    ).rejects.toThrow("MCP tools/call 已取消");

    // 不带取消信号的调用方不受影响
    await expect(execTool(tools["mcp__lark__ok"], {})).resolves.toBe("mcp-done");
    expect(seen[2]).toBeUndefined();
  });

  it("MCP App 长文本按工具上限截断，短文本和 HTML 保持原样", async () => {
    const html = "<main>app</main>";
    const long = "x".repeat(MAX_TOOL_RESULT_CHARS + 42);
    registerMcpRuntime(async () => ({
      callMcpTool: async (_serverName, toolName) => ({
        ok: true,
        text: toolName === "long" ? long : "short-ok",
        html,
      }),
    }));
    const tools = build({
      mcpTools: ["long", "short"].map((name) => ({
        serverName: "app",
        name,
        inputSchema: { type: "object", properties: {} },
      })),
    });

    const truncated = (await execTool(tools["mcp__app__long"], {})) as {
      output: string;
      html: string;
    };
    expect(truncated.output.slice(0, MAX_TOOL_RESULT_CHARS)).toBe(long.slice(0, MAX_TOOL_RESULT_CHARS));
    expect(truncated.output).toContain(
      `[工具输出已截断：原始 ${long.length} 字符，仅保留前 ${MAX_TOOL_RESULT_CHARS}`,
    );
    expect(truncated.html).toBe(html);
    await expect(execTool(tools["mcp__app__short"], {})).resolves.toEqual({
      output: "short-ok",
      html,
    });
  });

  it("multiAgentTools 并入工具集", () => {
    const lock = new ResourceLock();
    const tools = buildToolSet(
      workspaceRoot,
      emit,
      "sess-tools",
      config(),
      noopHooks,
      {
        resourceLock: lock,
        ownerLabel: "agent-1",
        multiAgentTools: {
          spawnAgent: { description: "d", inputSchema: {}, execute: async () => "spawned" },
        } as never,
      },
    );
    expect(tools.spawnAgent).toBeTruthy();
  });
});
