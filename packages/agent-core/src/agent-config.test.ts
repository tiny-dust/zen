import { describe, expect, it } from "vitest";

import { buildInstructions } from "./agent-config";

import type { AgentSessionConfig } from "./agent-config";

/**
 * buildInstructions 组装分支：
 * - MCP 清单的「主动调用规则」文案（默认要主动调用而非反问用户）
 * - multiAgent=false 不注入多 Agent 约定；memoryBridge / browserBridge 各自附加说明
 */

function baseConfig(overrides: Partial<AgentSessionConfig> = {}): AgentSessionConfig {
  return {
    sessionId: "sess-1",
    workspaceRoot: "/tmp/zen-workspace",
    protocol: "openai-chat",
    baseUrl: "http://127.0.0.1:9999",
    apiKey: "key",
    model: "m",
    permissionMode: "smart",
    emit: () => {},
    ...overrides,
  };
}

describe("buildInstructions", () => {
  it("asks for public milestones while respecting fixed-format replies", () => {
    const text = buildInstructions(baseConfig({ multiAgent: false }));
    expect(text).toContain("已证实的发现和接下来要做什么");
    expect(text).toContain("有固定输出格式时省略进度说明");
  });

  it("distinguishes a configured unauthenticated MCP from missing installation", () => {
    const text = buildInstructions(baseConfig({ mcpTools: [], mcpConnectionIssues: [{ serverName: "x-doc", requiresAuth: true, message: "请重新连接授权" }] })) ?? "";
    expect(text).toContain("已配置但本轮未连接");
    expect(text).toContain("x-doc: 需要重新授权");
    expect(text).toContain("不要要求用户重复添加");
    expect(text).not.toContain("已连接的 MCP 工具");
    expect(text).toContain("不得把真实配置或已有技能覆盖成 test");
  });
  it.each(["default", "smart", "full"] as const)("identifies effective %s permission separately from OS and tool input failures", (permissionMode) => {
    const text = buildInstructions(baseConfig({ permissionMode })) ?? "";
    expect(text).toContain(`当前权限模式：${permissionMode}`);
    expect(text).toContain("操作系统");
    expect(text).toContain("ENOENT");
    expect(text).toContain("二进制");
    expect(text).toContain("runTerminal");
    expect(text).toContain("不要猜测");
    if (permissionMode === "full") expect(text).toContain("无需应用内审批");
  });

  it("MCP 清单含工具列表与主动调用规则", () => {
    const text =
      buildInstructions(
        baseConfig({
          mcpTools: [
            {
              serverName: "lark",
              name: "send",
              description: "发消息",
              inputSchema: { type: "object", properties: {} },
            },
            { serverName: "lark", name: "bare", inputSchema: { type: "object", properties: {} } },
          ],
        }),
      ) ?? "";

    expect(text).toContain("- mcp__lark__send: 发消息");
    expect(text).toContain("- mcp__lark__bare:");
    expect(text).toContain("主动调用规则");
    expect(text).toContain("优先调用对应的 mcp__<server>__<tool> 完成");
    expect(text).toContain("不要静默吞掉");
    expect(text).toContain("「MCP 服务」弹窗");
    // 输入框 # 菜单插入的引用 token：Agent 要把 #mcp: 引用当成用户指名调用
    expect(text).toContain("#mcp:<server>.<tool>");
    expect(text).toContain("明确指名该工具");
  });

  it("无 MCP 工具时不注入主动调用规则", () => {
    const text = buildInstructions(baseConfig()) ?? "";
    expect(text).not.toContain("主动调用规则");
  });

  it("技能清单逐条列出，multiAgent=false 不注入多 Agent 约定", () => {
    const withAgent = buildInstructions(baseConfig()) ?? "";
    expect(withAgent).toContain("【多 Agent 协作】");

    const text =
      buildInstructions(
        baseConfig({
          multiAgent: false,
          skills: [
            { id: "/x/coder", name: "coder", description: "编码入口" },
            { id: "/x/bare", name: "bare", description: "" },
          ],
        }),
      ) ?? "";
    expect(text).toContain("- coder（id: /x/coder）：编码入口");
    expect(text).toContain("- bare（id: /x/bare）：无描述");
    expect(text).toContain("用户当前的指令优先于技能");
    expect(text).not.toContain("【多 Agent 协作】");
  });

  it("注入 skill-router 正文（不依赖模型主动 loadSkill），未配置时不注入", () => {
    const withRouter =
      buildInstructions(
        baseConfig({ skillRouter: "## 一、先加载\n| 写代码 | coder |" }),
      ) ?? "";
    expect(withRouter).toContain("技能路由（skill-router");
    expect(withRouter).toContain("| 写代码 | coder |");
    expect(withRouter).toContain("用户当前的指令优先于技能");
    expect(withRouter).not.toContain("必须遵守");

    const withoutRouter = buildInstructions(baseConfig()) ?? "";
    expect(withoutRouter).not.toContain("技能路由（skill-router");
  });

  it("memoryContext / memoryBridge / browserBridge 各自附加说明", () => {
    const text =
      buildInstructions(
        baseConfig({
          systemPrompt: "  系统提示  ",
          memoryContext: "  记忆上下文  ",
          memoryBridge: { appendNote: async () => ({ ok: true }) },
          browserBridge: {} as never,
        }),
      ) ?? "";
    expect(text.startsWith("系统提示")).toBe(true);
    expect(text).toContain("记忆上下文");
    expect(text).toContain("历史记忆仅作背景");
    expect(text).toContain("不扩大权限");
    expect(text).toContain("不保存密钥、令牌或凭证");
    const readOnly = buildInstructions(baseConfig({ memoryBridge: { appendNote: async () => ({ ok: true }) }, planReadOnly: true }));
    expect(readOnly).not.toContain("updateMemory");
    expect(text).toContain("用 updateMemory 工具追加一条简洁备注");
    expect(text).toContain("内置浏览器已接入");
    expect(text).toContain("当前工作目录：/tmp/zen-workspace");
    expect(text).toContain("今天的日期：");
  });

  it("团队名单进系统提示；无团队时整段不出现且与旧配置逐字相同", () => {
    const experts = [
      { id: "expert-fe", name: "前端专家", scope: "页面实现", instructions: "", enabled: true },
      { id: "expert-be", name: "后端专家", scope: "接口实现", instructions: "", enabled: true },
    ];
    const withTeams =
      buildInstructions(
        baseConfig({
          experts,
          expertMode: true,
          teams: [
            {
              id: "team-1",
              name: "研发小组",
              memberIds: ["expert-fe", "expert-be"],
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        }),
      ) ?? "";
    expect(withTeams).toContain("【专家团队】");
    expect(withTeams).toContain("研发小组（2 人）：前端专家（页面实现）、后端专家（接口实现）");

    // 团队为空：与不传 teams 的输出逐字相同（不产生任何多余提示文本）
    const legacy = buildInstructions(baseConfig({ experts, expertMode: true })) ?? "";
    const emptyTeams = buildInstructions(baseConfig({ experts, expertMode: true, teams: [] })) ?? "";
    expect(emptyTeams).toBe(legacy);
    expect(legacy).not.toContain("【专家团队】");
  });
});
