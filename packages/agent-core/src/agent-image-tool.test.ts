import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ModelMessage, Tool } from "ai";
import type { AgentStreamEvent, ProviderProtocol } from "@vela/shared";

import { buildToolSet } from "./agent-tools";
import type { ToolHooks } from "./agent-tools";
import { protocolCarriesToolImages } from "./agent-image-tool";
import type { AgentSessionConfig } from "./agent-config";

/**
 * viewImage：工具结果里的图片能否真正进到模型请求。
 * - 注册条件：只有 anthropic-messages / openai-responses 注册（openai-chat 的工具结果只能是字符串）；
 * - 输出映射：execute 只回元数据，toModelOutput 才读字节并转成 content part；
 * - 协议落地：直接驱动三家 provider 的 doStream，断言真实请求体里的图片块。
 */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const PNG_BASE64 = PNG.toString("base64");

let workspaceRoot = "";

const events: AgentStreamEvent[] = [];
const noopHooks: ToolHooks = {
  waitForUserAnswer: async () => "ok",
  emitAskEvent: () => {},
  emitAskResolved: () => {},
};

function config(overrides: Partial<AgentSessionConfig> = {}): AgentSessionConfig {
  return {
    sessionId: "sess-image",
    workspaceRoot,
    protocol: "anthropic-messages",
    baseUrl: "http://127.0.0.1:9",
    apiKey: "k",
    model: "claude-sonnet-4-5",
    permissionMode: "full",
    multiAgent: false,
    emit: (event) => events.push(event),
    ...overrides,
  };
}

type Exec = (
  input: unknown,
  options: { toolCallId: string; messages: [] },
) => Promise<unknown>;

type ModelOutputFn = (options: {
  toolCallId: string;
  input: unknown;
  output: unknown;
}) => Promise<unknown>;

function toolOf(protocol: ProviderProtocol): Tool | undefined {
  const set = buildToolSet(workspaceRoot, config().emit, "sess-image", config({ protocol }), noopHooks);
  return set.viewImage as Tool | undefined;
}

beforeAll(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "zen-view-image-"));
  writeFileSync(join(workspaceRoot, "shot.png"), PNG);
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("viewImage 注册条件", () => {
  it("只有能承载工具结果图片的协议才注册", () => {
    expect(protocolCarriesToolImages("anthropic-messages")).toBe(true);
    expect(protocolCarriesToolImages("openai-responses")).toBe(true);
    // openai-chat：工具结果被 JSON.stringify 成字符串，图片只会变成 base64 文本
    expect(protocolCarriesToolImages("openai-chat")).toBe(false);

    expect(toolOf("anthropic-messages")).toBeDefined();
    expect(toolOf("openai-responses")).toBeDefined();
    expect(toolOf("openai-chat")).toBeUndefined();
  });
});

describe("viewImage 输出映射", () => {
  it("execute 只回元数据（不含 base64），toModelOutput 转成 text + image content part", async () => {
    const tool = toolOf("anthropic-messages");
    const execute = (tool as unknown as { execute: Exec }).execute;
    const toModelOutput = (tool as unknown as { toModelOutput: ModelOutputFn }).toModelOutput;

    const output = await execute({ path: "shot.png" }, { toolCallId: "tc-1", messages: [] });
    expect(output).toMatchObject({
      path: "shot.png",
      mediaType: "image/png",
      bytes: PNG.length,
    });
    // base64 不进 UI 事件/落库，只在发给模型时才读
    expect(JSON.stringify(output)).not.toContain(PNG_BASE64);

    const mapped = (await toModelOutput({ toolCallId: "tc-1", input: {}, output })) as {
      type: string;
      value: Array<Record<string, unknown>>;
    };
    expect(mapped.type).toBe("content");
    expect(mapped.value[0]?.type).toBe("text");
    expect(String(mapped.value[0]?.text)).toContain("已附上图片：shot.png");
    expect(mapped.value[1]).toEqual({
      type: "file",
      mediaType: "image/png",
      data: { type: "data", data: PNG_BASE64 },
    });
  });

  it("路径白名单/大小/类型失败码透出给模型", async () => {
    const tool = toolOf("anthropic-messages");
    const execute = (tool as unknown as { execute: Exec }).execute;
    await expect(execute({ path: "/etc/hosts.png" }, { toolCallId: "tc-2", messages: [] }))
      .rejects.toThrow(/not_allowed_path|unsupported_type/);
  });
});

/** 抓 provider 真实请求体：doStream 不消费响应流，只关心发出的 prompt */
function captureFetch(): { fetch: typeof globalThis.fetch; bodies: string[] } {
  const bodies: string[] = [];
  const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    bodies.push(String(init?.body ?? ""));
    return new Response("data: [DONE]\n\n", {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
  return { fetch: fetchImpl as typeof globalThis.fetch, bodies };
}

/** 一条 tool 消息：output 用 viewImage 的 toModelOutput 结果（content + image） */
function promptWithImage(): ModelMessage[] {
  return [
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "tc-1", toolName: "viewImage", input: {} }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "tc-1",
          toolName: "viewImage",
          output: {
            type: "content",
            value: [
              { type: "text", text: "已附上图片：shot.png" },
              {
                type: "file",
                mediaType: "image/png",
                data: { type: "data", data: PNG_BASE64 },
              },
            ],
          },
        },
      ],
    },
  ];
}

/** 低层 LanguageModelV4Prompt 比 ModelMessage 窄（user content 不接受字符串），运行时结构一致 */
function lowLevelPrompt(): never {
  return promptWithImage() as never;
}

describe("协议层落地", () => {
  it("anthropic-messages：tool_result 里出现 image 块", async () => {
    const { fetch, bodies } = captureFetch();
    const provider = createAnthropic({
      apiKey: "k",
      baseURL: "http://127.0.0.1:9/v1",
      fetch,
    });
    await provider("claude-sonnet-4-5").doStream({ prompt: lowLevelPrompt() });

    const body = bodies[0] ?? "";
    expect(body).toContain('"type":"tool_result"');
    expect(body).toContain('"type":"image"');
    expect(body).toContain(`"media_type":"image/png","data":"${PNG_BASE64}"`);
  });

  it("openai-responses：工具结果转成 input_image", async () => {
    const { fetch, bodies } = captureFetch();
    const provider = createOpenAI({ apiKey: "k", baseURL: "http://127.0.0.1:9/v1", fetch });
    await provider.responses("gpt-5").doStream({ prompt: lowLevelPrompt() });

    const body = bodies[0] ?? "";
    expect(body).toContain('"type":"input_image"');
    expect(body).toContain(`data:image/png;base64,${PNG_BASE64}`);
  });

  it("openai-chat：工具结果被字符串化，图片无法承载（不注册该工具的原因）", async () => {
    const { fetch, bodies } = captureFetch();
    const provider = createOpenAICompatible({
      name: "zen-test",
      apiKey: "k",
      baseURL: "http://127.0.0.1:9/v1",
      fetch,
    });
    await provider.chatModel("m").doStream({ prompt: lowLevelPrompt() });

    const parsed = JSON.parse(bodies[0] ?? "{}") as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const toolMessage = parsed.messages.find((message) => message.role === "tool");
    expect(typeof toolMessage?.content).toBe("string");
    expect(String(toolMessage?.content)).toContain(PNG_BASE64);
    expect(String(toolMessage?.content)).not.toContain('"type":"input_image"');
  });
});
