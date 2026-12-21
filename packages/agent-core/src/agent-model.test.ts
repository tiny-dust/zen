import { InvalidToolInputError, NoSuchToolError, streamText, tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  buildProviderOptions,
  buildToolCallRepair,
  cleanToolInputText,
  createLanguageModel,
  normalizeToolName,
  supportsAdaptiveThinking,
  truncateOutput,
} from "./agent-model";

import type { AgentSessionConfig } from "./agent-config";

/**
 * 模型构造与推理参数：
 * - buildProviderOptions 按 protocol 分支（anthropic / openai-responses / compatible）
 * - anthropic 分支按模型代际区分：adaptive 族下发 adaptive+effort，旧 Claude 不下发 thinking
 * - effort=off 或缺省返回空对象（openai 系）；anthropic adaptive 族保持 adaptive 但不带 effort
 * - createLanguageModel 的 baseUrl 自动补 /v1（已带版本段则不动）
 */

function config(overrides: Partial<AgentSessionConfig> = {}): AgentSessionConfig {
  return {
    sessionId: "s",
    workspaceRoot: "/tmp/w",
    protocol: "openai-chat",
    baseUrl: "http://127.0.0.1:1234",
    apiKey: "k",
    model: "m",
    permissionMode: "full",
    emit: () => {},
    ...overrides,
  };
}

describe("supportsAdaptiveThinking", () => {
  it("adaptive 族：fable / opus-5 / sonnet-5 / 4.6+ 与带组织前缀的 ID", () => {
    for (const id of [
      "claude-fable-5",
      "claude-fable-5-1",
      "C3KFV3DW/claude-fable-5",
      "claude-opus-5",
      "claude-opus-4-8",
      "claude-sonnet-5",
      "claude-sonnet-4-6",
      "claude-eclipse-9", // 目录未收录的新 Claude 按 SDK 惯例视为 adaptive
    ]) {
      expect(supportsAdaptiveThinking(id)).toBe(true);
    }
  });

  it("旧 Claude：enabled/budget_tokens 时代的模型与未知非 Claude", () => {
    for (const id of [
      "claude-haiku-4-5",
      "claude-sonnet-4-5",
      "claude-opus-4-5",
      "claude-opus-4-1",
      "claude-sonnet-4-20250514",
      "claude-opus-4",
      "claude-3-5-sonnet",
      "claude-3-haiku",
      "fable-5",
      "gpt-6.1-sol",
    ]) {
      expect(supportsAdaptiveThinking(id)).toBe(false);
    }
  });
});

describe("buildProviderOptions", () => {
  it("缺省或 off 不下发推理参数（openai 系）", () => {
    expect(buildProviderOptions(config())).toEqual({});
    expect(buildProviderOptions(config({ reasoningEffort: "off" }))).toEqual({});
  });

  it("按 protocol 分支下发推理参数（openai 系）", () => {
    expect(
      buildProviderOptions(config({ protocol: "openai-responses", reasoningEffort: "low" })),
    ).toEqual({ openai: { promptCacheKey: "s", reasoningEffort: "low" } });
    expect(
      buildProviderOptions(config({ protocol: "openai-chat", reasoningEffort: "medium" })),
    ).toEqual({ zenProvider: { reasoningEffort: "medium" } });
  });

  it("ChatGPT 方案的 Responses 请求关闭存储并使用 developer 指令", () => {
    expect(buildProviderOptions(config({
      protocol: "openai-responses",
      chatgptPlan: true,
      reasoningEffort: "high",
    }))).toEqual({
      openai: { store: false, systemMessageMode: "developer", reasoningEffort: "high" },
    });
  });

  it("anthropic adaptive 族：推理模型下发 adaptive + summarized + effort + 缓存断点", () => {
    expect(
      buildProviderOptions(
        config({
          protocol: "anthropic-messages",
          model: "claude-fable-5",
          reasoning: true,
          reasoningEffort: "high",
        }),
      ),
    ).toEqual({
      anthropic: {
        thinking: { type: "adaptive", display: "summarized" },
        effort: "high",
        cacheControl: { type: "ephemeral" },
      },
    });
  });

  it("anthropic adaptive 族：minimal 映射 low；sonnet-4-6 的 xhigh 映射 max", () => {
    expect(
      buildProviderOptions(
        config({
          protocol: "anthropic-messages",
          model: "claude-fable-5",
          reasoning: true,
          reasoningEffort: "minimal",
        }),
      ),
    ).toEqual({
      anthropic: {
        thinking: { type: "adaptive", display: "summarized" },
        effort: "low",
        cacheControl: { type: "ephemeral" },
      },
    });
    expect(
      buildProviderOptions(
        config({
          protocol: "anthropic-messages",
          model: "claude-sonnet-4-6",
          reasoning: true,
          reasoningEffort: "xhigh",
        }),
      ),
    ).toEqual({
      anthropic: {
        thinking: { type: "adaptive", display: "summarized" },
        effort: "max",
        cacheControl: { type: "ephemeral" },
      },
    });
  });

  it("anthropic adaptive 族：未选档位保持 adaptive（服务端默认强度），非推理模型不下发", () => {
    expect(
      buildProviderOptions(
        config({ protocol: "anthropic-messages", model: "claude-fable-5", reasoning: true }),
      ),
    ).toEqual({
      anthropic: { thinking: { type: "adaptive", display: "summarized" }, cacheControl: { type: "ephemeral" } },
    });
    expect(
      buildProviderOptions(
        config({
          protocol: "anthropic-messages",
          model: "claude-fable-5",
          reasoning: true,
          reasoningEffort: "off",
        }),
      ),
    ).toEqual({
      anthropic: { thinking: { type: "adaptive", display: "summarized" }, cacheControl: { type: "ephemeral" } },
    });
    // 模型被标记为非推理（如手动关闭 reasoning 能力）：不下发 thinking，只留缓存断点
    expect(
      buildProviderOptions(
        config({ protocol: "anthropic-messages", model: "claude-fable-5", reasoningEffort: "high" }),
      ),
    ).toEqual({ anthropic: { cacheControl: { type: "ephemeral" } } });
  });

  it("anthropic 旧 Claude：无论档位都不下发 thinking（enabled 族交给服务端默认）", () => {
    expect(
      buildProviderOptions(
        config({
          protocol: "anthropic-messages",
          model: "claude-haiku-4-5",
          reasoning: true,
          reasoningEffort: "high",
        }),
      ),
    ).toEqual({ anthropic: { cacheControl: { type: "ephemeral" } } });
    expect(
      buildProviderOptions(
        config({
          protocol: "anthropic-messages",
          model: "claude-sonnet-4-5",
          reasoning: true,
          reasoningEffort: "medium",
        }),
      ),
    ).toEqual({ anthropic: { cacheControl: { type: "ephemeral" } } });
  });
});

describe("createLanguageModel", () => {
  it("baseUrl 自动补 /v1，已带版本段保持原样", () => {
    const a = createLanguageModel(config({ baseUrl: "http://host:1/v1/", model: "m" }));
    const b = createLanguageModel(config({ baseUrl: "http://host:1", model: "m" }));
    const c = createLanguageModel(
      config({ protocol: "anthropic-messages", baseUrl: "http://host:2/v2", model: "m" }),
    );
    const d = createLanguageModel(
      config({ protocol: "openai-responses", baseUrl: "http://host:3", model: "m" }),
    );
    for (const model of [a, b, c, d]) {
      expect(model).toBeTruthy();
      expect(typeof (model as { modelId?: string }).modelId).toBe("string");
    }
  });

  it.each([
    ["普通供应商", "https://example.test/v1", false, "a", null],
    ["其他 ChatGPT 端点", "https://api.openai.com/v1", true, "a", null],
    ["仿冒路径", "https://example.test/backend-api/codex", true, "a", null],
    ["非账号模式", "https://chatgpt.com/backend-api/codex", false, "a", null],
    ["Codex 主会话", "https://chatgpt.com/backend-api/codex", true, "a", "a"],
    ["Codex 另一主会话", "https://chatgpt.com/backend-api/codex", true, "b", "b"],
    ["Codex 子会话", "https://chatgpt.com/backend-api/codex/", true, "a::child", "a::child"],
    ["异常会话 ID", "https://chatgpt.com/backend-api/codex", true, "a\r\ninvalid", null],
  ] as const)("Responses 通过注入的 fetch 发送，仅 Codex 账号携带会话头：%s", async (
    _name, baseUrl, chatgptPlan, sessionId, expectedThread,
  ) => {
    const event = (type: string, payload: Record<string, unknown>) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
    const sse = [
      event("response.created", { response: { id: "resp_test", created_at: 0, model: "m", status: "in_progress" } }),
      event("response.output_item.added", {
        output_index: 0,
        item: { type: "message", id: "msg_test", status: "in_progress", role: "assistant", content: [] },
      }),
      event("response.output_text.delta", { item_id: "msg_test", output_index: 0, delta: "ok" }),
      event("response.output_text.done", { item_id: "msg_test", output_index: 0, text: "ok" }),
      event("response.output_item.done", {
        output_index: 0,
        item: { type: "message", id: "msg_test", status: "completed", role: "assistant" },
      }),
      event("response.completed", {
        response: { id: "resp_test", created_at: 0, model: "m", status: "completed", output: [] },
      }),
    ].join("");
    const modelFetch = vi.fn<typeof globalThis.fetch>(async () =>
      new Response(sse, { headers: { "content-type": "text/event-stream" } }),
    );
    const authHeaders = { "ChatGPT-Account-ID": "test-account" };
    const route = "a1".repeat(32);
    for (const codexCacheSessionId of [undefined, route]) {
      const model = createLanguageModel(config({
        protocol: "openai-responses", baseUrl, chatgptPlan, sessionId, authHeaders, modelFetch,
        codexCacheSessionId,
      }));
      for (const prompt of ["ping", "pong"]) {
        expect(await streamText({ model, prompt }).text).toBe("ok");
      }
      expect(modelFetch).toHaveBeenCalledTimes(2);
      for (const [url, init] of modelFetch.mock.calls) {
        expect(url).toBe(`${baseUrl.replace(/\/$/, "")}/responses`);
        const headers = new Headers(init?.headers);
        expect(headers.get("thread-id")).toBe(expectedThread);
        const shared = expectedThread === "a" || expectedThread === "b";
        expect(headers.get("session-id")).toBe(shared && codexCacheSessionId ? route : expectedThread);
        expect(headers.get("chatgpt-account-id")).toBe("test-account");
      }
      modelFetch.mockClear();
    }
    expect(authHeaders).toEqual({ "ChatGPT-Account-ID": "test-account" });
  });
});

describe("truncateOutput", () => {
  it("超限截断并标注，未超限原样返回", () => {
    expect(truncateOutput("abc")).toBe("abc");
    expect(truncateOutput("abcde", 3)).toBe("abc\n…[输出截断]");
  });
});

// ---------- 工具调用修复（GPT 系模型） ----------

const repairTools = {
  runTerminal: tool({
    description: "shell",
    inputSchema: z.object({ command: z.string() }),
    execute: async () => "",
  }),
};

describe("normalizeToolName", () => {
  it("snake/kebab/大小写变形唯一命中改回真实工具名", () => {
    expect(normalizeToolName("run_terminal", repairTools)).toBe("runTerminal");
    expect(normalizeToolName("RUNTERMINAL", repairTools)).toBe("runTerminal");
    expect(normalizeToolName("run-terminal", repairTools)).toBe("runTerminal");
  });

  it("未知名与归一化歧义返回 null", () => {
    expect(normalizeToolName("nonexistent_tool", repairTools)).toBeNull();
    const ambiguous = {
      ...repairTools,
      run_terminal: tool({
        description: "x",
        inputSchema: z.object({}),
        execute: async () => "",
      }),
    };
    expect(normalizeToolName("runTerminal", ambiguous)).toBeNull();
  });
});

describe("cleanToolInputText", () => {
  it("剥 markdown 代码围栏", () => {
    expect(cleanToolInputText('```json\n{"command":"ls"}\n```')).toBe('{"command":"ls"}');
  });

  it("提取 JSON 主体并去掉尾逗号", () => {
    expect(cleanToolInputText('这是入参 {"command":"ls",} 完毕')).toBe('{"command":"ls"}');
  });

  it("已是合法 JSON 时保持不变", () => {
    expect(cleanToolInputText('{"command":"ls"}')).toBe('{"command":"ls"}');
  });
});

describe("buildToolCallRepair", () => {
  const repair = buildToolCallRepair(createLanguageModel(config()));
  const base = {
    tools: repairTools,
    inputSchema: async () => ({ type: "object" as const }),
    instructions: undefined,
    system: undefined,
    messages: [],
  };

  it("NoSuchTool：工具名变形归一化修复", async () => {
    const result = await repair({
      ...base,
      toolCall: { type: "tool-call", toolCallId: "c1", toolName: "run_terminal", input: "{}" },
      error: new NoSuchToolError({ toolName: "run_terminal" }),
    });
    expect(result).not.toBeNull();
    expect(result?.toolName).toBe("runTerminal");
  });

  it("InvalidToolInput：围栏 JSON 清理后本地校验通过即修复", async () => {
    const result = await repair({
      ...base,
      toolCall: {
        type: "tool-call",
        toolCallId: "c2",
        toolName: "runTerminal",
        input: '```json\n{"command":"ls"}\n```',
      },
      error: new InvalidToolInputError({
        toolName: "runTerminal",
        toolInput: '```json\n{"command":"ls"}\n```',
        cause: new Error("invalid"),
      }),
    });
    expect(result).not.toBeNull();
    expect(result?.input).toBe('{"command":"ls"}');
  });

  it("未知工具名返回 null（修复器不抛异常、不瞎猜）", async () => {
    const unknown = await repair({
      ...base,
      toolCall: { type: "tool-call", toolCallId: "c3", toolName: "run_terminal", input: "{}" },
      error: new NoSuchToolError({ toolName: "totally_unknown" }),
    });
    expect(unknown).toBeNull();
  });

  // 第 3 层：入参字段名写错，本地清理救不回，走同模型结构化重写
  const needsModelRewrite = {
    ...base,
    toolCall: {
      type: "tool-call" as const,
      toolCallId: "c4",
      toolName: "runTerminal",
      input: '{"cmd":"ls"}',
    },
    error: new InvalidToolInputError({
      toolName: "runTerminal",
      toolInput: '{"cmd":"ls"}',
      cause: new Error("invalid"),
    }),
  };

  function mockRewriteResponse() {
    return vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "chatcmpl-repair",
          object: "chat.completion",
          created: 0,
          model: "m",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: '{"command":"ls"}' },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  }

  it("模型重写成功：真实用量回调恰好一次；前两层零成本不回调", async () => {
    const onUsage = vi.fn();
    const metered = buildToolCallRepair(createLanguageModel(config()), undefined, onUsage);
    const fetchSpy = mockRewriteResponse();
    try {
      // 第 1 层（工具名归一化）与第 2 层（本地清理）都不发请求
      await metered({
        ...base,
        toolCall: { type: "tool-call", toolCallId: "c1", toolName: "run_terminal", input: "{}" },
        error: new NoSuchToolError({ toolName: "run_terminal" }),
      });
      await metered({
        ...base,
        toolCall: {
          type: "tool-call",
          toolCallId: "c2",
          toolName: "runTerminal",
          input: '```json\n{"command":"ls"}\n```',
        },
        error: new InvalidToolInputError({
          toolName: "runTerminal",
          toolInput: '```json\n{"command":"ls"}\n```',
          cause: new Error("invalid"),
        }),
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(onUsage).not.toHaveBeenCalled();

      const result = await metered(needsModelRewrite);
      expect(result?.input).toBe('{"command":"ls"}');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(onUsage).toHaveBeenCalledTimes(1);
      expect(onUsage).toHaveBeenCalledWith({ inputTokens: 12, outputTokens: 5 });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("用量回调抛错不影响已成功的修复", async () => {
    const throwing = buildToolCallRepair(createLanguageModel(config()), undefined, () => {
      throw new Error("计量失败");
    });
    const fetchSpy = mockRewriteResponse();
    try {
      const result = await throwing(needsModelRewrite);
      expect(result?.input).toBe('{"command":"ls"}');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
