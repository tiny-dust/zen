import { afterEach, describe, expect, it, vi } from "vitest";

import type { ExpertProfile, ProviderSummary } from "@vela/shared";

import type { ModelMatrixItem } from "./expert-ai-config";

const state = vi.hoisted(() => ({
  loadExperts: vi.fn<() => Promise<ExpertProfile[]>>(),
  listProviders: vi.fn<() => Promise<ProviderSummary[]>>(),
  refreshCatalog: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("./expert-store", () => ({
  MAX_INSTRUCTIONS: 6000,
  MAX_SCOPE: 200,
  loadExperts: () => state.loadExperts(),
}));
vi.mock("./model-db", () => ({
  listProviders: () => state.listProviders(),
}));
vi.mock("./model-catalog", () => ({
  refreshCatalogFromRemote: () => state.refreshCatalog(),
}));
vi.mock("./model-api", () => ({
  completeOnce: () => {
    throw new Error("测试应注入假 completeOnce");
  },
}));

import {
  alignSuggestions,
  autoConfigureExperts,
  collectModelMatrix,
  optimizeExpertPrompt,
  parseOptimizedInstructions,
  parseSuggestionsJson,
} from "./expert-ai-config";

function expert(patch: Partial<ExpertProfile> = {}): ExpertProfile {
  return {
    id: "expert-1",
    name: "前端专家",
    scope: "页面实现",
    instructions: "复用既有组件。",
    model: null,
    enabled: true,
    ...patch,
  };
}

function matrix(): ModelMatrixItem[] {
  return [
    {
      providerId: "p1",
      providerName: "供应商一",
      modelId: "m1",
      modelName: "模型一",
      capabilities: { reasoning: true, toolCall: true, contextWindow: 128000 },
    },
    {
      providerId: "p1",
      providerName: "供应商一",
      modelId: "m2",
      modelName: "模型二",
      capabilities: { vision: true },
    },
  ];
}

const target = { providerId: "p1", modelId: "m1" };

afterEach(() => {
  vi.clearAllMocks();
});

describe("parseSuggestionsJson", () => {
  it("直接 JSON 数组", () => {
    expect(parseSuggestionsJson('[{"id":"expert-1"}]')).toEqual([{ id: "expert-1" }]);
  });

  it("脏输出：代码块围栏 + 前后解释文字", () => {
    const raw = [
      "好的，下面是建议：",
      "```json",
      '[{"id":"expert-1","model":null,"instructions":"改写后的指令"}]',
      "```",
      "希望有帮助。",
    ].join("\n");
    expect(parseSuggestionsJson(raw)).toEqual([
      { id: "expert-1", model: null, instructions: "改写后的指令" },
    ]);
  });

  it("脏输出：对象包装的数组（{\"experts\":[...]}）", () => {
    const raw = '{"experts":[{"id":"expert-1","instructions":"指令"}]}';
    expect(parseSuggestionsJson(raw)).toEqual([{ id: "expert-1", instructions: "指令" }]);
  });

  it("脏输出：前后散文里夹着数组片段", () => {
    const raw = '这是结果 [{"id":"a","instructions":"x"}] 请查收';
    expect(parseSuggestionsJson(raw)).toEqual([{ id: "a", instructions: "x" }]);
  });

  it("非法 JSON 抛中文错误", () => {
    expect(() => parseSuggestionsJson("完全不是 JSON 的一段话")).toThrow("模型返回的不是合法 JSON");
  });

  it("JSON 不是数组也不包数组时抛中文错误", () => {
    expect(() => parseSuggestionsJson('{"id":"expert-1"}')).toThrow("模型返回的不是 JSON 数组");
  });
});

describe("alignSuggestions", () => {
  const experts = [
    expert(),
    expert({ id: "expert-2", name: "运维专家", model: { providerId: "p1", modelId: "m2" } }),
  ];

  it("id 对齐：未知 id 丢弃，未出现在输出里的专家不产生建议", () => {
    const suggestions = alignSuggestions(
      [
        { id: "expert-1", model: null, instructions: "新指令" },
        { id: "ghost", model: null, instructions: "不该出现" },
      ],
      experts,
      matrix(),
    );
    expect(suggestions.map((item) => item.id)).toEqual(["expert-1"]);
  });

  it("model 为 null 表示改为继承会话模型", () => {
    const suggestions = alignSuggestions(
      [{ id: "expert-2", model: null, instructions: "新指令" }],
      experts,
      matrix(),
    );
    expect(suggestions[0]!.model).toBeNull();
  });

  it("model 不在矩阵里时丢弃该建议、保留原模型", () => {
    const suggestions = alignSuggestions(
      [{ id: "expert-2", model: { providerId: "p9", modelId: "m9" }, instructions: "新指令" }],
      experts,
      matrix(),
    );
    expect(suggestions[0]!.model).toEqual({ providerId: "p1", modelId: "m2" });
    expect(suggestions[0]!.instructions).toBe("新指令");
  });

  it("model 字段缺省表示模型不变", () => {
    const suggestions = alignSuggestions(
      [{ id: "expert-2", instructions: "新指令" }],
      experts,
      matrix(),
    );
    expect(suggestions[0]!.model).toEqual({ providerId: "p1", modelId: "m2" });
  });

  it("矩阵内模型正常写入；scope 仅在有值时带上", () => {
    const suggestions = alignSuggestions(
      [
        { id: "expert-1", model: { providerId: "p1", modelId: "m1" }, instructions: "新指令" },
        { id: "expert-2", model: null, instructions: "另一份", scope: "  部署与排障  " },
      ],
      experts,
      matrix(),
    );
    expect(suggestions[0]!.model).toEqual({ providerId: "p1", modelId: "m1" });
    expect(suggestions[0]!.scope).toBeUndefined();
    expect(suggestions[1]!.scope).toBe("部署与排障");
  });

  it("instructions 为空的项丢弃", () => {
    expect(
      alignSuggestions([{ id: "expert-1", model: null, instructions: "   " }], experts, matrix()),
    ).toEqual([]);
  });
});

describe("collectModelMatrix", () => {
  function provider(patch: Partial<ProviderSummary> = {}): ProviderSummary {
    return {
      id: "p1",
      name: "供应商一",
      protocol: "openai-chat",
      baseUrl: "https://api.example.com",
      enabled: true,
      hasApiKey: true,
      apiKeyMask: "••••",
      models: [],
      createdAt: 0,
      updatedAt: 0,
      ...patch,
    } as ProviderSummary;
  }

  it("只取已启用供应商的已启用模型，并带上能力摘要", async () => {
    state.refreshCatalog.mockResolvedValue({ count: 0, updatedAt: 0 });
    state.listProviders.mockResolvedValue([
      provider({
        models: [
          { id: "m1", name: "模型一", enabled: true, capabilities: { reasoning: true, contextWindow: 200000 } },
          { id: "m2", name: "模型二", enabled: false },
        ],
      }),
      provider({
        id: "p2",
        name: "已停用供应商",
        enabled: false,
        models: [{ id: "m3", name: "模型三", enabled: true }],
      }),
    ]);

    const items = await collectModelMatrix();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      providerId: "p1",
      modelId: "m1",
      capabilities: { reasoning: true, contextWindow: 200000 },
    });
  });

  it("目录刷新失败不影响矩阵生成", async () => {
    state.refreshCatalog.mockRejectedValue(new Error("网络不可用"));
    state.listProviders.mockResolvedValue([
      provider({ models: [{ id: "m1", name: "模型一", enabled: true }] }),
    ]);

    const items = await collectModelMatrix();
    expect(items.map((item) => item.modelId)).toEqual(["m1"]);
  });
});

describe("autoConfigureExperts（注入假 completeOnce）", () => {
  it("解析建议、按 id 对齐并对模型做存在性校验", async () => {
    state.loadExperts.mockResolvedValue([
      expert(),
      expert({ id: "expert-2", name: "运维专家", model: { providerId: "p1", modelId: "m2" } }),
    ]);
    state.refreshCatalog.mockResolvedValue({ count: 0, updatedAt: 0 });
    state.listProviders.mockResolvedValue([
      {
        id: "p1",
        name: "供应商一",
        protocol: "openai-chat",
        baseUrl: "https://api.example.com",
        enabled: true,
        hasApiKey: true,
        apiKeyMask: "••••",
        models: [
          { id: "m1", name: "模型一", enabled: true },
          { id: "m2", name: "模型二", enabled: true },
        ],
        createdAt: 0,
        updatedAt: 0,
      } as ProviderSummary,
    ]);

    const complete = vi.fn().mockResolvedValue(
      JSON.stringify([
        { id: "expert-1", model: { providerId: "p1", modelId: "m1" }, instructions: "改写后的前端指令" },
        { id: "expert-2", model: { providerId: "p9", modelId: "m9" }, instructions: "改写后的运维指令" },
        { id: "ghost", model: null, instructions: "不该出现" },
      ]),
    );

    const suggestions = await autoConfigureExperts({ target }, complete);

    expect(complete).toHaveBeenCalledTimes(1);
    const [prompt, options] = complete.mock.calls[0]!;
    expect(String(prompt)).toContain("expert-1");
    expect(options).toMatchObject({ providerId: "p1", modelId: "m1", jsonObject: true, finalTextOnly: true });

    expect(suggestions).toHaveLength(2);
    expect(suggestions[0]!.model).toEqual({ providerId: "p1", modelId: "m1" });
    // 不存在的模型建议被丢弃，保留原模型
    expect(suggestions[1]!.model).toEqual({ providerId: "p1", modelId: "m2" });
  });

  it("没有专家 / 没有可用模型时报中文错误", async () => {
    state.loadExperts.mockResolvedValue([]);
    state.refreshCatalog.mockResolvedValue({ count: 0, updatedAt: 0 });
    state.listProviders.mockResolvedValue([]);
    await expect(autoConfigureExperts({ target }, vi.fn())).rejects.toThrow("还没有专家");
  });

  it("模型返回非法 JSON 时抛中文错误", async () => {
    state.loadExperts.mockResolvedValue([expert()]);
    state.refreshCatalog.mockResolvedValue({ count: 0, updatedAt: 0 });
    state.listProviders.mockResolvedValue([
      {
        id: "p1",
        name: "供应商一",
        protocol: "openai-chat",
        baseUrl: "https://api.example.com",
        enabled: true,
        hasApiKey: true,
        apiKeyMask: "••••",
        models: [{ id: "m1", name: "模型一", enabled: true }],
        createdAt: 0,
        updatedAt: 0,
      } as ProviderSummary,
    ]);
    await expect(
      autoConfigureExperts({ target }, vi.fn().mockResolvedValue("我无法完成这个请求")),
    ).rejects.toThrow("模型返回的不是合法 JSON");
  });
});

describe("optimizeExpertPrompt（注入假 completeOnce）", () => {
  it("返回改写后的 instructions", async () => {
    state.loadExperts.mockResolvedValue([expert()]);
    const complete = vi.fn().mockResolvedValue('{"instructions":"改写后的角色指令"}');

    const result = await optimizeExpertPrompt({ expertId: "expert-1", target }, complete);
    expect(result).toEqual({ instructions: "改写后的角色指令" });
    expect(String(complete.mock.calls[0]![0])).toContain("前端专家");
  });

  it("专家不存在时报中文错误", async () => {
    state.loadExperts.mockResolvedValue([]);
    await expect(optimizeExpertPrompt({ expertId: "ghost", target }, vi.fn())).rejects.toThrow(
      "专家不存在",
    );
  });
});

describe("parseOptimizedInstructions", () => {
  it("JSON 对象取 instructions 字段", () => {
    expect(parseOptimizedInstructions('{"instructions":"  新指令  "}')).toBe("新指令");
  });

  it("模型没按 JSON 输出时把正文当指令", () => {
    expect(parseOptimizedInstructions("直接给正文指令")).toBe("直接给正文指令");
    expect(parseOptimizedInstructions("```\n围栏里的正文\n```")).toBe("围栏里的正文");
  });

  it("空输出抛中文错误", () => {
    expect(() => parseOptimizedInstructions("   ")).toThrow("模型未返回可解析的角色指令");
  });
});
