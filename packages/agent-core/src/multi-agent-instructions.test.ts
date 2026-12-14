import { describe, expect, it } from "vitest";

import type { ExpertProfile, ExpertTeam } from "@vela/shared";

import {
  expertInstructions,
  multiAgentInstructions,
  subAgentInstructions,
} from "./multi-agent-instructions";

/**
 * 多 Agent 约定文案：主会话注入协作约定，子 Agent 注入受限职责前缀。
 */

describe("multiAgent-instructions", () => {
  it("主会话约定覆盖 spawn/依赖/超时/多问询/临时文件", () => {
    const text = multiAgentInstructions();
    expect(text).toContain("【多 Agent 协作】");
    expect(text).toContain("spawnAgent");
    expect(text).toContain("dependsOn");
    expect(text).toContain("空闲）超时");
    expect(text).toContain("askUser");
    expect(text).toContain(".vela/cache");
    // 没有已启用专家时整段不注入
    expect(text).not.toContain("【专家配置】");
  });

  it("有已启用专家时追加名称 + 适用任务，停用项不出现", () => {
    const experts: ExpertProfile[] = [
      {
        id: "tpl-frontend",
        name: "前端专家",
        scope: "页面实现",
        instructions: "x",
        model: null,
        enabled: true,
      },
      {
        id: "tpl-backend",
        name: "后端专家",
        scope: "接口实现",
        instructions: "y",
        model: null,
        enabled: false,
      },
    ];
    const text = multiAgentInstructions(experts);
    expect(text).toContain("【专家配置】");
    expect(text).toContain("前端专家");
    expect(text).toContain("页面实现");
    expect(text).not.toContain("后端专家");
    // 分配规则：按领域选、可拆分、无合适用通用、简单不拆
    expect(text).toContain("按任务领域选择专家");
    expect(text).toContain("通用子 Agent");
    expect(text).toContain("简单任务不必拆分");
  });

  it("专家角色段包含名称、适用任务与角色指令，且声明不提升权限", () => {
    const text = expertInstructions({
      id: "tpl-frontend",
      name: "前端专家",
      scope: "页面实现",
      instructions: "复用既有组件。",
      model: null,
      enabled: true,
    });
    expect(text).toContain("【专家角色：前端专家】");
    expect(text).toContain("适用任务：页面实现");
    expect(text).toContain("复用既有组件。");
    expect(text).toContain("不提升权限");
  });

  it("子 Agent 前缀带名称与父会话 id，并禁止扩权", () => {
    const text = subAgentInstructions({ name: "helper", parentSessionId: "sess-p" });
    expect(text).toContain("子 Agent「helper」");
    expect(text).toContain("父会话 sess-p");
    expect(text).toContain("不要扩权");
    expect(text).toContain("不要 git commit");
  });
});

describe("专家团队提示", () => {
  const experts: ExpertProfile[] = [
    { id: "expert-fe", name: "前端专家", scope: "页面与组件实现；样式与交互", instructions: "x", enabled: true },
    { id: "expert-be", name: "后端专家", scope: "接口与数据模型设计", instructions: "y", enabled: true },
    { id: "expert-qa", name: "测试专家", scope: "用例与验收", instructions: "z", enabled: false },
  ];
  const team: ExpertTeam = {
    id: "team-1",
    name: "研发小组",
    memberIds: ["expert-fe", "expert-be"],
    instructions: "先定接口再写页面。",
    createdAt: 1,
    updatedAt: 1,
  };

  it("有团队时列出团队名、成员与「仍用 spawnAgent」约束", () => {
    const text = multiAgentInstructions(experts, true, [team]);
    expect(text).toContain("【专家团队】");
    expect(text).toContain("研发小组（2 人）：前端专家（页面与组件实现）、后端专家（接口与数据模型设计）");
    expect(text).toContain("团队指令：先定接口再写页面。");
    expect(text).toContain("派活仍用 spawnAgent");
    expect(text).toContain("不扩大权限、不建独立 worktree、不改变并发上限与审批归属");
  });

  it("无团队/空数组时与旧版输出逐字相同，且不出现团队段", () => {
    const legacy = multiAgentInstructions(experts, true);
    expect(multiAgentInstructions(experts, true, [])).toBe(legacy);
    expect(multiAgentInstructions(experts, true, undefined)).toBe(legacy);
    expect(legacy).not.toContain("【专家团队】");
    expect(multiAgentInstructions()).not.toContain("【专家团队】");
  });

  it("成员被删除/停用后整队不注入；不足两人不展示", () => {
    // expert-qa 停用：团队只剩 1 名可用成员 → 整队不展示
    const stale: ExpertTeam = { ...team, memberIds: ["expert-fe", "expert-qa"] };
    expect(multiAgentInstructions(experts, true, [stale])).not.toContain("【专家团队】");
    // 成员 id 不存在同样不展示
    const ghost: ExpertTeam = { ...team, memberIds: ["expert-fe", "expert-gone"] };
    expect(multiAgentInstructions(experts, true, [ghost])).not.toContain("【专家团队】");
    // 三人团队里停用一个：剩两人仍展示，且不出现停用的专家名
    const partial: ExpertTeam = { ...team, memberIds: ["expert-fe", "expert-be", "expert-qa"] };
    const text = multiAgentInstructions(experts, true, [partial]);
    expect(text).toContain("研发小组（2 人）");
    expect(text).not.toContain("测试专家");
  });
});

describe("专家模式提示", () => {
  const expert = {
    id: "expert-fe",
    name: "前端专家",
    scope: "页面与组件实现",
    instructions: "你是资深前端工程师。",
    enabled: true,
  };

  it("开启专家模式时要求主 Agent 拆解、派发并验收专家产出", () => {
    const text = multiAgentInstructions([expert], true);
    expect(text).toContain("本轮专家模式");
    expect(text).toContain("前端专家");
    expect(text).toContain("验收");
    expect(text).toContain("不得借专家绕过审批");
  });

  it("未开启时不注入专家模式约束", () => {
    const text = multiAgentInstructions([expert], false);
    expect(text).not.toContain("本轮专家模式");
  });
});
