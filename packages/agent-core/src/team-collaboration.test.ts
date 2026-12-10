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
});
