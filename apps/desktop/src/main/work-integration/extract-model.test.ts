import { beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkIntegrationSettings } from "@vela/shared";
import { DEFAULT_WORK_INTEGRATION_SETTINGS } from "@vela/shared";

const state = vi.hoisted(() => ({
  settings: null as WorkIntegrationSettings | null,
  complete: vi.fn(),
  describe: vi.fn(),
}));

vi.mock("../model-api", () => ({
  completeOnce: (prompt: string, options?: unknown) => state.complete(prompt, options),
  describeCompletionTarget: (override?: unknown) => state.describe(override),
}));

vi.mock("./settings", () => ({
  readWorkIntegrationSettings: () => state.settings,
  markDocSourceScanned: () => undefined,
}));

import { checkExtractModel } from "./extract-model";

function httpError(status: number, message = `HTTP ${status}`): Error {
  return Object.assign(new Error(message), { status });
}

function settingsWith(
  patch: Partial<WorkIntegrationSettings> = {},
): WorkIntegrationSettings {
  return { ...DEFAULT_WORK_INTEGRATION_SETTINGS, ...patch };
}

beforeEach(() => {
  state.settings = settingsWith();
  state.complete.mockReset().mockResolvedValue("ok");
  state.describe.mockReset().mockResolvedValue({
    providerId: "tars",
    providerName: "tars",
    modelId: "C3KFV3DW/claude-fable-5-2",
  });
});

describe("整理用模型自检 wi:extract-model:check 的核心实现", () => {
  it("成功：只回结论与目标标识，请求是最小预算（≤16 token / 20s）", async () => {
    const result = await checkExtractModel();

    expect(result).toEqual({ ok: true, provider: "tars", model: "C3KFV3DW/claude-fable-5-2" });
    expect(state.complete).toHaveBeenCalledTimes(1);
    const [, options] = state.complete.mock.calls[0] as [string, Record<string, unknown>];
    expect(options["maxTokens"]).toBeLessThanOrEqual(16);
    expect(options["timeoutMs"]).toBe(20_000);
    // 未设置整理模型时不传覆盖字段（跟随全局默认）
    expect(options).not.toHaveProperty("providerId");
    expect(options).not.toHaveProperty("modelId");
    expect(state.describe).toHaveBeenCalledWith(null);
  });

  it("设置了整理模型：请求与目标都用覆盖值", async () => {
    state.settings = settingsWith({ extractModel: { providerId: "p2", modelId: "m2" } });
    state.describe.mockResolvedValue({ providerId: "p2", providerName: "供应商2", modelId: "m2" });

    const result = await checkExtractModel();

    expect(result).toEqual({ ok: true, provider: "供应商2", model: "m2" });
    const [, options] = state.complete.mock.calls[0] as [string, Record<string, unknown>];
    expect(options).toMatchObject({ providerId: "p2", modelId: "m2" });
    expect(state.describe).toHaveBeenCalledWith({ providerId: "p2", modelId: "m2" });
  });

  it("显式传入还没保存的模型：优先按传入值测", async () => {
    state.settings = settingsWith({ extractModel: { providerId: "saved", modelId: "saved-m" } });
    state.describe.mockResolvedValue({ providerId: "cand", providerName: "候选", modelId: "cand-m" });

    const result = await checkExtractModel({ providerId: " cand ", modelId: "cand-m" });

    expect(result.provider).toBe("候选");
    const [, options] = state.complete.mock.calls[0] as [string, Record<string, unknown>];
    expect(options).toMatchObject({ providerId: "cand", modelId: "cand-m" });
  });

  it("失败：回原因码与状态码，不回上游正文", async () => {
    state.complete.mockRejectedValue(httpError(502, "HTTP 502 Bad Gateway body=secret"));
    state.settings = settingsWith({ extractModel: { providerId: "p2", modelId: "m2" } });
    state.describe.mockResolvedValue({ providerId: "p2", providerName: "供应商2", modelId: "m2" });

    const result = await checkExtractModel();

    expect(result).toEqual({
      ok: false,
      error: "http_502",
      provider: "供应商2",
      model: "m2",
      status: 502,
    });
    // 契约只有这五个字段：没有正文/提示词/用量
    expect(Object.keys(result).sort()).toEqual(["error", "model", "ok", "provider", "status"]);
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("超时：error=timeout 且不带 status", async () => {
    const timeout = new Error("请求超时（20 秒）：模型响应未完成");
    timeout.name = "AbortError";
    state.complete.mockRejectedValue(timeout);

    const result = await checkExtractModel();

    expect(result).toMatchObject({ ok: false, error: "timeout" });
    expect(result).not.toHaveProperty("status");
  });

  it("非法输入：直接 invalid_input，不发请求", async () => {
    const cases: Array<Record<string, unknown>> = [
      { providerId: "tars" },
      { modelId: "m2" },
      { providerId: "", modelId: "m2" },
      { providerId: "tars", modelId: 5 },
      { providerId: "p".repeat(201), modelId: "m2" },
    ];
    for (const input of cases) {
      const result = await checkExtractModel(input);
      expect(result.ok).toBe(false);
      expect(result.error).toBe("invalid_input");
    }
    expect(state.complete).not.toHaveBeenCalled();
  });

  it("探测提示词是固定短文本，不含任何用户材料", async () => {
    await checkExtractModel();
    const [prompt] = state.complete.mock.calls[0] as [string, unknown];
    expect(prompt).toBe("ping");
  });
});
