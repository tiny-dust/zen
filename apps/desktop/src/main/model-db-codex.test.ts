import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CHATGPT_PROVIDER_BASE_URL, ensureChatGptProvider, syncChatGptModels } from "./model-db";

let db: Database.Database;
vi.mock("./model-db-connection", () => ({ getDb: () => db }));
vi.mock("./model-capabilities", () => ({
  inspectModelCapabilities: () => ({}),
  prettyModelName: (id: string) => id,
  resolveModelCapabilities: (_id: string, value?: object) => value ?? {},
}));

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(`
    CREATE TABLE model_providers (
      id TEXT PRIMARY KEY, name TEXT, protocol TEXT, base_url TEXT,
      api_key_enc TEXT, api_key_mask TEXT, user_agent TEXT, auth_mode TEXT,
      oauth_enc TEXT, enabled INTEGER, created_at INTEGER, updated_at INTEGER
    );
    CREATE TABLE provider_models (
      provider_id TEXT, id TEXT, name TEXT, enabled INTEGER, custom INTEGER,
      capabilities_json TEXT, created_at INTEGER, updated_at INTEGER,
      PRIMARY KEY(provider_id, id)
    );
  `);
});
afterEach(() => { db.close(); vi.clearAllMocks(); });

describe("Codex provider catalog", () => {
  it("creates a public Responses provider without unverified model seeds", async () => {
    const provider = await ensureChatGptProvider();
    expect(provider).toMatchObject({
      name: "Codex", protocol: "openai-responses", baseUrl: CHATGPT_PROVIDER_BASE_URL,
      authMode: "chatgpt-oauth", models: [],
    });
  });

  it.each(["gpt-6.2", "future-codex-model-not-in-catalog"])(
    "syncs newly discovered %s and its API capabilities without a model allowlist",
    async (id) => {
      const provider = await ensureChatGptProvider();
      const capabilities = {
        reasoning: true, vision: true, toolCall: true, media: false,
        contextWindow: 400_000, maxOutputTokens: 32_000,
      };

      const synced = await syncChatGptModels(provider.id, {
        models: [{ id, name: `Discovered ${id}`, capabilities }],
        fetchedAt: Date.now(),
      });

      expect(synced.models).toEqual([
        { id, name: `Discovered ${id}`, enabled: true, custom: false, capabilities },
      ]);
      expect(db.prepare(`SELECT id, capabilities_json FROM provider_models WHERE provider_id = ?`)
        .all(provider.id)).toEqual([{ id, capabilities_json: JSON.stringify(capabilities) }]);
    },
  );

  it("keeps gpt-6.2 disabled while refreshing its name and capabilities", async () => {
    const provider = await ensureChatGptProvider();
    await syncChatGptModels(provider.id, {
      models: [{ id: "gpt-6.2", name: "Old display name", capabilities: { vision: false } }],
      fetchedAt: Date.now(),
    });
    db.prepare(`UPDATE provider_models SET enabled = 0 WHERE provider_id = ? AND id = ?`)
      .run(provider.id, "gpt-6.2");

    const capabilities = { reasoning: true, vision: true, toolCall: true };
    const synced = await syncChatGptModels(provider.id, {
      models: [{ id: "gpt-6.2", name: "GPT 6.2", capabilities }],
      fetchedAt: Date.now(),
    });

    expect(synced.models).toEqual([
      { id: "gpt-6.2", name: "GPT 6.2", enabled: false, custom: false, capabilities },
    ]);
  });

  it("preserves a custom gpt-6.2 display name and capabilities when the account catalog matches its ID", async () => {
    const provider = await ensureChatGptProvider();
    const capabilities = { reasoning: false, vision: false, toolCall: true, contextWindow: 128_000 };
    db.prepare(`INSERT INTO provider_models
      (provider_id, id, name, enabled, custom, capabilities_json, created_at, updated_at)
      VALUES (?, 'gpt-6.2', 'My GPT', 0, 1, ?, 1, 1)`)
      .run(provider.id, JSON.stringify(capabilities));

    const synced = await syncChatGptModels(provider.id, {
      models: [{ id: "gpt-6.2", name: "GPT 6.2", capabilities: { reasoning: true, vision: true } }],
      fetchedAt: Date.now(),
    });

    expect(synced.models).toEqual([
      { id: "gpt-6.2", name: "My GPT", enabled: false, custom: true, capabilities },
    ]);
  });

  it("rolls back model inserts, updates and stale removals if catalog synchronization fails", async () => {
    const provider = await ensureChatGptProvider();
    await syncChatGptModels(provider.id, {
      models: [
        { id: "old-a", name: "Old A" },
        { id: "old-b", name: "Old B" },
        { id: "gpt-6.2", name: "Existing GPT", capabilities: { vision: false } },
      ],
      fetchedAt: Date.now(),
    });
    const rows = db.prepare(`SELECT * FROM provider_models WHERE provider_id = ? ORDER BY id`);
    const before = rows.all(provider.id);
    db.exec(`CREATE TRIGGER fail_stale_removal BEFORE DELETE ON provider_models
      WHEN OLD.id = 'old-b'
      BEGIN SELECT RAISE(ABORT, 'catalog sync failed'); END;`);

    await expect(syncChatGptModels(provider.id, {
      models: [
        { id: "gpt-6.2", name: "Updated GPT", capabilities: { vision: true } },
        { id: "future-codex-model-not-in-catalog", name: "New model" },
      ],
      fetchedAt: Date.now(),
    })).rejects.toThrow("catalog sync failed");

    expect(rows.all(provider.id)).toEqual(before);
  });

  it("migrates an old default and replaces stale account models while preserving custom models", async () => {
    db.prepare(`INSERT INTO model_providers
      (id, name, protocol, base_url, api_key_enc, api_key_mask, auth_mode, enabled, created_at, updated_at)
      VALUES ('old', 'ChatGPT', 'openai-responses', 'https://chatgpt.com/backend-api/codex', '', '', 'chatgpt-oauth', 1, 1, 1)`).run();
    const insert = db.prepare(`INSERT INTO provider_models
      (provider_id, id, name, enabled, custom, capabilities_json, created_at, updated_at)
      VALUES ('old', ?, ?, 1, ?, '{}', 1, 1)`);
    insert.run("gpt-5.1-codex", "Old seed", 0);
    insert.run("my-model", "Custom", 1);

    const migrated = await ensureChatGptProvider("old");
    expect(migrated).toMatchObject({ name: "Codex", baseUrl: CHATGPT_PROVIDER_BASE_URL });

    const synced = await syncChatGptModels("old", {
      models: [{ id: "gpt-6.1-sol", name: "GPT 6.1 Sol", capabilities: { reasoning: true } }],
      fetchedAt: Date.now(),
    });
    expect(synced.models.map((model) => model.id).sort()).toEqual(["gpt-6.1-sol", "my-model"]);
    expect(synced.models.find((model) => model.id === "gpt-6.1-sol")?.capabilities?.reasoning).toBe(true);
  });
});
