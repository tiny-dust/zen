import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExpertProfile } from "@vela/shared";

const state = vi.hoisted(() => ({ root: "" }));

vi.mock("./zen-dir", () => ({
  zenRoot: () => state.root,
}));

import {
  expertTemplates,
  loadExperts,
  sanitizeExperts,
  saveExperts,
  validateExpert,
} from "./expert-store";

function profile(overrides: Partial<ExpertProfile> = {}): ExpertProfile {
  return {
    id: "expert-1",
    name: "前端专家",
    scope: "页面实现",
    instructions: "复用既有组件。",
    model: null,
    enabled: true,
    ...overrides,
  };
}

describe("expert-store", () => {
  beforeEach(() => {
    state.root = mkdtempSync(join(tmpdir(), "zen-experts-"));
  });

  afterEach(() => {
    rmSync(state.root, { recursive: true, force: true });
  });

  it("保存后读取往返一致，落盘为 JSON 数组", async () => {
    const saved = await saveExperts([profile()]);
    expect(saved).toEqual([profile()]);
    expect(await loadExperts()).toEqual([profile()]);
    const raw = JSON.parse(readFileSync(join(state.root, "experts.json"), "utf8"));
    expect(Array.isArray(raw)).toBe(true);
  });

  it("读取时丢弃非法条目，保留合法条目", async () => {
    writeFileSync(
      join(state.root, "experts.json"),
      JSON.stringify([
        profile(),
        { id: "", name: "空 id" },
        profile({ id: "expert-2", name: "x".repeat(41) }),
        profile({ id: "expert-3", model: { providerId: "p", modelId: "" } }),
        profile({ id: "expert-4", enabled: "yes" as unknown as boolean }),
        profile({ id: "expert-5", name: "后端专家" }),
      ]),
      "utf8",
    );
    const experts = await loadExperts();
    expect(experts.map((item) => item.id)).toEqual(["expert-1", "expert-5"]);
  });

  it("文件损坏返回空数组且不覆盖原文件", async () => {
    const file = join(state.root, "experts.json");
    writeFileSync(file, "{ not json", "utf8");
    expect(await loadExperts()).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("{ not json");

    writeFileSync(file, JSON.stringify({ experts: [] }), "utf8");
    expect(await loadExperts()).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify({ experts: [] }));
  });

  it("保存严格校验：超长 / 缺字段 / 重复 id 一律报错且不写盘", async () => {
    await expect(saveExperts([profile({ name: "x".repeat(41) })])).rejects.toThrow("名称超过");
    await expect(saveExperts([profile({ scope: "x".repeat(201) })])).rejects.toThrow("适用范围超过");
    await expect(saveExperts([profile({ instructions: "x".repeat(6001) })])).rejects.toThrow(
      "角色指令超过",
    );
    await expect(saveExperts([profile({ id: "  " })])).rejects.toThrow("id 不能为空");
    await expect(saveExperts([profile({ enabled: 1 as unknown as boolean })])).rejects.toThrow(
      "enabled 必须是布尔值",
    );
    await expect(
      saveExperts([
        profile(),
        profile({ id: "expert-2", model: { providerId: "p1", modelId: "m1" } }),
      ]),
    ).resolves.toHaveLength(2);
    await expect(saveExperts([profile(), profile({ name: "另一个" })])).rejects.toThrow("id 重复");

    // 失败后文件保持上一次成功保存的内容（不会落半套配置）
    const onDisk = JSON.parse(readFileSync(join(state.root, "experts.json"), "utf8")) as ExpertProfile[];
    expect(onDisk.map((item) => item.id)).toEqual(["expert-1", "expert-2"]);
  });

  it("validateExpert 边界：名称/范围/指令上限按字数而非字节", () => {
    expect(validateExpert(profile({ name: "x".repeat(40) })).name).toHaveLength(40);
    expect(validateExpert(profile({ scope: "x".repeat(200) })).scope).toHaveLength(200);
    expect(validateExpert(profile({ instructions: "x".repeat(6000) })).instructions).toHaveLength(
      6000,
    );
    expect(sanitizeExperts(null)).toEqual([]);
  });

  it("内置模板四个、id 前缀 tpl-、默认停用且不含扩权指令", () => {
    const templates = expertTemplates();
    expect(templates.map((item) => item.id)).toEqual([
      "tpl-frontend",
      "tpl-backend",
      "tpl-devops",
      "tpl-uiux",
    ]);
    for (const template of templates) {
      expect(template.id.startsWith("tpl-")).toBe(true);
      expect(template.enabled).toBe(false);
      expect(template.model).toBeNull();
      expect(template.instructions.length).toBeGreaterThan(50);
      // 不写绕过审批 / 扩大权限的指令
      expect(template.instructions).not.toContain("绕过");
      expect(template.instructions).not.toContain("跳过审批");
      expect(template.instructions).not.toMatch(/无需确认/);
    }
  });
});
