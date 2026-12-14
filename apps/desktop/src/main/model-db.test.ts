import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addModels, getSelection, setSelection } from "./model-db";

let db: Database.Database;
vi.mock("./model-db-connection", () => ({ getDb: () => db }));
vi.mock("./model-capabilities", () => ({
  inspectModelCapabilities: () => ({}),
  prettyModelName: (id: string) => id,
  resolveModelCapabilities: (id: string, value?: object) =>
    value ?? { toolCall: true, source: "heuristic", matched: id },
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
    CREATE TABLE model_selection (
      id INTEGER PRIMARY KEY, provider_id TEXT, model_id TEXT
    );
  `);
  db.prepare(
    `INSERT INTO model_providers (id, name, protocol, base_url, enabled, created_at, updated_at)
     VALUES ('p1', 'Tars', 'openai-chat', 'https://console.tars-ai.com', 1, 1, 1)`,
  ).run();
});
afterEach(() => { db.close(); vi.clearAllMocks(); });

describe("已启用模型选择", () => {
  it("供应商或其全部模型停用时，跳过无效选择，不跨供应商复用同名模型", async () => {
    db.prepare("INSERT INTO model_providers (id, name, protocol, base_url, enabled, created_at) VALUES ('p2', 'Other', 'openai-chat', 'https://example.invalid', 1, 2)").run();
    await addModels({ providerId: "p1", models: [{ id: "shared", enabled: false }] });
    await addModels({ providerId: "p2", models: [{ id: "alpha" }, { id: "shared" }] });
    await expect(setSelection("p1", "shared")).resolves.toMatchObject({ providerId: "p2", modelId: "alpha" });
    db.exec("UPDATE model_providers SET enabled = 0 WHERE id = 'p2'");
    await expect(getSelection()).resolves.toMatchObject({ providerId: "p1", modelId: null });
    db.exec("UPDATE model_providers SET enabled = 0");
    await expect(getSelection()).resolves.toEqual({ providerId: null, modelId: null });
  });
});

describe("addModels 批量导入（中转网关一键导入）", () => {
  it("整批写入并只选中首个新模型", async () => {
    const provider = await addModels({
      providerId: "p1",
      models: [
        { id: "VW2TTQCH/deepseek-v4-flash", name: "DeepSeek V4 Flash" },
        { id: "openai/gpt-5.2" },
        { id: "anthropic/claude-opus-5-5", enabled: false, capabilities: { reasoning: true } },
      ],
    });

    // listModels 按 name 排序，断言用集合与按 id 取条目
    expect(provider.models.map((m) => m.id).sort()).toEqual(
      ["VW2TTQCH/deepseek-v4-flash", "openai/gpt-5.2", "anthropic/claude-opus-5-5"].sort(),
    );
    expect(provider.models.find((m) => m.id === "anthropic/claude-opus-5-5")).toMatchObject({
      enabled: false,
      capabilities: { reasoning: true },
    });
    // 未显式给能力的条目走 resolveModelCapabilities 启发式
    expect(provider.models.find((m) => m.id === "VW2TTQCH/deepseek-v4-flash")?.capabilities).toMatchObject({
      matched: "VW2TTQCH/deepseek-v4-flash",
    });
    // 选中项解析到首个启用的新模型。
    const selection = await getSelection();
    expect(selection).toMatchObject({ providerId: "p1", modelId: "VW2TTQCH/deepseek-v4-flash" });
  });

  it("任一条目 id 非法则整批不落盘", async () => {
    await expect(
      addModels({ providerId: "p1", models: [{ id: "a" }, { id: "  " }] }),
    ).rejects.toThrow("请填写模型 ID");
    const rows = db.prepare(`SELECT id FROM provider_models`).all();
    expect(rows).toEqual([]);
  });

  it("已有同供应商显式选中项时不改动选中", async () => {
    await addModels({ providerId: "p1", models: [{ id: "first" }] });
    await setSelection("p1", "first");
    await addModels({ providerId: "p1", models: [{ id: "second" }, { id: "third" }] });
    const selection = await getSelection();
    expect(selection).toMatchObject({ providerId: "p1", modelId: "first" });
  });

  it("显式选中指向其它供应商时切到首个新模型", async () => {
    db.prepare(
      `INSERT INTO model_providers (id, name, protocol, base_url, enabled, created_at, updated_at)
       VALUES ('p2', 'Other', 'openai-chat', 'https://example.invalid', 1, 2, 2)`,
    ).run();
    await addModels({ providerId: "p1", models: [{ id: "first" }] });
    await setSelection("p2", "x");
    await addModels({ providerId: "p1", models: [{ id: "second" }] });
    const row = db.prepare(`SELECT provider_id, model_id FROM model_selection WHERE id = 1`).get();
    expect(row).toEqual({ provider_id: "p1", model_id: "second" });
  });

  it("空列表只返回供应商现状", async () => {
    const provider = await addModels({ providerId: "p1", models: [] });
    expect(provider.models).toEqual([]);
    const selection = db.prepare(`SELECT provider_id, model_id FROM model_selection`).all();
    expect(selection).toEqual([]);
  });

  it("供应商不存在时报错", async () => {
    await expect(addModels({ providerId: "nope", models: [{ id: "a" }] })).rejects.toThrow("供应商不存在");
  });
});

describe("setSelection 与批量导入共存", () => {
  it("批量导入后可手动换选中", async () => {
    await addModels({ providerId: "p1", models: [{ id: "a" }, { id: "b" }] });
    await setSelection("p1", "b");
    const selection = db.prepare(`SELECT model_id FROM model_selection WHERE id = 1`).get();
    expect(selection).toEqual({ model_id: "b" });
  });
});
