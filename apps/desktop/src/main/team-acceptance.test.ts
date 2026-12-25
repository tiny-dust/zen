/**
 * 独立验收（测试专家）：专家团队定义 + 提示词注入 + 界面契约。本期不含群聊。
 *
 * 覆盖：
 * - T1 团队 CRUD：创建/编辑/删除，重名、重 id、成员不存在、成员数越界被拒
 * - T2 成员引用：专家删除/停用后列表收窄、不足 2 人不返回、磁盘不被顺手改写
 * - T3 注入：有团队时含团队名与成员名；无团队时与改动前逐字相同（对照 HEAD 实现）
 * - T4 边界：团队不改权限模式 / 并发上限 / 审批归属（代码结构断言 + 配置传递）
 * - T5 容错：teams.json 损坏、半截 JSON 返回空且不回写
 * - T6 契约：preload / 主进程 / zen-api 三处 teams 通道与签名一致
 *
 * 只读验收：不改生产代码。若某条验收口径与实现不符，本文件保持失败以留证。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExpertProfile, ExpertTeam } from "@vela/shared";

const state = vi.hoisted(() => ({ root: "" }));
const ipc = vi.hoisted(() => ({
  invoke: vi.fn<(channel: string, payload?: unknown) => Promise<unknown[]>>(async () => []),
}));

vi.mock("./zen-dir", () => ({ zenRoot: () => state.root }));
vi.mock("electron", () => ({ ipcRenderer: { invoke: ipc.invoke } }));

import { multiAgentInstructions } from "@vela/agent-core";

import { saveExperts } from "./expert-store";
import { deleteTeam, loadTeams, saveTeams, validateTeam } from "./team-store";
import { teamsApi } from "../preload/teams";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../..");

function expert(id: string, overrides: Partial<ExpertProfile> = {}): ExpertProfile {
  return {
    id,
    name: `专家-${id}`,
    scope: "页面实现",
    instructions: "",
    model: null,
    enabled: true,
    ...overrides,
  };
}

function team(overrides: Partial<ExpertTeam> = {}): ExpertTeam {
  return {
    id: "team-1",
    name: "研发小组",
    memberIds: ["expert-a", "expert-b"],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function teamFile(): string {
  return join(state.root, "teams.json");
}

function readTeamFile(): string {
  return readFileSync(teamFile(), "utf8");
}

function storedTeams(): ExpertTeam[] {
  return JSON.parse(readTeamFile()) as ExpertTeam[];
}

async function seedExperts(...experts: ExpertProfile[]): Promise<void> {
  await saveExperts(experts);
}

/**
 * 改动前的实现：逐字复制自 `git show HEAD:packages/agent-core/src/multi-agent-instructions.ts`
 * （multiAgentInstructions 函数体，去掉了本次新增的 teams 参数与团队段）。
 * 用它作为 T3「无团队时提示词不变」的对照基线，不依赖开发自述。
 */
function legacyMultiAgentInstructions(experts?: ExpertProfile[], expertMode = false): string {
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
  const enabled = (experts ?? []).filter((item) => item.enabled);
  if (enabled.length) {
    lines.push(
      "【专家配置】spawnAgent 可用 expert 参数按任务领域指定专家（传专家 id 或名称）：",
      ...enabled.map((item) => `- ${item.name}（id: ${item.id}）：${item.scope || "未填写适用任务"}`),
      "- 按任务领域选择专家；跨领域任务可拆成多个子任务分别指定不同专家；",
      "- 没有合适专家时直接用通用子 Agent；简单任务不必拆分，也不要为了用专家而硬拆。",
      "- 专家只提供角色指令，工具与权限仍继承当前会话，不能绕过审批或扩大访问范围。",
    );
  }
  if (expertMode) {
    lines.push(
      "【本轮专家模式】用户已开启专家模式：",
      "- 先拆解任务，把开发工作按领域派给对应专家的子 Agent（spawnAgent 传 expert），主 Agent 负责计划、协调与验收。",
      "- 单领域任务交给一位专家；跨领域任务（≥2 个领域或 ≥3 个独立子任务）必须派发，按依赖顺序或并行，可能修改同一文件的任务不要并行。",
      "- 若当前处于计划模式，先给出派发计划并在批准后执行，不在计划阶段起子 Agent。",
      "- 没有合适专家时按普通流程执行，并在回复里说明原因；简单改动不必为用专家而硬拆。",
      "- 专家与你拥有同样的工具能力（文件、终端、技能、MCP、联网搜索），权限按当前会话执行，不得借专家绕过审批。",
      "- 收尾必须核对专家产出（读代码、跑测试），不要只转述专家结论。",
    );
  }
  return lines.join("\n");
}

describe("T1 团队 CRUD", () => {
  beforeEach(async () => {
    state.root = mkdtempSync(join(tmpdir(), "zen-team-accept-"));
    await seedExperts(expert("expert-a"), expert("expert-b"), expert("expert-c"));
  });

  afterEach(() => {
    rmSync(state.root, { recursive: true, force: true });
  });

  it("创建：落盘并可从列表读回", async () => {
    const saved = await saveTeams([team()]);

    expect(saved).toHaveLength(1);
    expect(storedTeams()).toHaveLength(1);
    expect(await loadTeams()).toEqual(saved);
  });

  it("编辑：按 id 整条替换名称与成员", async () => {
    await saveTeams([team()]);
    const edited = team({ name: "前端小组", memberIds: ["expert-a", "expert-c"] });

    const rows = await saveTeams([edited]);

    expect(rows[0]).toEqual(edited);
    expect(storedTeams()[0]).toEqual(edited);
    expect((await loadTeams())[0]!.memberIds).toEqual(["expert-a", "expert-c"]);
  });

  it("删除：只摘除指定 id，其余保留", async () => {
    await saveTeams([team(), team({ id: "team-2", name: "另一队" })]);

    const rows = await deleteTeam("team-1");

    expect(rows.map((item) => item.id)).toEqual(["team-2"]);
    expect(storedTeams().map((item) => item.id)).toEqual(["team-2"]);
  });

  it("重名被拒且不落盘", async () => {
    await saveTeams([team()]);

    await expect(
      saveTeams([team(), team({ id: "team-2" })]),
    ).rejects.toThrow("名称重复：研发小组");
    expect(storedTeams()).toHaveLength(1);
  });

  it("重复 id 被拒且不落盘", async () => {
    await saveTeams([team()]);

    await expect(
      saveTeams([team(), team({ name: "另一队" })]),
    ).rejects.toThrow("id 重复：team-1");
    expect(storedTeams()).toHaveLength(1);
  });

  it("成员不存在被拒且不落盘", async () => {
    await expect(
      saveTeams([team({ memberIds: ["expert-a", "expert-ghost"] })]),
    ).rejects.toThrow("成员不存在：expert-ghost");
    expect(() => readTeamFile()).toThrow();
  });

  it("成员数越界被拒：1 人与 7 人都落不了盘", async () => {
    await expect(saveTeams([team({ memberIds: ["expert-a"] })])).rejects.toThrow("成员需 2–6 人");
    await expect(
      saveTeams([
        team({
          memberIds: ["expert-a", "expert-b", "expert-c", "expert-d", "expert-e", "expert-f", "expert-g"],
        }),
      ]),
    ).rejects.toThrow("成员需 2–6 人");
    expect(() => readTeamFile()).toThrow();
  });

  it("重复成员被去重后按实际人数校验（3 个 id 含重复 → 2 人可保存）", async () => {
    const rows = await saveTeams([team({ memberIds: ["expert-a", "expert-a", "expert-b"] })]);

    expect(rows[0]!.memberIds).toEqual(["expert-a", "expert-b"]);
    expect(storedTeams()[0]!.memberIds).toEqual(["expert-a", "expert-b"]);
  });

  it("单条校验拒绝空 id / 空名称 / 缺成员列表", () => {
    expect(() => validateTeam({ id: "", name: "x", memberIds: ["a", "b"] })).toThrow("id 不能为空");
    expect(() => validateTeam({ id: "t", name: "  ", memberIds: ["a", "b"] })).toThrow("缺少名称");
    expect(() => validateTeam({ id: "t", name: "x" })).toThrow("缺少成员列表");
  });
});

describe("T2 成员引用收窄", () => {
  beforeEach(async () => {
    state.root = mkdtempSync(join(tmpdir(), "zen-team-accept-"));
    await seedExperts(expert("expert-a"), expert("expert-b"), expert("expert-c"));
  });

  afterEach(() => {
    rmSync(state.root, { recursive: true, force: true });
  });

  it("删除专家后列表收窄；不足 2 人不再返回；磁盘保持原配置", async () => {
    await saveTeams([team({ memberIds: ["expert-a", "expert-b", "expert-c"] })]);
    const before = readTeamFile();

    await seedExperts(expert("expert-a"), expert("expert-b"));
    expect((await loadTeams())[0]!.memberIds).toEqual(["expert-a", "expert-b"]);

    await seedExperts(expert("expert-a"));
    expect(await loadTeams()).toEqual([]);
    // 只读加载不得顺手重写 teams.json
    expect(readTeamFile()).toBe(before);
  });

  it("停用专家后列表自动收窄，剩余不足 2 人的团队不再返回", async () => {
    await saveTeams([team({ memberIds: ["expert-a", "expert-b", "expert-c"] })]);
    const before = readTeamFile();

    await seedExperts(expert("expert-a"), expert("expert-b"), expert("expert-c", { enabled: false }));

    // 验收口径：停用 = 不可用成员，列表应收窄到 2 人
    expect((await loadTeams())[0]?.memberIds).toEqual(["expert-a", "expert-b"]);
    // 再停用一个：剩余 1 人，团队不再返回
    await seedExperts(expert("expert-a"), expert("expert-b", { enabled: false }), expert("expert-c", { enabled: false }));
    expect(await loadTeams()).toEqual([]);
    expect(readTeamFile()).toBe(before);
  });
});

describe("T3 提示词注入", () => {
  const fe = expert("expert-fe", { name: "前端专家", scope: "页面实现；交互还原" });
  const be = expert("expert-be", { name: "后端专家", scope: "接口与数据模型" });
  const qa = expert("expert-qa", { name: "测试专家", scope: "用例与验收", enabled: false });
  const devTeam = team({ name: "研发小组", memberIds: ["expert-fe", "expert-be"] });

  it("无团队时与改动前逐字相同（对照 HEAD 实现；专家模式文案已升级，只比对未开启的输入）", () => {
    const cases: Array<[ExpertProfile[] | undefined, boolean]> = [
      [undefined, false],
      [[], false],
      [[fe, be], false],
    ];
    for (const [experts, expertMode] of cases) {
      const actual = multiAgentInstructions(experts, expertMode, undefined);
      expect(actual).toBe(legacyMultiAgentInstructions(experts, expertMode));
      // 显式空数组同样不得新增任何团队行
      expect(multiAgentInstructions(experts, expertMode, [])).toBe(
        legacyMultiAgentInstructions(experts, expertMode),
      );
    }
  });

  it("团队全部成员不可解析时不注入团队段", () => {
    const gone = team({ memberIds: ["expert-deleted-1", "expert-deleted-2"] });
    const deleted = multiAgentInstructions([fe, be], true, [gone]);
    expect(deleted).not.toContain("【专家团队】");
    expect(deleted).toContain("【本轮专家模式");
    // 只有 1 名可用成员：整队不展示
    const halfDisabled = team({ memberIds: ["expert-fe", "expert-qa"] });
    expect(multiAgentInstructions([fe, be, qa], true, [halfDisabled])).not.toContain("【专家团队】");
  });

  it("有团队时含团队名、成员名、人数与团队指令，且插在专家配置之后", () => {
    const withInstructions = { ...devTeam, instructions: "前端先出接口消费顺序，后端再补契约" };
    const text = multiAgentInstructions([fe, be], true, [withInstructions]);

    expect(text).toContain("【专家团队】");
    expect(text).toContain("研发小组（2 人）：前端专家（页面实现）、后端专家（接口与数据模型）");
    expect(text).toContain("团队指令：前端先出接口消费顺序，后端再补契约");
    // 原专家段与专家模式段均保留，团队段夹在两者之间
    const expertAt = text.indexOf("【专家配置】");
    const teamAt = text.indexOf("【专家团队】");
    const modeAt = text.indexOf("【本轮专家模式");
    expect(expertAt).toBeGreaterThanOrEqual(0);
    expect(teamAt).toBeGreaterThan(expertAt);
    expect(modeAt).toBeGreaterThan(teamAt);
  });

  it("成员停用后按可用成员渲染，人数取可用人数", () => {
    const mixed = team({ name: "混合小组", memberIds: ["expert-fe", "expert-be", "expert-qa"] });
    const text = multiAgentInstructions([fe, be, qa], false, [mixed]);

    expect(text).toContain("混合小组（2 人）");
    expect(text).not.toContain("测试专家（用例与验收）");
  });
});

describe("T4 边界：权限 / 并发 / 审批不受团队影响", () => {
  it("权限模式取自 agent 设置，团队只作提示词参数", () => {
    const runner = readFileSync(join(HERE, "agent-runner.ts"), "utf8");
    expect(runner).toMatch(/permissionMode:\s*agentSettings\.permissionMode/);
    // teams 在 runner 里只出现在：加载快照、传给 AgentSession 两处（导入用的是 loadTeams）
    const teamMentions = runner.match(/\bteams\b/g) ?? [];
    expect(teamMentions).toHaveLength(2);
    // 原生对话的团队不随专家模式开关。独立框架、受限后台任务和 Auto 只读决策阶段不加载团队。
    expect(runner).toContain("const nativeCollaboration = !localFramework && !request.taskScope && !phase.routeChoices;");
    expect(runner).toContain("const teams = !nativeCollaboration ? [] : await preparation.wait(() => loadTeams().catch(() => []));");
  });

  it("并发上限与调度器不读团队配置", () => {
    const orchestrator = readFileSync(
      join(REPO_ROOT, "packages/agent-core/src/multi-agent.ts"),
      "utf8",
    );
    expect(orchestrator).toContain("export const MAX_CONCURRENT_SUBAGENTS = 8;");
    expect(orchestrator).not.toMatch(/\bteams\b/);
    expect(orchestrator).not.toMatch(/ExpertTeam/);
  });

  it("审批闸与专家角色不读团队配置", () => {
    const gate = readFileSync(join(HERE, "approval-gate.ts"), "utf8");
    expect(gate).not.toMatch(/\bteams\b/);
    const instructions = readFileSync(
      join(REPO_ROOT, "packages/agent-core/src/multi-agent-instructions.ts"),
      "utf8",
    );
    // 团队段自己声明不改权限/并发/审批，避免模型据此扩权
    expect(instructions).toContain("团队只是成员集合：不扩大权限、不建独立 worktree、不改变并发上限与审批归属。");
  });
});

describe("T5 容错：损坏的 teams.json", () => {
  beforeEach(async () => {
    state.root = mkdtempSync(join(tmpdir(), "zen-team-accept-"));
    await seedExperts(expert("expert-a"), expert("expert-b"));
  });

  afterEach(() => {
    rmSync(state.root, { recursive: true, force: true });
  });

  const broken = [
    ["半截 JSON", '[{"id":"team-1","name":"研发'],
    ["完全非法", "{ not json"],
    ["合法 JSON 但非数组", '{"id":"team-1"}'],
    ["空文件", ""],
  ] as const;

  for (const [label, content] of broken) {
    it(`${label}：返回空列表且不回写覆盖`, async () => {
      writeFileSync(teamFile(), content, "utf8");

      await expect(loadTeams()).resolves.toEqual([]);
      expect(readTeamFile()).toBe(content);
    });
  }

  it("损坏文件上的删除操作不写盘（避免把可修复内容清空）", async () => {
    const content = '[{"id":"team-1","name":"研发';
    writeFileSync(teamFile(), content, "utf8");

    await expect(deleteTeam("team-1")).resolves.toEqual([]);
    expect(readTeamFile()).toBe(content);
  });

  it("单条非法只丢该条，合法条目仍可读", async () => {
    const content = JSON.stringify([team(), { id: "", name: "空 id" }, { id: "team-3", name: "坏成员", memberIds: ["expert-a"] }]);
    writeFileSync(teamFile(), content, "utf8");

    expect((await loadTeams()).map((item) => item.id)).toEqual(["team-1"]);
    expect(readTeamFile()).toBe(content);
  });
});

describe("T6 界面契约", () => {
  beforeEach(() => {
    ipc.invoke.mockClear();
  });

  it("preload 三个方法调用 teams:list / teams:save / teams:delete 并透传参数", async () => {
    const rows = [team()];
    ipc.invoke.mockResolvedValueOnce(rows);
    await expect(teamsApi.teams.list()).resolves.toEqual(rows);
    expect(ipc.invoke).toHaveBeenLastCalledWith("teams:list");

    ipc.invoke.mockResolvedValueOnce(rows);
    await expect(teamsApi.teams.save(rows)).resolves.toEqual(rows);
    expect(ipc.invoke).toHaveBeenLastCalledWith("teams:save", rows);

    ipc.invoke.mockResolvedValueOnce([]);
    await expect(teamsApi.teams.delete("team-1")).resolves.toEqual([]);
    expect(ipc.invoke).toHaveBeenLastCalledWith("teams:delete", "team-1");
  });

  it("preload / 主进程 / zen-api 的通道与签名一致", () => {
    const channels = (file: string, pattern: RegExp): string[] =>
      [...readFileSync(file, "utf8").matchAll(pattern)].map((match) => match[1]!).sort();

    const preload = channels(
      join(HERE, "../preload/teams.ts"),
      /ipcRenderer\.invoke\("([^"]+)"/g,
    );
    const main = channels(join(HERE, "team-ipc.ts"), /ipcMain\.handle\("([^"]+)"/g);

    expect(preload).toEqual(["teams:delete", "teams:list", "teams:save"]);
    expect(main).toEqual(preload);

    const zenApi = readFileSync(join(REPO_ROOT, "apps/ui/src/types/zen-api.ts"), "utf8");
    expect(zenApi).toContain("list(): Promise<ExpertTeam[]>;");
    expect(zenApi).toContain("save(teams: ExpertTeam[]): Promise<ExpertTeam[]>;");
    expect(zenApi).toContain("delete(id: string): Promise<ExpertTeam[]>;");

    // 渲染层声明与 preload 实现必须同名同参：注册的 IPC 入口由 index.ts 统一挂载
    const preloadIndex = readFileSync(join(HERE, "../preload/index.ts"), "utf8");
    expect(preloadIndex).toContain("...teamsApi");
    const mainIndex = readFileSync(join(HERE, "index.ts"), "utf8");
    expect(mainIndex).toContain("registerTeamIpc()");
  });
});
