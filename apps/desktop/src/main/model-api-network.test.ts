import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchModelsByCredentials } from "./model-api";

vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));
vi.mock("./model-catalog", () => ({ matchCatalogModel: () => ({ model: null }) }));
vi.mock("./chatgpt-auth", () => ({
  CODEX_API_BASE_URL: "https://chatgpt.com/backend-api/codex",
  resolveChatGptCredentials: vi.fn(),
}));
vi.mock("./model-db", () => ({
  CHATGPT_PROVIDER_BASE_URL: "https://api.openai.com/v1",
  getSelection: vi.fn(),
  listProviders: vi.fn(),
  loadProviderApiKey: vi.fn(),
  loadProviderUserAgent: vi.fn(async () => null),
  normalizeBaseUrl: (url: string) => url.replace(/\/+$/, ""),
  resolveAnthropicModelsUrl: (url: string) => `${url}/models`,
  resolveOpenAiModelsUrl: (url: string) => `${url}/models`,
  sanitizeUserAgent: (value: string | null | undefined) => value ?? null,
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("模型拉取网络错误", () => {
  it("失败时抛出可行动的中文提示，而不是裸 fetch failed", async () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7890"), {
      code: "ECONNREFUSED",
    });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause })));
    await expect(
      fetchModelsByCredentials({
        protocol: "openai-chat",
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-test",
      }),
    ).rejects.toThrow(/网络请求失败.*ECONNREFUSED.*请检查网络连接/);
  });
});
