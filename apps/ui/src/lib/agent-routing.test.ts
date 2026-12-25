import { describe, expect, it } from "vitest";
import { routeAgent, type AgentRoutingCandidate, type AgentRoutingDecision } from "./agent-routing";

const flash = { providerId: "p1", modelId: "flash", capabilities: { toolCall: true } };
const pro = { providerId: "p1", modelId: "pro", capabilities: { toolCall: true, reasoning: true } };
const vision = { providerId: "p2", modelId: "vision", capabilities: { toolCall: true, vision: true } };
const pool: AgentRoutingCandidate[] = [flash, pro, vision];

describe("routeAgent", () => {
  it("轻量问答及普通编程留在 Vela，由原有模型评分选择推理能力", () => {
    expect(routeAgent(pool, { text: "你好" })).toMatchObject({
      framework: "vela", modelId: "flash", collaborationEnabled: false, reason: "default",
    });
    expect(routeAgent(pool, { text: "修复登录按钮" })).toMatchObject({
      framework: "vela", modelId: "pro", collaborationEnabled: false, reason: "default",
    });
  });

  it.each([
    ["只读审查本次变更", "openai-agents", "review"],
    ["Review this diff", "openai-agents", "review"],
    ["调研主流框架并对比实现", "deep-agents", "research"],
    ["Research alternative implementations", "deep-agents", "research"],
    ["跟进工单，分阶段完成迁移", "deepseek-superagent-local", "workflow"],
    ["Resolve the deployment ticket", "deepseek-superagent-local", "workflow"],
  ])("%s", (text, framework, reason) => {
    expect(routeAgent(pool, { text })).toMatchObject({ framework, modelId: "pro", collaborationEnabled: false, reason });
  });

  it.each([
    "请开启团队模式做代码审查", "让多位专家讨论", "并行开发前后端",
    "Use a team to research this", "Implement frontend and backend in parallel",
    "后端和数据库迁移分工实现", "Update docs and tests in parallel",
    "重构前后端，迁移数据库并补齐测试", "Implement frontend, backend and tests",
  ])("团队任务优先 Vela 和推理模型 — %s", (text) => {
    expect(routeAgent(pool, { text, requireNative: true })).toMatchObject({
      framework: "vela", modelId: "pro", collaborationEnabled: true, reason: "team",
    });
  });

  it.each([
    "不要开启团队模式，前后端并行开发", "不用组队，请单人完成", "如何开启团队模式？", "团队模式是什么",
    "团队并行计算的原理", "使用团队模式会额外消耗 token 吗？", "How do I enable team mode?",
    "实现自动决策是否启用团队模式", "请设计团队模式的按钮", "前端并行请求后端接口",
    "Do not use a team to implement frontend and backend in parallel", "Explain how to use a team",
  ])("没有明确协作意图或要求单人 — %s", (text) => {
    expect(routeAgent(pool, { text })?.collaborationEnabled).toBe(false);
  });

  it("同为推理模型时简答选 Flash，复杂任务选完整模型，团队仍由任务决定", () => {
    const models = ["deepseek-v4-flash", "deepseek-v4-pro"].map(modelId => ({ ...pro, modelId }));
    expect(routeAgent(models, { text: "你好" })?.modelId).toBe("deepseek-v4-flash");
    expect(routeAgent(models, { text: "排查缓存不一致的根因" })).toMatchObject({
      modelId: "deepseek-v4-pro", collaborationEnabled: false,
    });
    expect(routeAgent(models, { text: "不用团队，重构前后端并补测试" })).toMatchObject({
      modelId: "deepseek-v4-pro", collaborationEnabled: false,
    });
  });

  it("没有可调用工具的模型或视觉和工具无法同时满足时，不能降级", () => {
    const imageOnly = { ...vision, capabilities: { vision: true } };
    expect(routeAgent([], { text: "hi" })).toBeNull();
    expect(routeAgent([imageOnly], { text: "hi", needsTools: false })).toBeNull();
    expect(routeAgent([flash, imageOnly], { text: "看图", hasImages: true })).toBeNull();
    expect(routeAgent(pool, { text: "调研", hasImages: true })).toMatchObject({
      framework: "vela", modelId: "vision", reason: "native", rules: ["image-vision", "tools", "reasoning-task"],
    });
  });

  it.each(["hasAttachments", "hasElementMarks", "requireNative"] as const)("原生约束 %s", (flag) => {
    expect(routeAgent(pool, { text: "调研", [flag]: true })).toMatchObject({ framework: "vela", reason: "native" });
  });

  it("仅有原生登录模型时使用 Vela，其他框架只能使用兼容候选", () => {
    const oauth = { ...pro, nativeOnly: true };
    expect(routeAgent([oauth], { text: "处理工单" })).toMatchObject({ framework: "vela", reason: "native" });
    expect(routeAgent([oauth, flash], { text: "处理工单" })).toMatchObject({
      framework: "deepseek-superagent-local", modelId: "flash",
    });
  });

  it("连续消息保持框架与模型，普通新任务重新判断", () => {
    const previous = routeAgent(pool, { text: "处理工单" })!;
    for (const request of [{ text: "继续" }, { text: "go on" }, { text: "next", continuation: true }]) {
      expect(routeAgent(pool, { previous, ...request })).toMatchObject({
        framework: "deepseek-superagent-local", modelId: "pro", reason: "continue",
      });
    }
    expect(routeAgent(pool, { text: "你好", previous })).toMatchObject({ framework: "vela", modelId: "flash" });
    expect(routeAgent(pool, { text: "继续", previous, hasImages: true })).toMatchObject({
      framework: "vela", modelId: "vision", reason: "native",
    });
    expect(routeAgent([flash], { text: "继续", previous })?.modelId).toBe("flash");
  });

  it("历史不能将续跑带到远程或外部运行时", () => {
    const previous = routeAgent(pool, { text: "调研" })!;
    for (const framework of ["deepseek-superagent", "cli"]) {
      const invalid = { ...previous, framework } as AgentRoutingDecision;
      expect(routeAgent(pool, { text: "继续", previous: invalid })?.framework).toBe("vela");
    }
  });

  it("续跑保留团队设置，明确要求关闭时立即覆盖", () => {
    const previous = routeAgent(pool, { text: "开启团队模式" })!;
    expect(routeAgent(pool, { text: "继续", previous })).toMatchObject({ collaborationEnabled: true, reason: "continue" });
    expect(routeAgent(pool, { text: "继续，关闭团队模式", previous })?.collaborationEnabled).toBe(false);
  });
});
