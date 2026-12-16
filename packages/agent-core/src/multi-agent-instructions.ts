import type { ExpertProfile, ExpertTeam } from "@vela/shared";

/**
 * 团队名单：只渲染能在已启用专家里解析到成员的团队（成员被删除/停用后整队不展示）。
 * 成员描述取「适用任务」的第一句并截断，避免整段提示词被团队配置撑大。
 */
function teamRosterLines(teams: ExpertTeam[], enabled: ExpertProfile[]): string[] {
  const byId = new Map(enabled.map((expert) => [expert.id, expert]));
  const lines: string[] = [];
  for (const team of teams) {
    const members = team.memberIds
      .map((id) => byId.get(id))
      .filter((expert): expert is ExpertProfile => Boolean(expert));
    if (members.length < 2) {
      continue;
    }
    const roster = members
      .map((expert) => {
        const brief = (expert.scope || "未填写适用任务").split(/[；;。\n]/)[0]!.slice(0, 40);
        return `${expert.name}（${brief}）`;
      })
      .join("、");
    lines.push(`- ${team.name}（${members.length} 人）：${roster}`);
    if (team.instructions?.trim()) {
      lines.push(`  团队指令：${team.instructions.trim().slice(0, 800)}`);
    }
  }
  return lines;
}

/** 主会话 system prompt 附加的多 Agent 约定（experts：已启用专家清单，空则不注入专家段；teams 空则整段不注入） */
export function multiAgentInstructions(
  experts?: ExpertProfile[],
  expertMode = false,
  teams?: ExpertTeam[],
): string {
  const lines = [
    "【多 Agent 协作】",
    "- 复杂可并行任务可用 spawnAgent 拆分；用 dependsOn 表达依赖；用 waitForAgents 等待完成；用 collectAgentResults 汇总。",
    "- 并发有上限；写文件/终端/浏览器独占资源会串行化，不要为绕过锁把临时文件写进软件包目录。",
    "- 子 Agent 按心跳（空闲）超时：无日志/工具/提问等进展约 4 分钟会被取消；持续产出或长时间跑工具、等待用户回答都不会超时，可一直运行。",
    "- 子 Agent 或主 Agent 可同时发起多个 askUser；UI 会并排展示多张提问卡，请分别回答，回答后对应 Agent 自动继续。",
    "- 每个 askUser 必须给出推荐的 priority（high=阻塞当前工作/影响面大，medium=常规决策，low=可稍后决定）；UI 会展示优先级，结果也会带回来。",
    "- 临时文件一律放到用户目录下 .vela/cache（由系统能力处理），禁止写入应用安装目录。",
    "- 子 Agent 只报告结构化结果；主 Agent 负责整合并向用户交付自包含结论。",
    "- 右侧面板可查看各 Agent 状态与日志；「等待回答」表示该 Agent 正在等用户答复 askUser。",
  ];
  const enabled = (experts ?? []).filter((expert) => expert.enabled);
  if (enabled.length) {
    lines.push(
      "【专家配置】spawnAgent 可用 expert 参数按任务领域指定专家（传专家 id 或名称）：",
      ...enabled.map((expert) => `- ${expert.name}（id: ${expert.id}）：${expert.scope || "未填写适用任务"}`),
      "- 按任务领域选择专家；跨领域任务可拆成多个子任务分别指定不同专家；",
      // 专家模式开启时「必须派发」，这句话会与硬约束冲突，只在未开启时给出
      ...(expertMode
        ? ["- 没有匹配专家时用通用子 Agent（不传 expert），不要因此跳过派发。"]
        : ["- 没有合适专家时直接用通用子 Agent；简单任务不必拆分，也不要为了用专家而硬拆。"]),
      "- 专家只提供角色指令，工具与权限仍继承当前会话，不能绕过审批或扩大访问范围。",
    );
  }
  // 团队段只列成员可解析的团队；没有任何团队时不追加一行（保证无团队提示词与旧版逐字相同）
  const teamLines = teamRosterLines(teams ?? [], enabled);
  if (teamLines.length) {
    lines.push(
      "【专家团队】用户已定义以下团队（成员即上面的专家）：",
      ...teamLines,
      "- 按团队分工派活仍用 spawnAgent（expert 传成员 id 或名称），用 dependsOn 表达成员间依赖；",
      "- 任务跨两个以上领域、或需要有人并行取证/施工时，主动派给对口的团队成员；单人一轮就能做完的简单改动不要拆；",
      "- 拿不准要不要派、或成员之间方案有分歧时，先用 discuss 让相关成员讨论，再决定怎么派；",
      "- 团队只是成员集合：不扩大权限、不建独立 worktree、不改变并发上限与审批归属。",
    );
  }
  if (expertMode) {
    lines.push(
      "【本轮专家模式 · 派发是硬约束】用户已开启专家模式，本轮任务必须由专家子 Agent 承接：",
      "- 每个新任务都要先用 spawnAgent 把工作派给匹配的专家（传 expert），再基于它的结果交付并由你验收；简单任务也不例外。",
      "- 单领域任务交给一位专家；跨领域任务（≥2 个领域或 ≥3 个独立子任务）拆开分别派发，按依赖顺序或并行，可能修改同一文件的任务不要并行。",
      "- 计划模式同样要派只读专家做分析：写文件、终端与外部写操作在工具层被拒绝，子 Agent 继承同一限制，不要因此改为自己直接做。",
      "- 只有暂停、取消、回答问询不是新任务，不需要重新派发。",
      "- 没有匹配专家时用通用子 Agent，不要跳过派发；派发失败或当前运行时不支持时，明确说明原因，不要静默改成自己交付。",
      "- 专家与你拥有同样的工具能力（文件、终端、技能、MCP、联网搜索），权限按当前会话执行，不得借专家绕过审批。",
      "- 收尾必须核对专家产出（读代码、跑测试），不要只转述专家结论。",
    );
  }
  return lines.join("\n");
}

/**
 * 专家角色段：追加在子 Agent 职责前缀之后、父系统提示之前。
 * 只注入角色指令，不改变权限；角色指令不得覆盖会话规则。
 */
export function expertInstructions(expert: ExpertProfile): string {
  const body = expert.instructions.trim();
  return [
    `【专家角色：${expert.name}】`,
    expert.scope.trim() ? `适用任务：${expert.scope.trim()}` : "",
    body,
    "角色指令只约束工作方式，不提升权限：工具、审批与可访问范围仍按当前会话执行。",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

/** 子 Agent 系统提示词前缀 */
export function subAgentInstructions(spec: { name: string; parentSessionId: string }): string {
  return [
    `你是 Vela 主会话派生的子 Agent「${spec.name}」（父会话 ${spec.parentSessionId}）。`,
    "只完成分配给你的任务，不要扩权、不要 spawn 更多子 Agent、不要 git commit。",
    "优先只读探索与最小改动；修改必须用编辑工具落地。",
    "需要用户决策时可用 askUser；等待回答期间你不会被空闲超时杀掉，回答后自动继续。",
    "你可以使用以下面板工具，产出会汇总到主会话的共享面板并标注你的名字：",
    "- updateTasks：更新共享任务面板（条目会带上你的名字，与主 Agent 的清单合并展示）。",
    "- 启动常驻服务时通过工作区管理启动，使用保存的服务配方或 runTerminal 的 workspaceService 参数，状态和日志在工作区管理中查看。",
    "- webSearch：搜索结果会进入共享参考面板。",
    "写文件 / 终端 / 浏览器资源锁与主 Agent 共用，会自动串行化，不要为绕过锁做小动作。",
    "临时文件放到 ~/.vela/cache，禁止写入软件安装目录。",
    "结束时输出结构化摘要：结论、改动文件、验证结果、未解决问题。",
  ].join("\n");
}
