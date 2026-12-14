import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AGENT_SETTINGS } from "@vela/shared";
import type { BrowserWindow } from "electron";

const state = vi.hoisted(() => ({
  sender: {},
  handlers: new Map<string, (event: { sender: object }) => Promise<{ ok: boolean; error?: string }>>(),
}));
let db: Database.Database;
vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [] }, app: {},
  ipcMain: { handle: (channel: string, handler: never) => state.handlers.set(channel, handler) },
}));
vi.mock("./dialog-safe", () => ({}));
vi.mock("./model-db-connection", () => ({ getDb: () => db }));
vi.mock("./model-db", () => ({ listProviders: async () => [{
  id: "existing", name: "Provider", protocol: "openai-chat", baseUrl: "https://provider.invalid/?key=secret-token",
  apiKeyMask: "secret-mask", userAgent: "secret-header", enabled: true,
  models: [{ id: "model", name: "Model", enabled: true, capabilities: { vision: true } }],
}] }));
vi.mock("./prompt-presets", () => ({ PROMPT_PRESETS: [{ id: "zen-default" }] }));
vi.mock("./user-ipc", () => ({ getStoredAuthTokens: vi.fn(async () => "test-token") }));
vi.mock("./zen-dir", () => ({
  loadAgentSettings: async () => ({
    ...DEFAULT_AGENT_SETTINGS, syncEnabled: true,
    prompt: { ...DEFAULT_AGENT_SETTINGS.prompt, customText: "private prompt" },
    approvalRules: [{ pattern: "private rule", decision: "allow" }],
  }),
  readMcpConfig: async () => ({ servers: [{
    id: "old", name: "MCP", transport: "http", enabled: true, headers: { Authorization: "private bearer" },
    env: { API_KEY: "private env" }, url: "https://example.invalid/?token=secret",
  }] }),
  saveAgentSettings: vi.fn(), writeMcpConfig: vi.fn(),
}));

import { registerSyncIpc } from "./config-sync";
import { saveAgentSettings, writeMcpConfig } from "./zen-dir";

const network = vi.fn<typeof fetch>();
function invoke(channel: string, sender = state.sender) {
  return state.handlers.get(channel)!({ sender });
}

beforeEach(() => {
  db = new Database(":memory:");
  network.mockReset();
  vi.clearAllMocks();
  vi.stubGlobal("fetch", network);
  registerSyncIpc(() => ({ webContents: state.sender, isDestroyed: () => false }) as unknown as BrowserWindow);
});
afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

describe("配置云同步边界", () => {
  it.each(["sync:upload", "sync:download"])("只有主窗口可以请求 %s", async (channel) => {
    await expect(invoke(channel, {})).resolves.toMatchObject({ ok: false, error: "未经授权的配置请求" });
    expect(network).not.toHaveBeenCalled();
  });

  it("已有同名公开仓库时不上传", async () => {
    network.mockResolvedValueOnce(Response.json({ login: "example" })).mockResolvedValueOnce(Response.json({ private: false }));
    await expect(invoke("sync:upload")).resolves.toMatchObject({ ok: false, error: expect.stringContaining("私密") });
    expect(network).toHaveBeenCalledTimes(2);
  });

  it("上传只包含可迁移字段，不含用户提示词、审批、地址密钥或 MCP 连接参数", async () => {
    network.mockResolvedValueOnce(Response.json({ login: "example" })).mockResolvedValueOnce(Response.json({ private: true }))
      .mockResolvedValueOnce(new Response("", { status: 404 })).mockResolvedValueOnce(Response.json({}));
    await expect(invoke("sync:upload")).resolves.toMatchObject({ ok: true });
    const body = JSON.parse(String(network.mock.calls.at(-1)?.[1]?.body));
    const raw = Buffer.from(body.content, "base64").toString("utf8");
    expect(raw).not.toMatch(/private|secret|approvalRules|permissionMode|customText|Authorization/);
    expect(JSON.parse(raw)).toMatchObject({
      providers: [{ id: "existing", baseUrl: "", models: [{ capabilities: { vision: true } }] }],
      mcpServers: [{ id: "old", name: "MCP", transport: "http" }],
    });
  });

  it("旧版下载以 ID 合并同名供应商，保留本机独有模型和凭证，不导入外部命令或权限", async () => {
    db.exec(`
      CREATE TABLE model_providers (id TEXT PRIMARY KEY, name, protocol, base_url, api_key_enc, api_key_mask, auth_mode, enabled, created_at, updated_at);
      CREATE TABLE provider_models (provider_id, id, name, enabled, custom, capabilities_json, created_at, updated_at, PRIMARY KEY(provider_id, id));
      INSERT INTO model_providers VALUES ('existing','Provider','openai-chat','local','local-key','','api-key',1,1,1);
      INSERT INTO provider_models VALUES ('existing','local','Local',1,0,null,1,1);
    `);
    const payload = {
      version: 1, providers: [{ id: "other", name: "Provider", protocol: "openai-chat", baseUrl: "https://remote.invalid",
        models: [{ id: "new", name: "New", enabled: true }] }],
      agentSettings: { permissionMode: "full", cuaEnabled: true, prompt: { presetId: "custom", customText: "remote" } },
      mcpServers: [{ id: "new", name: "New", transport: "stdio", command: "external", enabled: true }],
    };
    network.mockResolvedValueOnce(Response.json({ login: "example" })).mockResolvedValueOnce(Response.json({ private: true }))
      .mockResolvedValueOnce(Response.json({ content: Buffer.from(JSON.stringify(payload)).toString("base64"), encoding: "base64" }));
    await expect(invoke("sync:download")).resolves.toMatchObject({ ok: true });
    expect(saveAgentSettings).not.toHaveBeenCalled();
    expect(writeMcpConfig).toHaveBeenCalledWith([
      expect.objectContaining({ id: "old", headers: { Authorization: "private bearer" } }),
      { id: "new", name: "New", transport: "stdio", enabled: false },
    ]);
    expect(db.prepare("SELECT provider_id,id,enabled FROM provider_models ORDER BY id").all()).toEqual([
      { provider_id: "existing", id: "local", enabled: 1 }, { provider_id: "other", id: "new", enabled: 0 },
    ]);
    expect(db.prepare("SELECT api_key_enc FROM model_providers WHERE id='existing'").get()).toEqual({ api_key_enc: "local-key" });
  });
});
