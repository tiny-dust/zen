import { describe, expect, it } from "vitest";
import { resolvePromptText } from "./prompt-presets";

describe("Vela 默认预设", () => {
  it.each(["distilled", "zh", "en"] as const)("保留授权与格式约束，按任务需要规划（%s）", (version) => {
    const text = resolvePromptText({ prompt: { presetId: "zen-default", customText: "", version } });
    expect(text).toMatch(/付款|payments/);
    expect(text).toMatch(/凭据|secrets/);
    expect(text).toContain("GFM");
    expect(text).toContain("updateTasks");
    expect(text).not.toMatch(/≥3|最多重试 3 次|up to 3 times|~\/.zen\//);
  });

  it("保留用户自定义的工作流", () => {
    const customText = "只读审查。收到明确确认后再执行。";
    expect(resolvePromptText({ prompt: { presetId: "custom", customText } })).toBe(customText);
  });
});

describe("本机提示词版本", () => {
  it("只在当前预设和当前语言使用本机修改", () => {
    const promptOverrides = { "zen-default:zh": "中文修改", "codex-style:zh": "另一预设" };
    const prompt = { presetId: "zen-default", customText: "自定义", version: "zh" as const };
    expect(resolvePromptText({ prompt, promptOverrides })).toBe("中文修改");
    expect(resolvePromptText({ prompt: { ...prompt, presetId: "codex-style" }, promptOverrides })).toBe("另一预设");
    expect(resolvePromptText({ prompt: { ...prompt, presetId: "custom" }, promptOverrides })).toBe("自定义");
    expect(resolvePromptText({ prompt: { ...prompt, version: "en" }, promptOverrides })).toContain("GFM");
    expect(resolvePromptText({ prompt, promptOverrides: {} })).toContain("GFM");
  });

  it("不提供提炼版时预览与注入使用同一个默认版本", () => {
    const prompt = { presetId: "mimo-desktop", customText: "", version: "distilled" as const };
    expect(resolvePromptText({ prompt, promptOverrides: { "mimo-desktop:en": "English", "mimo-desktop:distilled": "missing" } })).toBe("English");
  });
});
