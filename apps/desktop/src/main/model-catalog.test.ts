import { describe, expect, it, vi } from "vitest";

// 空库：目录回退到内置种子，测的就是种子本身的匹配结果
vi.mock("./model-db-connection", () => ({
  getDb: () => ({ prepare: () => ({ all: () => [] }) }),
}));

import { matchCatalogModel } from "./model-catalog";

describe("matchCatalogModel 新旧相近 ID 不串档", () => {
  it.each([
    ["claude-fable-5-2", "claude-fable-5-2"],
    ["claude-fable-5-1", "claude-fable-5-1"],
    ["claude-opus-5-5", "claude-opus-5-5"],
    ["claude-opus-5", "claude-opus-5"],
    ["claude-haiku-5-5", "claude-haiku-5-5"],
    ["claude-haiku-4-5", "claude-haiku-4-5"],
    ["gemini-4-neon", "gemini-4-neon"],
    // 带日期后缀或网关前缀的写法也要落到同一条
    ["claude-haiku-5-5-20261001", "claude-haiku-5-5"],
    ["vendor/claude-opus-5-5", "claude-opus-5-5"],
    // 中转网关常见「随机前缀/真实模型 ID」写法（如 TarsRouter）
    ["VW2TTQCH/deepseek-v4-flash", "deepseek-v4-flash"],
  ])("%s → %s", (input, expected) => {
    expect(matchCatalogModel(input).model?.modelKey).toBe(expected);
  });

  it("目录没收录的旧 Claude 不会因兜底匹配被给到 xhigh/max 档", () => {
    for (const id of ["claude-sonnet-4-5", "claude-3-haiku"]) {
      const efforts = matchCatalogModel(id).model?.capabilities.reasoningEfforts ?? [];
      expect(efforts).not.toContain("xhigh");
      expect(efforts).not.toContain("max");
    }
  });

  it("新 Claude 条目的能力来自官方模型页，而不是按名字猜", () => {
    for (const id of ["claude-fable-5-2", "claude-opus-5-5", "claude-haiku-5-5"]) {
      expect(matchCatalogModel(id).model?.capabilities).toMatchObject({
        reasoning: true,
        vision: true,
        toolCall: true,
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      });
    }
  });
});
