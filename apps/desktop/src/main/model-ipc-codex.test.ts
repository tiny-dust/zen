import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveChatGptCredentials } from "./chatgpt-auth";
import { listProviders, syncChatGptModels } from "./model-db";
import { registerModelIpc } from "./model-ipc";

import type { FetchModelsResult, ProviderSummary } from "@vela/shared";

const handlers = vi.hoisted(() => new Map<string,
  (event: unknown, providerId: string) => Promise<FetchModelsResult>
>());

vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn((channel: string, handler: (event: unknown, providerId: string) => Promise<FetchModelsResult>) => {
    handlers.set(channel, handler);
  }) },
}));
vi.mock("./model-db-connection", () => ({ getDb: vi.fn() }));
vi.mock("./model-catalog", () => ({
  seedCatalogIfEmpty: vi.fn(),
  matchCatalogModel: () => ({ model: null }),
}));
vi.mock("./chatgpt-auth", () => ({
  CODEX_API_BASE_URL: "https://chatgpt.com/backend-api/codex",
  resolveChatGptCredentials: vi.fn(async () => ({
    accessToken: "mock-codex-token", accountId: "mock-account", profile: "codex",
  })),
}));
vi.mock("./codex-client-version", () => ({
  resolveCodexClientVersion: vi.fn(async () => "0.171.0"),
}));
vi.mock("./model-db", () => ({
  listProviders: vi.fn(),
  syncChatGptModels: vi.fn(),
  loadProviderApiKey: vi.fn(async () => "mock-api-key"),
  loadProviderUserAgent: vi.fn(async () => null),
  resolveOpenAiModelsUrl: (url: string) => `${url}/models`,
  sanitizeUserAgent: (value: string | null | undefined) => value ?? null,
}));

const provider: ProviderSummary = {
  id: "mock-codex",
  name: "Mock Codex",
  protocol: "openai-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  authMode: "chatgpt-oauth",
  enabled: true,
  hasApiKey: false,
  apiKeyMask: "",
  models: [{ id: "gpt-6.1-sol", name: "GPT 6.1 Sol", enabled: true }],
  createdAt: 1,
  updatedAt: 1,
};
const catalog = { models: [{ slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol", visibility: "list" }] };

function fetchFromProvider() {
  const handler = handlers.get("models:fetch-from-provider");
  if (!handler) throw new Error("Missing models:fetch-from-provider handler");
  return handler(undefined, provider.id);
}

beforeEach(() => {
  vi.resetAllMocks();
  handlers.clear();
  vi.mocked(listProviders).mockResolvedValue([provider]);
  registerModelIpc();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("models:fetch-from-provider Codex synchronization", () => {
  it("syncs the online OAuth catalog only after fetching and parsing it, including GPT-6.2", async () => {
    const fetchMock = vi.fn(async () => {
      expect(syncChatGptModels).not.toHaveBeenCalled();
      return Response.json(catalog);
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchFromProvider();

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("https://chatgpt.com/backend-api/codex/models?client_version="),
      expect.objectContaining({ headers: expect.objectContaining({
        Authorization: "Bearer mock-codex-token", "ChatGPT-Account-ID": "mock-account",
      }) }),
    );
    expect(result.models.map(({ id }) => id)).toEqual(["gpt-6.2-sol"]);
    expect(syncChatGptModels).toHaveBeenCalledExactlyOnceWith(provider.id, result);
  });

  it.each(["network", "http"])("does not sync when the online catalog fails with %s", async (failure) => {
    const error = new Error("Catalog unavailable");
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (failure === "network") throw error;
      return Response.json({ error: { message: error.message } }, { status: 503 });
    }));

    await expect(fetchFromProvider()).rejects.toThrow(error.message);
    expect(syncChatGptModels).not.toHaveBeenCalled();
  });

  it.each([
    { data: [{ id: "gpt-6.2-sol" }] },
    { models: [...catalog.models, { visibility: "list" }] },
  ])("does not sync invalid or partially malformed catalogs: %j", async (payload) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(payload)));

    await expect(fetchFromProvider()).rejects.toThrow("ChatGPT 模型目录");
    expect(syncChatGptModels).not.toHaveBeenCalled();
  });

  it("propagates synchronization errors instead of reporting a successful refresh", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(catalog)));
    const error = new Error("Mock synchronization failed");
    vi.mocked(syncChatGptModels).mockRejectedValueOnce(error);

    await expect(fetchFromProvider()).rejects.toBe(error);
    expect(syncChatGptModels).toHaveBeenCalledOnce();
  });

  it("fetches API-key models without OAuth synchronization", async () => {
    vi.mocked(listProviders).mockResolvedValueOnce([{
      ...provider, authMode: "api-key", hasApiKey: true, baseUrl: "https://api.openai.com/v1",
    }]);
    const fetchMock = vi.fn(async () => Response.json({ data: [{ id: "gpt-6.2-sol" }] }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchFromProvider();

    expect(result.models.map(({ id }) => id)).toEqual(["gpt-6.2-sol"]);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("https://api.openai.com/v1/models", expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer mock-api-key" }),
    }));
    expect(resolveChatGptCredentials).not.toHaveBeenCalled();
    expect(syncChatGptModels).not.toHaveBeenCalled();
  });
});
