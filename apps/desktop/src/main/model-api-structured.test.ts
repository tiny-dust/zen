import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderSummary } from "@vela/shared";

vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));
vi.mock("./model-catalog", () => ({ matchCatalogModel: () => ({ model: null }) }));
vi.mock("./chatgpt-auth", () => ({
  CODEX_API_BASE_URL: "https://chatgpt.com/backend-api/codex",
  resolveChatGptCredentials: vi.fn(),
}));
vi.mock("./model-db", () => ({
  CHATGPT_PROVIDER_BASE_URL: "https://api.openai.com/v1",
  getSelection: vi.fn(async () => ({ providerId: "p1", modelId: "m1" })),
  listProviders: vi.fn(async () => [provider]),
  loadProviderApiKey: vi.fn(async () => "sk-test"),
  loadProviderUserAgent: vi.fn(async () => null),
  normalizeBaseUrl: (url: string) => url.replace(/\/+$/, ""),
  resolveAnthropicModelsUrl: (url: string) => `${url}/models`,
  resolveOpenAiModelsUrl: (url: string) => `${url}/models`,
  sanitizeUserAgent: (value: string | null | undefined) => value ?? null,
}));

import { completeOnceWithUsage, normalizeFinishReason } from "./model-api";

const provider: ProviderSummary = {
  id: "p1",
  name: "OpenAI",
  protocol: "openai-chat",
  baseUrl: "https://api.example.com/v1",
  authMode: "api-key",
  enabled: true,
  hasApiKey: true,
  apiKeyMask: "••••",
  models: [{ id: "m1", name: "M1", enabled: true }],
  createdAt: 1,
  updatedAt: 1,
};

function requestBody(fetchMock: ReturnType<typeof vi.fn>, index = 0): Record<string, unknown> {
  const init = fetchMock.mock.calls[index]?.[1] as RequestInit | undefined;
  return JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("completeOnceWithUsage：结构化输出与结束原因", () => {
  it("openai 兼容 chat：jsonObject 开启时请求体带 response_format，并透出 finishReason", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"items":[]}' }, finish_reason: "stop" }],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await completeOnceWithUsage("hi", { jsonObject: true });

    expect(requestBody(fetchMock).response_format).toEqual({ type: "json_object" });
    expect(result).toEqual({ text: '{"items":[]}', finishReason: "stop" });
  });

  it("openai 兼容 chat：未要求结构化输出时不带 response_format", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await completeOnceWithUsage("hi");

    expect(requestBody(fetchMock)).not.toHaveProperty("response_format");
  });

  it("gpt-6-sol 的最低推理档不发送不支持的 minimal", async () => {
    provider.protocol = "openai-responses";
    provider.models.push({
      id: "gpt-6-sol",
      name: "GPT-6 Sol",
      enabled: true,
      capabilities: { reasoning: true, reasoningEfforts: ["minimal", "low", "medium"] },
    });
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { reasoning?: { effort?: string } };
      return body.reasoning?.effort === "minimal"
        ? new Response(
            JSON.stringify({
              error: { message: "Unsupported value: 'minimal' is not supported with the 'gpt-6-sol' model" },
            }),
            { status: 400 },
          )
        : new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed"}\n\n', {
            status: 200,
          });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        completeOnceWithUsage("hi", { modelId: "gpt-6-sol", reasoningEffort: "lowest" }),
      ).resolves.toMatchObject({ text: "ok" });
      expect(requestBody(fetchMock).reasoning).toEqual({ effort: "low" });
    } finally {
      provider.models.pop();
      provider.protocol = "openai-chat";
    }
  });

  it("chat 结束原因 length：归一化为 length（判截断用）", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: '{"items":[' }, finish_reason: "length" }] }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await completeOnceWithUsage("hi");

    expect(result.finishReason).toBe("length");
  });

  it("finalTextOnly：正文为空时不吃 reasoning_content，宁可报错也不把思考当结果", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            choices: [
              { message: { content: "", reasoning_content: "我先想想……" }, finish_reason: "stop" },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    await expect(completeOnceWithUsage("hi", { finalTextOnly: true })).rejects.toThrow(
      /未返回文本内容/,
    );
  });
});

describe("normalizeFinishReason：供应商写法归一化", () => {
  it("max_tokens / max_output_tokens → length；end_turn / completed → stop", () => {
    expect(normalizeFinishReason("max_tokens")).toBe("length");
    expect(normalizeFinishReason("max_output_tokens")).toBe("length");
    expect(normalizeFinishReason("end_turn")).toBe("stop");
    expect(normalizeFinishReason("completed")).toBe("stop");
    expect(normalizeFinishReason("content_filter")).toBe("content_filter");
    expect(normalizeFinishReason(undefined)).toBeUndefined();
  });
});
