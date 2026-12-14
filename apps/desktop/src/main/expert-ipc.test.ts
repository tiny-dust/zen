import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExpertProfile } from "@vela/shared";

const state = vi.hoisted(() => ({
  root: "",
  handlers: new Map<string, (event: unknown, input?: unknown) => unknown>(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, input?: unknown) => unknown) => {
      state.handlers.set(channel, handler);
    },
  },
}));

vi.mock("./zen-dir", () => ({
  zenRoot: () => state.root,
}));

import { registerExpertIpc } from "./expert-ipc";

const expert: ExpertProfile = {
  id: "expert-1",
  name: "前端专家",
  scope: "页面实现",
  instructions: "复用既有组件。",
  model: null,
  enabled: true,
};

describe("expert-ipc", () => {
  beforeEach(() => {
    state.root = mkdtempSync(join(tmpdir(), "zen-experts-ipc-"));
    state.handlers.clear();
    registerExpertIpc();
  });

  afterEach(() => {
    rmSync(state.root, { recursive: true, force: true });
  });

  it("注册 list / save / templates / ai-auto-config / ai-optimize 频道", () => {
    expect([...state.handlers.keys()].sort()).toEqual([
      "experts:ai-auto-config",
      "experts:ai-optimize",
      "experts:list",
      "experts:save",
      "experts:templates",
    ]);
  });

  it("list → save → list 往返；templates 返回四个内置模板", async () => {
    const list = state.handlers.get("experts:list")!;
    const save = state.handlers.get("experts:save")!;
    const templates = state.handlers.get("experts:templates")!;

    expect(await list({})).toEqual([]);
    expect(await save({}, [expert])).toEqual([expert]);
    expect(await list({})).toEqual([expert]);

    const builtin = (await templates({})) as ExpertProfile[];
    expect(builtin).toHaveLength(4);
    expect(builtin.every((item) => item.id.startsWith("tpl-") && !item.enabled)).toBe(true);
  });

  it("save 非法入参时抛出校验错误，且不覆盖已保存配置", async () => {
    const save = state.handlers.get("experts:save")!;
    const list = state.handlers.get("experts:list")!;
    await save({}, [expert]);
    await expect(save({}, [{ ...expert, name: "" }])).rejects.toThrow("缺少名称");
    expect(await list({})).toEqual([expert]);
  });

  it("ai 频道入参校验：非空字符串 + 长度上限对齐 expert-store", async () => {
    const autoConfig = state.handlers.get("experts:ai-auto-config")!;
    const optimize = state.handlers.get("experts:ai-optimize")!;

    await expect(autoConfig({}, { target: { providerId: "", modelId: "m1" } })).rejects.toThrow(
      "target.providerId不能为空",
    );
    await expect(
      autoConfig({}, { target: { providerId: "p1", modelId: "x".repeat(201) } }),
    ).rejects.toThrow("长度不能超过 200");
    await expect(optimize({}, { target: { providerId: "p1", modelId: "m1" } })).rejects.toThrow(
      "expertId不能为空",
    );
    await expect(
      optimize({}, { expertId: "expert-1", target: { providerId: "p1", modelId: "" } }),
    ).rejects.toThrow("target.modelId不能为空");
    await expect(autoConfig({}, null)).rejects.toThrow("参数必须是对象");
  });
});
