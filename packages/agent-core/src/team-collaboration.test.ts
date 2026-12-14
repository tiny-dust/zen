import { describe, expect, it, vi } from "vitest";
import { buildInstructions, type AgentSessionConfig } from "./agent-config";
import { buildToolSet } from "./agent-tools";
import { evaluateApproval, riskForTool } from "./agent-approval";

function setup(enabled: boolean) {
  const create = vi.fn(async () => ({ id: "team-a" }));
  const run = vi.fn(async () => ({ status: "completed" }));
  const config = {
    sessionId: "a", workspaceRoot: ".", protocol: "openai-chat", baseUrl: "http://localhost", apiKey: "", model: "m",
    permissionMode: "full", emit: () => undefined, collaborationEnabled: enabled,
    teamBridge: { create, list: vi.fn(async () => []) }, discussionBridge: { run },
  } as unknown as AgentSessionConfig;
  const tools = buildToolSet(".", config.emit, "a", config, { waitForUserAnswer: async () => "", emitAskEvent: () => undefined, emitAskResolved: () => undefined });
  return { config, tools, create, run };
}

describe("团队讨论工具门控", () => {
  it("只读列举不要求审批，开启后内部协作元数据按写入排序而不要求手配审批", () => {
    expect(riskForTool("listTeams")).toBe("read");
    for (const name of ["createTeam", "discuss"]) {
      expect(riskForTool(name)).toBe("write");
      expect(evaluateApproval(name, "default", { remembered: false })).toBe("allow");
    }
    expect(evaluateApproval("writeFile", "default", { remembered: false })).toBe("confirm");
    expect(evaluateApproval("runTerminal", "default", { remembered: false })).toBe("confirm");
  });
  it("关闭时桥存在也不会暴露工具，并明确禁止绕过", () => {
    const { config, tools } = setup(false);
    expect(tools.createTeam).toBeUndefined(); expect(tools.listTeams).toBeUndefined(); expect(tools.discuss).toBeUndefined();
    expect(buildInstructions(config)).toContain("团队讨论已关闭");
  });
  it("开启后可创建并以当前会话团队发起讨论", async () => {
    const { config, tools, create, run } = setup(true);
    const options = { toolCallId: "a", messages: [], context: undefined };
    const input = { name: "评审", roles: [{ name: "开发", role: "设计" }, { name: "测试", role: "验证" }] };
    await tools.createTeam!.execute!(input, options);
    expect(create).toHaveBeenCalledWith(input);
    await tools.discuss!.execute!({ topic: "设计取舍", teamId: "team-a" }, options);
    expect(run).toHaveBeenCalledWith({ topic: "设计取舍", teamId: "team-a", memberIds: [] });
    expect(buildInstructions(config)).toContain("不要要求用户手工创建团队");
  });
  it("讨论调用向调度器报告开始和结论失败，不能把无结论当作已通过", async () => {
    const { config } = setup(true);
    const states: string[] = [];
    const tools = buildToolSet(".", config.emit, "a", config,
      { waitForUserAnswer: async () => "", emitAskEvent: () => undefined, emitAskResolved: () => undefined },
      { onDiscussionState: (state) => states.push(state) });
    const result = await tools.discuss!.execute!({ topic: "设计取舍", teamId: "team-a" }, { toolCallId: "a", messages: [], context: undefined });
    expect(states).toEqual(["running", "failed"]);
    expect(result).toMatchObject({ ok: false, output: expect.stringContaining("共同结论") });
  });
  it("讨论有待定问题时逐项问用户，全部回答后才发放完成状态", async () => {
    const { config } = setup(true);
    config.discussionBridge = { run: async () => ({
      topic: "方案", status: "completed", rounds: 3, completedRounds: 3, members: ["前端", "后端"],
      conclusion: { consensus: ["先确认范围再开发"], disagreements: [], actions: [], openQuestions: ["先做哪一端？", "要兼容旧数据吗？"] }, absent: [],
    }) };
    const states: Array<{ state: string; questions?: string[] }> = [];
    const answered: string[] = [];
    const tools = buildToolSet(".", config.emit, "a", config,
      { waitForUserAnswer: async () => "用户决定", emitAskEvent: () => undefined, emitAskResolved: () => undefined },
      { onDiscussionState: (state, questions) => states.push({ state, questions }),
        onDiscussionAnswer: (question) => { answered.push(question); return { matched: true, pending: [] }; } });
    const options = { toolCallId: "a", messages: [], context: undefined };
    await tools.discuss!.execute!({ topic: "方案", teamId: "team-a" }, options);
    expect(states).toEqual([{ state: "running", questions: undefined },
      { state: "awaiting_answers", questions: ["先做哪一端？", "要兼容旧数据吗？"] }]);
    await tools.askUser!.execute!({ question: "先做哪一端？", discussionQuestion: "先做哪一端？" }, options);
    await tools.askUser!.execute!({ question: "要兼容旧数据吗？", discussionQuestion: "要兼容旧数据吗？" }, options);
    expect(answered).toEqual(["先做哪一端？", "要兼容旧数据吗？"]);
  });
});
