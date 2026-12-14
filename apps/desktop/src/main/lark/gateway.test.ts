import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const { cliState, authState, spawnMock, execFileMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  execFileMock: vi.fn(),
  cliState: { path: null as string | null },
  authState: {
    snapshot: {
      cliInstalled: true,
      available: false,
      version: null,
      appId: null,
      brand: null,
      botReady: false,
      userOpenId: null,
      userName: null,
      userAvatarUrl: null,
      error: "未登录",
    } as unknown,
  },
}));

// gateway.start() 默认走真实 cli/auth 探测：测试里替身化，避免拉起真实子进程
vi.mock("./cli", () => ({ resolveLarkCliPath: () => cliState.path }));
vi.mock("./auth", () => ({ readLarkAuthSnapshot: vi.fn(async () => authState.snapshot) }));
// 默认 spawn/execFile 封装（defaultSpawnEvents/defaultSendMessage/defaultUpdateCard）走替身
vi.mock("node:child_process", () => ({ spawn: spawnMock, execFile: execFileMock }));

import {
  applyAskReply,
  buildAskActionValue,
  buildAskAnsweredCard,
  buildAskPushCard,
  buildAskPushText,
  buildBranchesReply,
  buildCmdActionValue,
  buildHelpReply,
  buildMenuCard,
  buildProjectCandidatesReply,
  buildProjectCommandUsage,
  buildProjectsReply,
  buildSessionsReply,
  buildSessionDoneCard,
  buildStatusReply,
  collectSessionSummaries,
  expandQuickCommand,
  extractCardAskAction,
  extractCardCommand,
  eventNotSubscribedError,
  formatRelativeTime,
  isHandleableLarkEvent,
  LarkGateway,
  LarkMessageDeduper,
  mapOptionAnswer,
  mapRunStateToLarkState,
  matchProjectSummaries,
  parseAskActionValue,
  parseCardActionLine,
  parseCmdActionValue,
  parseLarkCommand,
  parseLarkEventLine,
  parseProjectCommand,
  parseQuickCommand,
  summarizeSendError,
} from "./gateway";
import type {
  LarkCard2,
  LarkCardActionRecord,
  LarkEventRecord,
  LarkPendingAsk,
} from "./gateway";

import type { LarkProjectSummary, SessionRecord, WorkspaceGroup } from "@vela/shared";

const NOW = 1_700_000_000_000;

function sessionOf(overrides: Partial<SessionRecord> & Pick<SessionRecord, "id" | "title">): SessionRecord {
  return {
    workspaceId: null,
    draft: "",
    pinned: false,
    archived: false,
    createdAt: NOW - 100_000,
    updatedAt: NOW - 100_000,
    ...overrides,
  };
}

function groupOf(sessions: SessionRecord[]): WorkspaceGroup {
  return {
    id: "w1",
    name: "workspace",
    path: "/tmp/ws",
    kind: "workspace",
    pinned: false,
    archived: false,
    createdAt: NOW - 1_000_000,
    sessions,
  };
}

function eventOf(overrides: Partial<LarkEventRecord>): LarkEventRecord {
  return {
    messageId: "om_xxx",
    chatId: "oc_xxx",
    chatType: "p2p",
    messageType: "text",
    senderId: "ou_allowed",
    senderType: "user",
    content: "列表",
    ...overrides,
  };
}

function pendingOf(overrides: Partial<LarkPendingAsk> & Pick<LarkPendingAsk, "askId" | "seq">): LarkPendingAsk {
  return {
    sessionId: "s1",
    sessionTitle: "重构登录模块",
    question: {
      askId: overrides.askId,
      toolCallId: "tc1",
      question: "选择哪个方案？",
      options: [],
      allowFreeText: true,
    },
    ...overrides,
  } as LarkPendingAsk;
}

describe("指令解析与会话状态映射", () => {
  it("parseLarkCommand：全等匹配、去空白、大小写不敏感", () => {
    expect(parseLarkCommand("列表")).toBe("sessions");
    expect(parseLarkCommand(" 列表 ")).toBe("sessions");
    expect(parseLarkCommand("Sessions")).toBe("sessions");
    expect(parseLarkCommand("状态")).toBe("status");
    expect(parseLarkCommand("STATUS")).toBe("status");
    expect(parseLarkCommand("帮助")).toBe("help");
    expect(parseLarkCommand("Help")).toBe("help");
    expect(parseLarkCommand("列表一下")).toBeNull();
    expect(parseLarkCommand("")).toBeNull();
  });

  it("mapRunStateToLarkState：inserting→running，paused/审批/提问优先，无对象→空闲", () => {
    expect(mapRunStateToLarkState(null)).toBe("idle");
    expect(mapRunStateToLarkState({ runActive: true, paused: true, waitingApproval: false, waitingAskCount: 0, inserting: true })).toBe("running");
    expect(mapRunStateToLarkState({ runActive: true, paused: true, waitingApproval: false, waitingAskCount: 0, inserting: false })).toBe("paused");
    expect(mapRunStateToLarkState({ runActive: true, paused: false, waitingApproval: true, waitingAskCount: 0, inserting: false })).toBe("waiting-approval");
    expect(mapRunStateToLarkState({ runActive: true, paused: false, waitingApproval: false, waitingAskCount: 2, inserting: false })).toBe("waiting-ask");
    expect(mapRunStateToLarkState({ runActive: true, paused: false, waitingApproval: false, waitingAskCount: 0, inserting: false })).toBe("running");
    // run 已结束的残留会话对象按空闲展示（「状态」指令不列）
    expect(mapRunStateToLarkState({ runActive: false, paused: false, waitingApproval: false, waitingAskCount: 0, inserting: false })).toBe("idle");
  });

  it("collectSessionSummaries：拍平 + 过滤归档 + 倒序 + limit", () => {
    const groups = [
      groupOf([
        sessionOf({ id: "s1", title: "旧会话", updatedAt: NOW - 90_000 }),
        sessionOf({ id: "s2", title: "新会话", updatedAt: NOW - 10_000 }),
        sessionOf({ id: "s3", title: "已归档", archived: true, updatedAt: NOW - 1_000 }),
      ]),
      groupOf([sessionOf({ id: "s4", title: "另一工作区", updatedAt: NOW - 50_000 })]),
    ];
    const summaries = collectSessionSummaries(groups, () => "running", 2);
    expect(summaries.map((item) => item.id)).toEqual(["s2", "s4"]);
    expect(summaries[0]).toMatchObject({ title: "新会话", state: "running" });
  });

  it("formatRelativeTime：分钟/小时/天", () => {
    expect(formatRelativeTime(NOW - 30_000, NOW)).toBe("刚刚");
    expect(formatRelativeTime(NOW - 3 * 60_000, NOW)).toBe("3 分钟前");
    expect(formatRelativeTime(NOW - 5 * 3_600_000, NOW)).toBe("5 小时前");
    expect(formatRelativeTime(NOW - 2 * 86_400_000, NOW)).toBe("2 天前");
  });

  it("buildSessionsReply / buildStatusReply 文案", () => {
    const summaries = [
      { id: "s1", title: "会话 A", state: "running" as const, updatedAt: NOW - 60_000 },
      { id: "s2", title: "会话 B", state: "waiting-ask" as const, updatedAt: NOW - 3_600_000 },
      { id: "s3", title: "会话 C", state: "idle" as const, updatedAt: NOW - 86_400_000 },
    ];
    const list = buildSessionsReply(summaries, NOW);
    expect(list).toContain("会话 A · 运行中 · 1 分钟前");
    expect(list).toContain("会话 B · 等待回答 · 1 小时前");

    const status = buildStatusReply(summaries, (id) => (id === "s2" ? "选择哪个方案？" : null), NOW);
    expect(status).toContain("会话 B · 等待回答");
    expect(status).toContain("❓ 选择哪个方案？");
    // 空闲会话不进状态回复
    expect(status).not.toContain("会话 C");
    expect(buildStatusReply([], () => null, NOW)).toContain("没有运行中的会话");
  });
});

describe("问询回复解析", () => {
  it("mapOptionAnswer：纯数字/逗号顿号分隔命中选项 → 顿号拼接（镜像 UI 多选提交）", () => {
    const options = ["方案 A", "方案 B", "方案 C"];
    expect(mapOptionAnswer("2", options)).toBe("方案 B");
    expect(mapOptionAnswer("1,2", options)).toBe("方案 A、方案 B");
    expect(mapOptionAnswer("1、3", options)).toBe("方案 A、方案 C");
    expect(mapOptionAnswer("1，2", options)).toBe("方案 A、方案 B");
    expect(mapOptionAnswer("9", options)).toBeNull();
    expect(mapOptionAnswer("1、x", options)).toBeNull();
    expect(mapOptionAnswer("采用方案 A", options)).toBeNull();
    expect(mapOptionAnswer("2", [])).toBeNull();
  });

  it("无待答 → 提示没有待回答问询", () => {
    const resolveAsk = vi.fn(() => true);
    const result = applyAskReply("随便答", [], resolveAsk);
    expect(result.reply).toContain("没有待回答的问询");
    expect(result.resolvedAskIds).toHaveLength(0);
    expect(resolveAsk).not.toHaveBeenCalled();
  });

  it("单条待答 → 整段文本为答案", () => {
    const resolveAsk = vi.fn(() => true);
    const pending = [pendingOf({ askId: "a1", seq: 5 })];
    const result = applyAskReply("采用方案 A，尽快上线", pending, resolveAsk);
    expect(resolveAsk).toHaveBeenCalledWith("a1", "采用方案 A，尽快上线");
    expect(result.resolvedAskIds).toEqual(["a1"]);
    expect(result.reply).toContain("✅ 已回答");
  });

  it("单条待答 + 数字答案命中选项 → 换成选项文本", () => {
    const resolveAsk = vi.fn(() => true);
    const entry = pendingOf({ askId: "a1", seq: 1 });
    entry.question.options = [{ label: "方案 A" }, { label: "方案 B" }];
    const result = applyAskReply("2", [entry], resolveAsk);
    expect(resolveAsk).toHaveBeenCalledWith("a1", "方案 B");
    expect(result.resolvedAskIds).toEqual(["a1"]);
  });

  it("多条待答 → 无 #N 前缀时列出待答序号", () => {
    const resolveAsk = vi.fn(() => true);
    const pending = [
      pendingOf({ askId: "a1", seq: 3 }),
      pendingOf({
        askId: "a2",
        seq: 7,
        question: { askId: "a2", toolCallId: "t", question: "部署到哪个环境？", options: [], allowFreeText: true },
      }),
    ];
    const result = applyAskReply("staging", pending, resolveAsk);
    expect(result.reply).toContain("#3");
    expect(result.reply).toContain("#7");
    expect(result.reply).toContain("#序号");
    expect(resolveAsk).not.toHaveBeenCalled();
    expect(result.resolvedAskIds).toHaveLength(0);
  });

  it("多条待答 → #N 前缀路由到对应问询，前缀后的文本为答案", () => {
    const resolveAsk = vi.fn(() => true);
    const pending = [
      pendingOf({ askId: "a1", seq: 3 }),
      pendingOf({ askId: "a2", seq: 7 }),
    ];
    const result = applyAskReply("#7 部署到 staging", pending, resolveAsk);
    expect(resolveAsk).toHaveBeenCalledWith("a2", "部署到 staging");
    expect(result.resolvedAskIds).toEqual(["a2"]);
  });

  it("多条待答 → 未知序号提示且不写回", () => {
    const resolveAsk = vi.fn(() => true);
    const pending = [pendingOf({ askId: "a1", seq: 3 }), pendingOf({ askId: "a2", seq: 5 })];
    const result = applyAskReply("#9 hello", pending, resolveAsk);
    expect(result.reply).toContain("#9 不是当前待答问询");
    expect(resolveAsk).not.toHaveBeenCalled();
  });

  it("多条待答 → 裸 #N 等价于选项编号", () => {
    const resolveAsk = vi.fn(() => true);
    const entry = pendingOf({ askId: "a1", seq: 2 });
    entry.question.options = [{ label: "选项一" }, { label: "选项二" }, { label: "选项三" }];
    const result = applyAskReply("#2", [entry, pendingOf({ askId: "a2", seq: 5 })], resolveAsk);
    expect(resolveAsk).toHaveBeenCalledWith("a1", "选项二");
    expect(result.resolvedAskIds).toEqual(["a1"]);
  });

  it("askId 失效（resolveAsk 返回 false）→ 进 invalidAskIds 且回复失效提示", () => {
    const resolveAsk = vi.fn(() => false);
    const pending = [pendingOf({ askId: "a1", seq: 1 })];
    const result = applyAskReply("答案", pending, resolveAsk);
    expect(result.resolvedAskIds).toHaveLength(0);
    expect(result.invalidAskIds).toEqual(["a1"]);
    expect(result.reply).toContain("失效");
  });
});

describe("问询推送文案", () => {
  it("单条待答：标题 + agentName + 编号选项 + 直接回复尾注", () => {
    const entry = pendingOf({ askId: "a1", seq: 4 });
    entry.question.agentName = "主进程飞书桥接";
    entry.question.options = [{ label: "方案 A" }, { label: "方案 B" }];
    const text = buildAskPushText(entry, 1);
    expect(text).toContain("🔔 Vela 问询 · 重构登录模块");
    expect(text).toContain("来自 主进程飞书桥接");
    expect(text).toContain("1. 方案 A");
    expect(text).toContain("2. 方案 B");
    expect(text).toContain("直接回复文字或选项编号即可");
    expect(text).not.toContain("#4 <答案>");
  });

  it("multiSelect 注明编号组合；多条待答换成 #序号 尾注", () => {
    const entry = pendingOf({ askId: "a1", seq: 2 });
    entry.question.options = [{ label: "A" }, { label: "B" }, { label: "C" }];
    entry.question.multiSelect = true;
    expect(buildAskPushText(entry, 1)).toContain("可多选");
    expect(buildAskPushText(entry, 3)).toContain("多个问询待回答：回复 #序号 开头，如 #2 <答案>");
  });

  it("文案与卡片按选项等级展示徽标；未标注的选项不带后缀", () => {
    const entry = pendingOf({ askId: "a1", seq: 1 });
    entry.question.options = [
      { label: "方案 A", priority: "strong" },
      { label: "方案 B" },
    ];
    expect(buildAskPushText(entry, 1)).toContain("1. 方案 A（强烈推荐）");
    expect(buildAskPushText(entry, 1)).toContain("2. 方案 B\n");
    expect(JSON.stringify(buildAskPushCard(entry, 1))).toContain("强烈推荐");
  });
});

describe("NDJSON 行解析与过滤", () => {
  it("parseLarkEventLine：合法行 → 记录；坏行/空行/缺 message_id → null", () => {
    const line = JSON.stringify({
      message_id: "om_1",
      chat_id: "oc_1",
      chat_type: "p2p",
      message_type: "text",
      sender_id: "ou_1",
      sender_type: "user",
      content: "状态",
      create_time: "1700000000000",
    });
    expect(parseLarkEventLine(line)).toMatchObject({ messageId: "om_1", content: "状态" });
    expect(parseLarkEventLine("  ")).toBeNull();
    expect(parseLarkEventLine("这不是 JSON")).toBeNull();
    expect(parseLarkEventLine("[1,2,3]")).toBeNull();
    expect(parseLarkEventLine(JSON.stringify({ chat_id: "oc_1" }))).toBeNull();
  });

  it("isHandleableLarkEvent：bot 消息 / 非 text / 非 p2p / 非白名单用户 / 未配置 open_id 全部拒绝", () => {
    const allowed = "ou_allowed";
    expect(isHandleableLarkEvent(eventOf({}), allowed)).toBe(true);
    expect(isHandleableLarkEvent(eventOf({ senderType: "bot" }), allowed)).toBe(false);
    expect(isHandleableLarkEvent(eventOf({ messageType: "image" }), allowed)).toBe(false);
    expect(isHandleableLarkEvent(eventOf({ chatType: "group" }), allowed)).toBe(false);
    expect(isHandleableLarkEvent(eventOf({ senderId: "ou_other" }), allowed)).toBe(false);
    expect(isHandleableLarkEvent(eventOf({}), null)).toBe(false);
  });

  it("LarkMessageDeduper：重复忽略，超 200 条 FIFO 淘汰最早记录", () => {
    const deduper = new LarkMessageDeduper(200);
    expect(deduper.firstSeen("m1")).toBe(true);
    expect(deduper.firstSeen("m1")).toBe(false);
    for (let i = 0; i < 200; i += 1) {
      deduper.firstSeen(`bulk-${i}`);
    }
    // m1 已被挤出窗口：再次出现按首次处理
    expect(deduper.firstSeen("m1")).toBe(true);
  });
});

// ---------- 项目/分支/提交指令 ----------

function projectOf(overrides: Partial<LarkProjectSummary> & Pick<LarkProjectSummary, "id" | "name" | "path">): LarkProjectSummary {
  return {
    lastActiveAt: NOW - 60_000,
    ...overrides,
  };
}

describe("项目/分支/提交指令解析与文案", () => {
  it("parseLarkCommand：项目/projects 全等匹配", () => {
    expect(parseLarkCommand("项目")).toBe("projects");
    expect(parseLarkCommand("Projects")).toBe("projects");
    expect(parseLarkCommand("项目 列表")).toBeNull();
  });

  it("parseProjectCommand：四种带参数指令与大小写不敏感", () => {
    expect(parseProjectCommand("对话 zen 修复登录 bug")).toEqual({
      kind: "chat",
      project: "zen",
      arg: "修复登录 bug",
    });
    expect(parseProjectCommand("Chat web 重构页面")).toEqual({
      kind: "chat",
      project: "web",
      arg: "重构页面",
    });
    expect(parseProjectCommand("分支 zen")).toEqual({ kind: "branches", project: "zen", arg: "" });
    expect(parseProjectCommand("分支 my project")).toEqual({
      kind: "branches",
      project: "my project",
      arg: "",
    });
    expect(parseProjectCommand("切换 zen feature/login")).toEqual({
      kind: "checkout",
      project: "zen",
      arg: "feature/login",
    });
    expect(parseProjectCommand("提交 zen 修复空指针")).toEqual({
      kind: "commit",
      project: "zen",
      arg: "修复空指针",
    });
    expect(parseProjectCommand("  对话   zen   消息内容 ")).toEqual({
      kind: "chat",
      project: "zen",
      arg: "消息内容",
    });
    // 非指令 / 裸指令词
    expect(parseProjectCommand("帮我看看这个报错")).toBeNull();
    expect(parseProjectCommand("普通句子 提交")).toBeNull();
  });

  it("parseProjectCommand：缺第二参数时 arg 为空字符串（由执行层回用法提示）", () => {
    expect(parseProjectCommand("对话")).toEqual({ kind: "chat", project: "", arg: "" });
    expect(parseProjectCommand("对话 zen")).toEqual({ kind: "chat", project: "zen", arg: "" });
    expect(parseProjectCommand("切换 zen")).toEqual({ kind: "checkout", project: "zen", arg: "" });
    expect(parseProjectCommand("提交")).toEqual({ kind: "commit", project: "", arg: "" });
  });

  it("matchProjectSummaries：名称与路径末段包含匹配、大小写不敏感", () => {
    const projects = [
      projectOf({ id: "w1", name: "zen", path: "/Users/r/Self/zen" }),
      projectOf({ id: "w2", name: "Web Console", path: "/Users/r/Company/zen-console" }),
    ];
    expect(matchProjectSummaries("zen", projects).map((p) => p.id)).toEqual(["w1", "w2"]);
    expect(matchProjectSummaries("web", projects).map((p) => p.id)).toEqual(["w2"]);
    expect(matchProjectSummaries("CONSOLE", projects).map((p) => p.id)).toEqual(["w2"]);
    expect(matchProjectSummaries("不存在", projects)).toHaveLength(0);
    expect(matchProjectSummaries("", projects)).toHaveLength(0);
  });

  it("buildProjectsReply / buildProjectCandidatesReply / buildBranchesReply 文案", () => {
    const projects = [
      projectOf({ id: "w1", name: "zen", path: "/Users/r/Self/zen", lastActiveAt: NOW - 60_000 }),
      projectOf({ id: "w2", name: "web", path: "/Users/r/Work/web", lastActiveAt: NOW - 2 * 86_400_000 }),
    ];
    const list = buildProjectsReply(projects, NOW);
    expect(list).toContain("📂 Vela 项目");
    expect(list).toContain("1. zen · /Users/r/Self/zen · 1 分钟前");
    expect(list).toContain("2. web · /Users/r/Work/web · 2 天前");
    expect(buildProjectsReply([], NOW)).toContain("暂无工作区");

    const candidates = buildProjectCandidatesReply("zen", projects, NOW);
    expect(candidates).toContain("有多个");
    expect(candidates).toContain("1. zen");
    expect(buildProjectCandidatesReply("zzz", [], NOW)).toContain("未找到");

    const branches = buildBranchesReply(projects[0]!, { current: "main", branches: ["main", "dev", "feature/x"] });
    expect(branches).toContain("🌿 zen 的本地分支");
    expect(branches).toContain("• main ← 当前");
    expect(branches).toContain("• feature/x");
    expect(buildBranchesReply(projects[0]!, { current: "", branches: [] })).toContain("没有本地分支");
  });

  it("buildProjectCommandUsage / buildHelpReply 覆盖新指令", () => {
    expect(buildProjectCommandUsage("chat")).toContain("对话 <项目名> <消息>");
    expect(buildProjectCommandUsage("branches")).toContain("分支 <项目名>");
    expect(buildProjectCommandUsage("checkout")).toContain("切换 <项目名> <分支名>");
    expect(buildProjectCommandUsage("commit")).toContain("提交 <项目名> <说明>");
    const help = buildHelpReply();
    expect(help).toContain("项目 / projects");
    expect(help).toContain("对话 <项目名> <消息> / chat");
    expect(help).toContain("分支 <项目名> / branches");
    expect(help).toContain("切换 <项目名> <分支名> / checkout");
    expect(help).toContain("提交 <项目名> <说明> / commit");
  });
});

/** 构造带 mock 发送通道的网关：绕过真实 lark-cli，捕获出站 markdown/卡片/接收者 */
function gatewayOf(deps: Partial<ConstructorParameters<typeof LarkGateway>[0]> = {}) {
  const sent: string[] = [];
  const cards: Array<Record<string, unknown>> = [];
  const recipients: string[] = [];
  const gateway = new LarkGateway({
    listSessions: () => [],
    resolveAsk: () => false,
    onStateChange: () => undefined,
    sendMessage: async (_cli, openId, markdown, cardJson) => {
      sent.push(markdown);
      recipients.push(openId);
      if (cardJson) {
        cards.push(JSON.parse(cardJson) as Record<string, unknown>);
      }
      return `om_${sent.length}`;
    },
    ...deps,
  });
  // sendMarkdown 需要 cliPath + allowedOpenId 才会走 deps.sendMessage
  (gateway as unknown as { cliPath: string }).cliPath = "lark-cli-stub";
  (gateway as unknown as { allowedOpenId: string }).allowedOpenId = "ou_allowed";
  // pushAsk/onSessionDone 等推送仅在非 off 态生效：默认置 ready（真实路径由 start() 拉起）
  (gateway as unknown as { state: string }).state = "ready";
  return { gateway, sent, cards, recipients };
}

describe("带参数指令执行（mock deps）", () => {
  it("项目指令 → 输出项目清单", async () => {
    const { gateway, sent } = gatewayOf({
      listProjects: () => [projectOf({ id: "w1", name: "zen", path: "/tmp/zen" })],
    });
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText("项目");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("📂 Vela 项目");
    expect(sent[0]).toContain("zen · /tmp/zen");
  });

  it("对话指令：唯一命中 → 先回「已开始」再启动；启动失败补失败提示", async () => {
    const startChat = vi.fn(async () => ({ ok: false, error: "session not found" }));
    const { gateway, sent } = gatewayOf({
      listProjects: () => [projectOf({ id: "w1", name: "zen", path: "/tmp/zen" })],
      startChat,
    });
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText(
      "对话 zen 修复登录 bug",
    );
    expect(startChat).toHaveBeenCalledWith("/tmp/zen", "修复登录 bug");
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain("已在「zen」开始新会话");
    expect(sent[0]).toContain("修复登录 bug");
    expect(sent[1]).toContain("会话启动失败");
  });

  it("对话指令：项目名歧义 → 列候选且不启动；未命中 → 未找到提示", async () => {
    const startChat = vi.fn();
    const projects = () => [
      projectOf({ id: "w1", name: "zen", path: "/tmp/zen" }),
      projectOf({ id: "w2", name: "zen-demo", path: "/tmp/zen-demo" }),
    ];
    const ambiguous = gatewayOf({ listProjects: projects, startChat });
    await (ambiguous.gateway as unknown as { handleText(text: string): Promise<void> }).handleText(
      "对话 zen 你好",
    );
    expect(startChat).not.toHaveBeenCalled();
    expect(ambiguous.sent[0]).toContain("有多个");
    expect(ambiguous.sent[0]).toContain("zen-demo");

    const missing = gatewayOf({ listProjects: () => [], startChat });
    await (missing.gateway as unknown as { handleText(text: string): Promise<void> }).handleText(
      "对话 zen 你好",
    );
    expect(missing.sent[0]).toContain("未找到匹配「zen」的项目");
  });

  it("对话/切换/提交缺参数 → 用法提示", async () => {
    const cases: Array<[string, string]> = [
      ["对话", "对话 <项目名> <消息>"],
      ["切换 zen", "切换 <项目名> <分支名>"],
      ["提交", "提交 <项目名> <说明>"],
      ["分支", "分支 <项目名>"],
    ];
    for (const [text, usage] of cases) {
      const { gateway, sent } = gatewayOf();
      await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText(text);
      expect(sent[0]).toContain(usage);
    }
  });

  it("分支指令 → 列本地分支并标当前；切换脏工作区 → 拒绝并提示先提交", async () => {
    const listBranches = vi.fn(async () => ({ current: "main", branches: ["main", "dev"] }));
    const { gateway, sent } = gatewayOf({
      listProjects: () => [projectOf({ id: "w1", name: "zen", path: "/tmp/zen" })],
      listBranches,
    });
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText("分支 zen");
    expect(listBranches).toHaveBeenCalledWith("/tmp/zen");
    expect(sent[0]).toContain("• main ← 当前");

    const checkoutBranch = vi.fn(async () => ({
      ok: false,
      dirty: true,
      error: "工作区有未提交变更：\n M src/a.ts",
    }));
    const dirty = gatewayOf({
      listProjects: () => [projectOf({ id: "w1", name: "zen", path: "/tmp/zen" })],
      checkoutBranch,
    });
    await (dirty.gateway as unknown as { handleText(text: string): Promise<void> }).handleText(
      "切换 zen dev",
    );
    expect(checkoutBranch).toHaveBeenCalledWith("/tmp/zen", "dev");
    expect(dirty.sent[0]).toContain("有未提交变更，已拒绝切换分支");
    expect(dirty.sent[0]).toContain("提交 zen <说明>");
  });

  it("提交指令：成功回执摘要；无变更提示；缺省说明用默认文案", async () => {
    const commitProject = vi.fn(async (_path: string, message: string) => {
      expect(message).toBe("修复空指针");
      return { ok: true, summary: "abc1234 修复空指针\n 1 file changed" };
    });
    const { gateway, sent } = gatewayOf({
      listProjects: () => [projectOf({ id: "w1", name: "zen", path: "/tmp/zen" })],
      commitProject,
    });
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText(
      "提交 zen 修复空指针",
    );
    expect(sent[0]).toContain("已提交（zen）");
    expect(sent[0]).toContain("abc1234 修复空指针");

    const clean = gatewayOf({
      listProjects: () => [projectOf({ id: "w1", name: "zen", path: "/tmp/zen" })],
      commitProject: vi.fn(async () => ({ ok: false, clean: true, error: "没有可提交的变更" })),
    });
    await (clean.gateway as unknown as { handleText(text: string): Promise<void> }).handleText(
      "提交 zen 无所谓",
    );
    expect(clean.sent[0]).toContain("没有可提交的变更");

    const defaulted = gatewayOf({
      listProjects: () => [projectOf({ id: "w1", name: "zen", path: "/tmp/zen" })],
      commitProject: vi.fn(async (_path: string, message: string) => {
        expect(message).toBe("Vela 飞书提交");
        return { ok: true, summary: "ok" };
      }),
    });
    await (defaulted.gateway as unknown as { handleText(text: string): Promise<void> }).handleText(
      "提交 zen",
    );
  });

  it("对话启动的会话 done → 微任务里推送最终助手回复摘要", async () => {
    vi.useFakeTimers();
    try {
      const finalAssistantReply = vi.fn(() => "已修复登录 bug，改动见 src/auth.ts");
      const { gateway, sent } = gatewayOf({
        listProjects: () => [projectOf({ id: "w1", name: "zen", path: "/tmp/zen" })],
        startChat: async () => ({ ok: true, sessionId: "s9", title: "修复登录 bug" }),
        finalAssistantReply,
      });
      await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText(
        "对话 zen 修复登录 bug",
      );
      gateway.trackSession("s9", "修复登录 bug");
      gateway.onSessionDone("s9");
      // emitTo 同步落库后微任务推送
      await Promise.resolve();
      await Promise.resolve();
      expect(finalAssistantReply).toHaveBeenCalledWith("s9");
      const last = sent[sent.length - 1] ?? "";
      expect(last).toContain("修复登录 bug 已完成");
      expect(last).toContain("已修复登录 bug，改动见 src/auth.ts");
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------- 卡片推送（interactive card）与降级 ----------

describe("卡片构建（纯函数）", () => {
  it("buildAskPushCard：表单式问询卡——header=会话名（wathet），form 含 select/input/确认取消按钮", () => {
    const entry = pendingOf({ askId: "a1", seq: 4 });
    entry.question.agentName = "主进程飞书桥接";
    entry.question.options = [{ label: "方案 A" }, { label: "方案 B" }];
    const card = buildAskPushCard(entry, 1);
    expect(card.header?.title.content).toContain("🔔 Vela 问询 · 重构登录模块");
    expect(card.header?.template).toBe("wathet");
    const body = JSON.stringify(card);
    expect(body).toContain("**来自** 主进程飞书桥接");
    expect(body).toContain("**选择哪个方案？**");
    // 表单：select_static pick（value=选项原文）+ input text + 确认/取消按钮
    const forms = elementsOf(card).filter((el) => el.tag === "form");
    expect(forms).toHaveLength(1);
    const inner = forms[0]!.elements as Array<Record<string, any>>;
    const selector = inner.find((el) => el.tag === "select_static")!;
    expect(selector.name).toBe("pick");
    expect(selector.options).toEqual([
      { text: { tag: "plain_text", content: "方案 A" }, value: "方案 A" },
      { text: { tag: "plain_text", content: "方案 B" }, value: "方案 B" },
    ]);
    const input = inner.find((el) => el.tag === "input")!;
    expect(input.name).toBe("text");
    const buttons = formButtonsOf(inner);
    expect(buttons.map((btn) => btn.name)).toEqual(["btn_cancel", "btn_ok"]);
    expect(body).toContain("选择/输入后点击「确认」提交；也可以直接回复文字或选项编号");
  });

  it("buildAskPushCard：multiSelect 注明可多选并使用 multi_select_static", () => {
    const entry = pendingOf({ askId: "a1", seq: 4 });
    entry.question.options = [{ label: "A" }, { label: "B" }, { label: "C" }];
    entry.question.multiSelect = true;
    const card = buildAskPushCard(entry, 3);
    const body = JSON.stringify(card);
    expect(body).toContain("可多选");
    const selector = (
      elementsOf(card).find((el) => el.tag === "form")!.elements as Array<Record<string, any>>
    ).find((el) => el.tag === "multi_select_static")!;
    expect(selector.name).toBe("pick");
    expect(selector.placeholder.content).toContain("可多选");
  });

  it("buildSessionDoneCard：标题=会话名+已完成，正文=摘要，note 引导查询", () => {
    const card = buildSessionDoneCard("重构登录模块", "已修复登录 bug");
    expect(card.header?.title.content).toBe("✅ 重构登录模块 已完成");
    expect(JSON.stringify(card)).toContain("已修复登录 bug");
    expect(JSON.stringify(card)).toContain("「状态」");
  });

  it("buildMenuCard：列出现有指令 + 直接对话说明", () => {
    const card = buildMenuCard();
    expect(card.header?.title.content).toContain("📖 Vela 指令菜单");
    const body = JSON.stringify(card);
    for (const cmd of ["列表", "状态", "项目", "对话 <项目名> <消息>", "分支", "切换", "提交", "菜单"]) {
      expect(body).toContain(cmd);
    }
    expect(body).toContain("公共区新建会话");
  });
});

describe("出站卡片推送与鉴权（mock deps）", () => {
  async function flush(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  /** 直接走事件行入口（私有方法），模拟 lark-cli NDJSON 输出 */
  async function feedLine(
    gateway: LarkGateway,
    line: string,
  ): Promise<void> {
    (gateway as unknown as { handleEventLine(line: string): void }).handleEventLine(line);
    await flush();
  }

  it("pushAsk → 发送 interactive 卡片（markdown 降级文案 + cardJson 同时带上）", async () => {
    const { gateway, sent, cards } = gatewayOf();
    gateway.pushAsk(
      {
        askId: "a1",
        toolCallId: "tc1",
        question: "选择哪个方案？",
        options: ["方案 A", "方案 B"],
        allowFreeText: true,
      },
      "s1",
      "重构登录模块",
    );
    await flush();
    expect(sent).toHaveLength(1);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.header).toMatchObject({
      title: { tag: "plain_text", content: "🔔 Vela 问询 · 重构登录模块" },
      template: "wathet",
    });
  });

  it("卡片 JSON 超长 → 降级纯文本（无 cardJson，markdown 被截断）", async () => {
    const { gateway, sent, cards } = gatewayOf();
    gateway.pushAsk(
      {
        askId: "a1",
        toolCallId: "tc1",
        question: "长文本 ".repeat(2000).trim(),
        options: [],
        allowFreeText: true,
      },
      "s1",
      "重构登录模块",
    );
    await flush();
    expect(cards).toHaveLength(0);
    expect(sent).toHaveLength(1);
    // clampSendText：截断到 MAX_SEND_LENGTH-6 再补「已截断」尾注（长度 4001，沿用既有口径）
    expect(sent[0]!.length).toBeLessThanOrEqual(4001);
    expect(sent[0]).toContain("已截断");
  });

  it("会话 done → 推送完成卡片（green 模板 + 摘要正文）", async () => {
    const { gateway, sent, cards } = gatewayOf({
      finalAssistantReply: () => "已修复登录 bug，改动见 src/auth.ts",
    });
    gateway.trackSession("s9", "修复登录 bug");
    gateway.onSessionDone("s9");
    await flush();
    expect(sent[sent.length - 1]).toContain("修复登录 bug 已完成");
    expect(cards[cards.length - 1]?.header).toMatchObject({
      title: { tag: "plain_text", content: "✅ 修复登录 bug 已完成" },
      template: "green",
    });
  });

  it("操作鉴权：非绑定 open_id 的 p2p 文本 → 指令被忽略且回一句无权限（发给发送者）", async () => {
    const { gateway, sent, cards, recipients } = gatewayOf();
    await feedLine(
      gateway,
      JSON.stringify({
        message_id: "om_stranger",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        sender_id: "ou_stranger",
        sender_type: "user",
        content: "列表",
      }),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("无权限");
    expect(recipients[0]).toBe("ou_stranger");
    // 无权限提示是纯文本，不带卡片
    expect(cards).toHaveLength(0);
  });

  it("操作鉴权：同一 message_id 重投只回一次；群聊/未配置操控者时静默", async () => {
    const { gateway, sent } = gatewayOf();
    const strangerLine = JSON.stringify({
      message_id: "om_stranger",
      chat_id: "oc_1",
      chat_type: "p2p",
      message_type: "text",
      sender_id: "ou_stranger",
      sender_type: "user",
      content: "列表",
    });
    await feedLine(gateway, strangerLine);
    await feedLine(gateway, strangerLine);
    expect(sent).toHaveLength(1);

    const group = gatewayOf();
    await feedLine(
      group.gateway,
      JSON.stringify({
        message_id: "om_group",
        chat_id: "oc_group",
        chat_type: "group",
        message_type: "text",
        sender_id: "ou_stranger",
        sender_type: "user",
        content: "列表",
      }),
    );
    expect(group.sent).toHaveLength(0);

    const unconfigured = gatewayOf();
    (unconfigured.gateway as unknown as { allowedOpenId: string | null }).allowedOpenId = null;
    await feedLine(
      unconfigured.gateway,
      JSON.stringify({
        message_id: "om_stranger",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        sender_id: "ou_stranger",
        sender_type: "user",
        content: "列表",
      }),
    );
    expect(unconfigured.sent).toHaveLength(0);
  });

  it("菜单/帮助指令 → 发送菜单卡片；帮助降级文案含直接对话说明", async () => {
    const { gateway, sent, cards } = gatewayOf();
    const handleText = (gateway as unknown as { handleText(text: string): Promise<void> })
      .handleText
      .bind(gateway);
    await handleText("菜单");
    expect(sent[0]).toContain("📖 Vela 指令");
    expect(cards[0]?.header).toMatchObject({
      title: { tag: "plain_text", content: "📖 Vela 指令菜单" },
      template: "blue",
    });
    await handleText("帮助");
    expect(sent[1]).toContain("公共区新建会话");
    expect(cards).toHaveLength(2);
  });

  it("非指令普通文本 → startChat(null, 消息) 在公共区建会话并先回执", async () => {
    const startChat = vi.fn(async () => ({ ok: true, sessionId: "s5", title: "帮我写个快排" }));
    const { gateway, sent } = gatewayOf({ startChat });
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText(
      "帮我写个快排",
    );
    expect(startChat).toHaveBeenCalledWith(null, "帮我写个快排");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("已在公共区开始新会话");
    expect(sent[0]).toContain("帮我写个快排");
  });

  it("非指令文本启动失败 → 补失败提示", async () => {
    const startChat = vi.fn(async () => ({ ok: false, error: "session not found" }));
    const { gateway, sent } = gatewayOf({ startChat });
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText("随便聊聊");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("会话启动失败");
  });

  it("有待答问询时普通文本仍走问询回答，不新建会话", async () => {
    const startChat = vi.fn();
    const resolveAsk = vi.fn(() => true);
    const { gateway, sent } = gatewayOf({ startChat, resolveAsk });
    gateway.pushAsk(
      {
        askId: "a1",
        toolCallId: "tc1",
        question: "选择哪个方案？",
        options: [],
        allowFreeText: true,
      },
      "s1",
      "重构登录模块",
    );
    await flush();
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText(
      "采用方案 A",
    );
    expect(resolveAsk).toHaveBeenCalledWith("a1", "采用方案 A");
    expect(startChat).not.toHaveBeenCalled();
    expect(sent[sent.length - 1]).toContain("✅ 已回答");
  });

  it("parseLarkCommand：菜单/menu 归入 help", () => {
    expect(parseLarkCommand("菜单")).toBe("help");
    expect(parseLarkCommand("Menu")).toBe("help");
  });
});

// ---------- 卡片 2.0 构建（交互问询） ----------

function elementsOf(card: LarkCard2): Array<Record<string, any>> {
  return card.body.elements as Array<Record<string, any>>;
}

/** form 内确认/取消按钮放在 column_set 的两列里，这里拍平取出来 */
function formButtonsOf(formElements: Array<Record<string, any>>): Array<Record<string, any>> {
  const columns = formElements.find((el) => el.tag === "column_set")?.columns as
    | Array<Record<string, any>>
    | undefined;
  if (!columns) return [];
  return columns.flatMap((column) => (column.elements as Array<Record<string, any>>) ?? []);
}

function actionRecordOf(
  overrides: Partial<LarkCardActionRecord> & Pick<LarkCardActionRecord, "eventId">,
): LarkCardActionRecord {
  return {
    operatorId: "ou_allowed",
    messageId: "om_card",
    chatId: "oc_1",
    actionTag: "button",
    actionName: "",
    actionValue: "",
    option: "",
    options: "",
    formValue: "",
    token: "",
    cardContent: "",
    ...overrides,
  };
}

describe("卡片 2.0 构建（纯函数）", () => {
  it("buildAskPushCard：schema 2.0 骨架 + 表单问询（select/input/双按钮），不含 note 组件", () => {
    const entry = pendingOf({ askId: "a1", seq: 4 });
    entry.question.options = [{ label: "方案 A" }, { label: "方案 B" }];
    const card = buildAskPushCard(entry, 1);
    expect(card.schema).toBe("2.0");
    expect(card.config).toEqual({ update_multi: true, width_mode: "default" });
    // schema 2.0 不支持 note 组件（飞书 ErrCode 200861）：尾注必须走 markdown
    expect(JSON.stringify(card)).not.toContain('"tag":"note"');
    // 表单按钮不用 behaviors（靠 action_name 区分确认/取消）
    const forms = elementsOf(card).filter((el) => el.tag === "form");
    expect(forms).toHaveLength(1);
    const inner = forms[0]!.elements as Array<Record<string, any>>;
    const selector = inner.find((el) => el.tag === "select_static")!;
    expect(selector.name).toBe("pick");
    expect(selector.options.map((option: any) => option.value)).toEqual(["方案 A", "方案 B"]);
    const buttons = formButtonsOf(inner);
    expect(buttons.map((btn) => ({ name: btn.name, type: btn.type }))).toEqual([
      { name: "btn_cancel", type: "default" },
      { name: "btn_ok", type: "primary_filled" },
    ]);
    expect(buttons.every((btn) => btn.form_action_type === "submit" && !btn.behaviors)).toBe(true);
  });

  it("buildAskPushCard：选项多也用 select_static（下拉天然无数量限制）", () => {
    const entry = pendingOf({ askId: "a2", seq: 1 });
    entry.question.options = [
      { label: "A" },
      { label: "B" },
      { label: "C" },
      { label: "D" },
      { label: "E" },
    ];
    const card = buildAskPushCard(entry, 1);
    const selector = (elementsOf(card).find((el) => el.tag === "form")!.elements as Array<Record<string, any>>).find(
      (el) => el.tag === "select_static",
    )!;
    expect(selector.options).toHaveLength(5);
    const optionC = selector.options[2]!;
    expect(optionC.text).toEqual({ tag: "plain_text", content: "C" });
    expect(optionC.value).toBe("C");
  });

  it("buildAskPushCard：多选 → form + multi_select_static（pick）", () => {
    const entry = pendingOf({ askId: "a3", seq: 2 });
    entry.question.options = [{ label: "A" }, { label: "B" }, { label: "C" }];
    entry.question.multiSelect = true;
    const card = buildAskPushCard(entry, 1);
    const forms = elementsOf(card).filter((el) => el.tag === "form");
    expect(forms).toHaveLength(1);
    const form = forms[0]!;
    expect(form.name).toBe("form_ask");
    const inner = form.elements as Array<Record<string, any>>;
    const selector = inner.find((el) => el.tag === "multi_select_static")!;
    expect(selector.name).toBe("pick");
    expect(selector.options).toHaveLength(3);
    const input = inner.find((el) => el.tag === "input")!;
    expect(input.name).toBe("text");
    const buttons = formButtonsOf(inner);
    expect(buttons.map((btn) => btn.name)).toEqual(["btn_cancel", "btn_ok"]);
  });

  it("buildAskPushCard：无选项 → input 为唯一入口 + 确认/取消（无 select）", () => {
    const card = buildAskPushCard(pendingOf({ askId: "a1", seq: 1 }), 1);
    const inner = elementsOf(card).find((el) => el.tag === "form")!.elements as Array<
      Record<string, any>
    >;
    expect(inner.some((el) => el.tag === "select_static")).toBe(false);
    expect(inner.some((el) => el.tag === "multi_select_static")).toBe(false);
    const input = inner.find((el) => el.tag === "input")!;
    expect(input.name).toBe("text");
    expect(input.required).toBe(true);
    expect(JSON.stringify(card)).toContain("选择哪个方案？");
  });
});

describe("卡片回调解析（纯函数）", () => {
  it("parseCardActionLine：合法行 → 记录；坏行/缺 event_id → null", () => {
    const line = JSON.stringify({
      event_id: "e1",
      operator_id: "ou_allowed",
      message_id: "om_1",
      chat_id: "oc_1",
      action_tag: "button",
      action_value: "{}",
    });
    expect(parseCardActionLine(line)).toMatchObject({
      eventId: "e1",
      operatorId: "ou_allowed",
      actionTag: "button",
    });
    expect(parseCardActionLine("  ")).toBeNull();
    expect(parseCardActionLine("not json")).toBeNull();
    expect(parseCardActionLine("[1,2]")).toBeNull();
    expect(parseCardActionLine(JSON.stringify({ operator_id: "ou_x" }))).toBeNull();
  });

  it("parseAskActionValue：round-trip 与非法输入", () => {
    expect(parseAskActionValue(buildAskActionValue("a1", 3, "选项 X"))).toEqual({
      k: "ask",
      askId: "a1",
      seq: 3,
      a: "选项 X",
    });
    expect(parseAskActionValue("not json")).toBeNull();
    expect(parseAskActionValue('{"k":"other","askId":"a1","seq":1,"a":"x"}')).toBeNull();
    expect(parseAskActionValue('{"k":"ask","askId":"","seq":1,"a":"x"}')).toBeNull();
    expect(parseAskActionValue('{"k":"ask","askId":"a1","seq":"1","a":"x"}')).toBeNull();
  });

  it("extractCardAskAction：button + action_value → 直接取答案", () => {
    const action = extractCardAskAction(
      actionRecordOf({
        eventId: "e1",
        actionValue: buildAskActionValue("a1", 4, "方案 B"),
      }),
    );
    expect(action).toEqual({ kind: "answer", askId: "a1", seq: 4, answer: "方案 B", empty: false });
  });

  it("extractCardAskAction：select_static + option（JSON value）→ 解析出答案；非 JSON → 原文兜底", () => {
    const action = extractCardAskAction(
      actionRecordOf({
        eventId: "e2",
        actionTag: "select_static",
        option: buildAskActionValue("a2", 1, "选项 C"),
      }),
    );
    expect(action).toEqual({ kind: "answer", askId: "a2", seq: 1, answer: "选项 C", empty: false });

    const raw = extractCardAskAction(
      actionRecordOf({
        eventId: "e2b",
        actionTag: "select_static",
        option: "纯文本选项",
      }),
    );
    expect(raw).toEqual({ kind: "answer", askId: "", seq: 0, answer: "纯文本选项", empty: false });
  });

  it("extractCardAskAction：multi_select_static + options（选项原文）→ 顿号拼接；askId 走 fallback", () => {
    const action = extractCardAskAction(
      actionRecordOf({
        eventId: "e3",
        actionTag: "multi_select_static",
        options: "方案 A,方案 C",
      }),
      { askId: "a3", seq: 2 },
    );
    expect(action).toEqual({
      kind: "answer",
      askId: "a3",
      seq: 2,
      answer: "方案 A、方案 C",
      empty: false,
    });
  });

  it("extractCardAskAction：btn_ok + form（pick 数组 + text 输入）→ 分号拼接", () => {
    const action = extractCardAskAction(
      actionRecordOf({
        eventId: "e4",
        actionName: "btn_ok",
        formValue: JSON.stringify({ pick: ["方案 A", "方案 B"], text: "补充说明" }),
      }),
      { askId: "a4", seq: 2 },
    );
    expect(action).toEqual({
      kind: "answer",
      askId: "a4",
      seq: 2,
      answer: "方案 A、方案 B；补充说明",
      empty: false,
    });
  });

  it("extractCardAskAction：btn_ok 空提交 → empty=true（不写回，提示补全）；fallback 兜底 askId", () => {
    const action = extractCardAskAction(
      actionRecordOf({ eventId: "e5", actionName: "btn_ok", formValue: JSON.stringify({}) }),
      { askId: "a5", seq: 3 },
    );
    expect(action).toEqual({ kind: "answer", askId: "a5", seq: 3, answer: "", empty: true });
  });

  it("extractCardAskAction：btn_cancel → kind=cancel（取消在飞书回答）", () => {
    const action = extractCardAskAction(
      actionRecordOf({
        eventId: "e6",
        actionName: "btn_cancel",
        actionValue: buildAskActionValue("a6", 7, ""),
      }),
      { askId: "a6", seq: 7 },
    );
    expect(action).toEqual({ kind: "cancel", askId: "a6", seq: 7, answer: "", empty: false });
  });

  it("extractCardAskAction：其他 tag / 空字段 / 坏 form_value → null", () => {
    expect(
      extractCardAskAction(actionRecordOf({ eventId: "e7", actionTag: "multi_select_static" })),
    ).toBeNull();
    expect(extractCardAskAction(actionRecordOf({ eventId: "e8", actionTag: "button" }))).toBeNull();
    expect(
      extractCardAskAction(
        actionRecordOf({ eventId: "e9", actionTag: "button", formValue: "not json" }),
      ),
    ).toBeNull();
    expect(
      extractCardAskAction(
        actionRecordOf({ eventId: "e10", actionTag: "input", formValue: JSON.stringify({}) }),
      ),
    ).toBeNull();
  });
});

describe("卡片回调写回（mock deps）", () => {
  async function flush(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  async function feedCardAction(gateway: LarkGateway, line: string): Promise<void> {
    (gateway as unknown as { handleCardActionLine(line: string): void }).handleCardActionLine(line);
    await flush();
  }

  it("按钮回调写回成功 → 回执「✅ 已回答」，askId 移入 selfResolved 并从 pendingAsks 删除", async () => {
    const resolveAsk = vi.fn(() => true);
    const { gateway, sent } = gatewayOf({ resolveAsk });
    gateway.pushAsk(
      {
        askId: "a1",
        toolCallId: "tc1",
        question: "选择哪个方案？",
        options: ["方案 A", "方案 B"],
        allowFreeText: true,
      },
      "s1",
      "重构登录模块",
    );
    await flush();
    await feedCardAction(
      gateway,
      JSON.stringify({
        event_id: "e1",
        operator_id: "ou_allowed",
        action_tag: "button",
        action_value: buildAskActionValue("a1", 1, "方案 B"),
      }),
    );
    expect(resolveAsk).toHaveBeenCalledWith("a1", "方案 B");
    expect(sent[sent.length - 1]).toContain("✅ 已回答：选择哪个方案？");
    const internals = gateway as unknown as {
      pendingAsks: Map<string, unknown>;
      selfResolved: Set<string>;
    };
    expect(internals.pendingAsks.has("a1")).toBe(false);
    expect(internals.selfResolved.has("a1")).toBe(true);
  });

  it("多选 form 提交（pick 数组）→ 顿号拼接写回（askId 靠 message_id 映射）", async () => {
    const resolveAsk = vi.fn(() => true);
    const { gateway, sent } = gatewayOf({ resolveAsk });
    gateway.pushAsk(
      {
        askId: "a2",
        toolCallId: "tc1",
        question: "选哪些？",
        options: ["A", "B", "C"],
        allowFreeText: true,
        multiSelect: true,
      },
      "s1",
      "重构登录模块",
    );
    // 等 pushAsk 回填 message_id 映射（gatewayOf mock 返回 om_1）
    await new Promise((resolve) => setTimeout(resolve, 0));
    await feedCardAction(
      gateway,
      JSON.stringify({
        event_id: "e2",
        operator_id: "ou_allowed",
        message_id: "om_1",
        action_tag: "button",
        action_name: "btn_ok",
        form_value: JSON.stringify({ pick: ["A", "C"] }),
      }),
    );
    expect(resolveAsk).toHaveBeenCalledWith("a2", "A、C");
    expect(sent[sent.length - 1]).toContain("✅ 已回答：选哪些？");
  });

  it("select_static 回调 → option value 写回", async () => {
    const resolveAsk = vi.fn(() => true);
    const { gateway, sent } = gatewayOf({ resolveAsk });
    gateway.pushAsk(
      {
        askId: "a3",
        toolCallId: "tc1",
        question: "部署到哪个环境？",
        options: ["dev", "staging", "prod", "canary", "sandbox"],
        allowFreeText: true,
      },
      "s1",
      "重构登录模块",
    );
    await flush();
    await feedCardAction(
      gateway,
      JSON.stringify({
        event_id: "e3",
        operator_id: "ou_allowed",
        action_tag: "select_static",
        option: buildAskActionValue("a3", 1, "staging"),
      }),
    );
    expect(resolveAsk).toHaveBeenCalledWith("a3", "staging");
    expect(sent[sent.length - 1]).toContain("✅ 已回答：部署到哪个环境？");
  });

  it("非白名单 operator → 静默忽略（不写回不回消息）", async () => {
    const resolveAsk = vi.fn(() => true);
    const { gateway, sent } = gatewayOf({ resolveAsk });
    gateway.pushAsk(
      {
        askId: "a1",
        toolCallId: "tc1",
        question: "选择哪个方案？",
        options: ["方案 A", "方案 B"],
        allowFreeText: true,
      },
      "s1",
      "重构登录模块",
    );
    await flush();
    await feedCardAction(
      gateway,
      JSON.stringify({
        event_id: "e4",
        operator_id: "ou_stranger",
        action_tag: "button",
        action_value: buildAskActionValue("a1", 1, "方案 B"),
      }),
    );
    expect(resolveAsk).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1); // 仅 pushAsk 那一条
  });

  it("同一 event_id 重投 → 只写回一次", async () => {
    const resolveAsk = vi.fn(() => true);
    const { gateway, sent } = gatewayOf({ resolveAsk });
    gateway.pushAsk(
      {
        askId: "a1",
        toolCallId: "tc1",
        question: "选择哪个方案？",
        options: ["方案 A", "方案 B"],
        allowFreeText: true,
      },
      "s1",
      "重构登录模块",
    );
    await flush();
    const line = JSON.stringify({
      event_id: "e5",
      operator_id: "ou_allowed",
      action_tag: "button",
      action_value: buildAskActionValue("a1", 1, "方案 B"),
    });
    await feedCardAction(gateway, line);
    await feedCardAction(gateway, line);
    expect(resolveAsk).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(2);
  });

  it("askId 已失效（resolveAsk false）→ 回「该问询已失效」并清 pendingAsks", async () => {
    const resolveAsk = vi.fn(() => false);
    const { gateway, sent } = gatewayOf({ resolveAsk });
    gateway.pushAsk(
      {
        askId: "a1",
        toolCallId: "tc1",
        question: "选择哪个方案？",
        options: ["方案 A", "方案 B"],
        allowFreeText: true,
      },
      "s1",
      "重构登录模块",
    );
    await flush();
    await feedCardAction(
      gateway,
      JSON.stringify({
        event_id: "e6",
        operator_id: "ou_allowed",
        action_tag: "button",
        action_value: buildAskActionValue("a1", 1, "方案 B"),
      }),
    );
    expect(sent[sent.length - 1]).toContain("该问询已失效");
    expect((gateway as unknown as { pendingAsks: Map<string, unknown> }).pendingAsks.has("a1")).toBe(
      false,
    );
  });

  it("askId 不在待答表（网关重启等）→ 仍尝试 resolveAsk，失败回失效提示", async () => {
    const resolveAsk = vi.fn(() => false);
    const { gateway, sent } = gatewayOf({ resolveAsk });
    await feedCardAction(
      gateway,
      JSON.stringify({
        event_id: "e7",
        operator_id: "ou_allowed",
        action_tag: "button",
        action_value: buildAskActionValue("a9", 1, "方案 B"),
      }),
    );
    expect(resolveAsk).toHaveBeenCalledWith("a9", "方案 B");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("该问询已失效");
  });
});

// ---------- 双消费通道（messages + card.action.trigger） ----------

type FakeChild = EventEmitter & {
  stdout: EventEmitter & { setEncoding(encoding: string): void };
  stderr: EventEmitter & { setEncoding(encoding: string): void };
  kill: ReturnType<typeof vi.fn>;
  exitCode: null;
  signalCode: null;
};

function fakeChild(): FakeChild {
  const makeStream = (): EventEmitter & { setEncoding(encoding: string): void } => {
    const stream = new EventEmitter() as EventEmitter & { setEncoding(encoding: string): void };
    stream.setEncoding = (encoding: string) => {
      expect(encoding).toBe("utf8");
    };
    return stream;
  };
  const child = new EventEmitter() as FakeChild;
  child.stdout = makeStream();
  child.stderr = makeStream();
  child.kill = vi.fn();
  child.exitCode = null;
  child.signalCode = null;
  return child;
}

describe("双消费通道（messages + card.action.trigger）", () => {
  async function flush(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  function channelGateway() {
    const spawned: Array<{ eventKey: string; child: FakeChild }> = [];
    const spawnEvents = vi.fn((_cli: string, eventKey: string) => {
      const child = fakeChild();
      spawned.push({ eventKey, child });
      return child as unknown as import("node:child_process").ChildProcess;
    });
    const { gateway } = gatewayOf({ spawnEvents });
    return { gateway, spawned, spawnEvents };
  }

  const childOfChannel = (
    spawned: Array<{ eventKey: string; child: FakeChild }>,
    eventKey: string,
  ): FakeChild => spawned.filter((item) => item.eventKey === eventKey).pop()!.child;

  it("happy path：spawn 两个通道，各自 ready marker（自带 event_key）后转 ready", () => {
    const { gateway, spawned } = channelGateway();
    (gateway as unknown as { spawnAll(): void }).spawnAll();
    expect(spawned.map((item) => item.eventKey)).toEqual([
      "im.message.receive_v1",
      "card.action.trigger",
    ]);
    expect(gateway.snapshot().state).toBe("starting");

    childOfChannel(spawned, "im.message.receive_v1").stderr.emit(
      "data",
      "[event] ready event_key=im.message.receive_v1\n",
    );
    expect(gateway.snapshot().state).toBe("ready");

    childOfChannel(spawned, "card.action.trigger").stderr.emit(
      "data",
      "[event] ready event_key=card.action.trigger\n",
    );
    expect(gateway.snapshot().state).toBe("ready");
  });

  it("单通道异常退出 → 只重启该通道（5s 退避），另一通道不动", async () => {
    vi.useFakeTimers();
    try {
      const { gateway, spawned, spawnEvents } = channelGateway();
      (gateway as unknown as { spawnAll(): void }).spawnAll();
      childOfChannel(spawned, "card.action.trigger").emit("close", 1, null);
      expect(gateway.snapshot().state).toBe("starting");
      expect(gateway.snapshot().gatewayError).toContain("5s 后重试");
      expect(spawnEvents).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(spawnEvents).toHaveBeenCalledTimes(3);
      expect(spawnEvents.mock.calls[2]?.[1]).toBe("card.action.trigger");
      // messages 通道未被 kill
      expect(childOfChannel(spawned, "im.message.receive_v1").kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("连续 5 次失败 → 转 error 态并停止重启", async () => {
    vi.useFakeTimers();
    try {
      const { gateway, spawned, spawnEvents } = channelGateway();
      (gateway as unknown as { spawnAll(): void }).spawnAll();
      for (let i = 0; i < 5; i += 1) {
        childOfChannel(spawned, "card.action.trigger").emit("close", 1, null);
        if (i < 4) {
          await vi.advanceTimersByTimeAsync(5_000);
        }
      }
      expect(gateway.snapshot().state).toBe("error");
      expect(gateway.snapshot().gatewayError).toContain("连续 5 次");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(spawnEvents).toHaveBeenCalledTimes(2 + 4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("eventNotSubscribedError：命中未订阅提示且 eventKey 匹配 → 永久错误文案；其他行/不匹配 → null", () => {
    const line =
      '"message": "EventKey card.action.trigger requires callbacks not subscribed in console: card.action.trigger",';
    expect(eventNotSubscribedError(line, "card.action.trigger")).toContain("未在飞书开放平台订阅回调");
    expect(eventNotSubscribedError(line, "im.message.receive_v1")).toBeNull();
    expect(
      eventNotSubscribedError("[event] ready event_key=card.action.trigger", "card.action.trigger"),
    ).toBeNull();
    expect(eventNotSubscribedError("普通 stderr 行", "card.action.trigger")).toBeNull();
  });

  it("事件未订阅（stderr 报 requires callbacks not subscribed + close code=2）→ 立即 error 且不再重启，messages 通道不受影响", async () => {
    vi.useFakeTimers();
    try {
      const { gateway, spawned, spawnEvents } = channelGateway();
      (gateway as unknown as { spawnAll(): void }).spawnAll();
      childOfChannel(spawned, "card.action.trigger").stderr.emit(
        "data",
        '"message": "EventKey card.action.trigger requires callbacks not subscribed in console: card.action.trigger",\n',
      );
      childOfChannel(spawned, "card.action.trigger").emit("close", 2, null);
      expect(gateway.snapshot().state).toBe("error");
      expect(gateway.snapshot().gatewayError).toContain("未在飞书开放平台订阅回调");
      expect(gateway.snapshot().gatewayError).toContain("card.action.trigger");
      await vi.advanceTimersByTimeAsync(10_000);
      // 永久性配置错误不重试：两个通道各 spawn 一次
      expect(spawnEvents).toHaveBeenCalledTimes(2);
      // messages 通道未被 kill
      expect(childOfChannel(spawned, "im.message.receive_v1").kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop：同时停两个通道并清重启定时器", async () => {
    vi.useFakeTimers();
    try {
      const { gateway, spawned, spawnEvents } = channelGateway();
      (gateway as unknown as { spawnAll(): void }).spawnAll();
      gateway.stop();
      expect(gateway.snapshot().state).toBe("off");
      expect(childOfChannel(spawned, "im.message.receive_v1").kill).toHaveBeenCalledWith("SIGTERM");
      expect(childOfChannel(spawned, "card.action.trigger").kill).toHaveBeenCalledWith("SIGTERM");
      // stopping 后 close 事件不再触发重启
      childOfChannel(spawned, "im.message.receive_v1").emit("close", 0, null);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(spawnEvents).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("card 通道 stdout → 卡片回调写回（端到端走真实通道入口）", async () => {
    const resolveAsk = vi.fn(() => true);
    const children: FakeChild[] = [];
    const spawnEvents = vi.fn((_cli: string, _eventKey: string) => {
      const child = fakeChild();
      children.push(child);
      return child as unknown as import("node:child_process").ChildProcess;
    });
    const { gateway } = gatewayOf({ spawnEvents, resolveAsk });
    (gateway as unknown as { spawnAll(): void }).spawnAll();
    gateway.pushAsk(
      {
        askId: "a1",
        toolCallId: "tc1",
        question: "选择哪个方案？",
        options: ["方案 A", "方案 B"],
        allowFreeText: true,
      },
      "s1",
      "重构登录模块",
    );
    await flush();
    children[1]!.stdout.emit(
      "data",
      `${JSON.stringify({
        event_id: "e1",
        operator_id: "ou_allowed",
        action_tag: "button",
        action_value: buildAskActionValue("a1", 1, "方案 B"),
      })}\n`,
    );
    await flush();
    expect(resolveAsk).toHaveBeenCalledWith("a1", "方案 B");
  });
});

// ---------- 新增：指令同义词 / 会话连续性 / 锁 / 卡片更新 / 失败摘要 ----------

describe("指令同义词与新会话/继续指令", () => {
  it("parseLarkCommand：功能列表/指令→help，进度→status，会话/清单→sessions", () => {
    expect(parseLarkCommand("功能列表")).toBe("help");
    expect(parseLarkCommand("指令")).toBe("help");
    expect(parseLarkCommand("进度")).toBe("status");
    expect(parseLarkCommand("会话")).toBe("sessions");
    expect(parseLarkCommand("清单")).toBe("sessions");
    expect(parseLarkCommand("功能列表 ")).toBe("help");
  });

  it("parseProjectCommand：新会话/new 与 继续/continue 解析", () => {
    expect(parseProjectCommand("新会话 帮我写个快排")).toEqual({
      kind: "new",
      project: "",
      arg: "帮我写个快排",
    });
    expect(parseProjectCommand("new fix the bug")).toEqual({
      kind: "new",
      project: "",
      arg: "fix the bug",
    });
    expect(parseProjectCommand("继续 追加一个导出按钮")).toEqual({
      kind: "continue",
      project: "",
      arg: "追加一个导出按钮",
    });
    expect(parseProjectCommand("continue keep going")).toEqual({
      kind: "continue",
      project: "",
      arg: "keep going",
    });
  });

  it("新会话/继续缺消息 → 用法提示；帮助文案含续聊语义", () => {
    expect(buildProjectCommandUsage("new")).toContain("新会话 <消息>");
    expect(buildProjectCommandUsage("continue")).toContain("继续 <消息>");
    const help = buildHelpReply();
    expect(help).toContain("新会话 <消息> / new");
    expect(help).toContain("继续 <消息> / continue");
    expect(help).toContain("继续当前绑定会话");
  });
});

describe("会话连续性（mock deps）", () => {
  async function flush(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  it("绑定会话后普通文本 → continueChat 续聊，不新建会话", async () => {
    const continueChat = vi.fn(async () => ({ ok: true, sessionId: "s9", title: "修复登录 bug" }));
    const startChat = vi.fn();
    const { gateway, sent } = gatewayOf({ continueChat, startChat });
    gateway.trackSession("s9", "修复登录 bug");
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText(
      "再补一个边界用例",
    );
    expect(continueChat).toHaveBeenCalledWith("s9", "再补一个边界用例");
    expect(startChat).not.toHaveBeenCalled();
    expect(sent[0]).toContain("💬 已继续会话「修复登录 bug」");
    expect(sent[0]).toContain("再补一个边界用例");
  });

  it("续聊 busy → 只报错不新建；missing → 解绑回退新建", async () => {
    const continueChat = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: "会话正在运行，请等待完成或先回答问询", reason: "busy" })
      .mockResolvedValueOnce({ ok: false, error: "会话不存在或已归档", reason: "missing" });
    const startChat = vi.fn(async () => ({ ok: true, sessionId: "sNew", title: "新消息" }));
    const { gateway, sent } = gatewayOf({ continueChat, startChat });
    gateway.trackSession("s9", "旧会话");

    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText("第一条");
    expect(startChat).not.toHaveBeenCalled();
    expect(sent[0]).toContain("会话正在运行");

    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText("第二条");
    expect(startChat).toHaveBeenCalledWith(null, "第二条");
    expect(sent[1]).toContain("已在公共区开始新会话");
  });

  it("done 不解绑：完成后普通文本仍续聊同一会话", async () => {
    const continueChat = vi.fn(async () => ({ ok: true, sessionId: "s9", title: "任务" }));
    const startChat = vi.fn();
    const { gateway } = gatewayOf({ continueChat, startChat, finalAssistantReply: () => "done" });
    gateway.trackSession("s9", "任务");
    gateway.onSessionDone("s9");
    await flush();
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText("继续追问");
    expect(continueChat).toHaveBeenCalledWith("s9", "继续追问");
    expect(startChat).not.toHaveBeenCalled();
  });

  it("「新会话」强制新建（跳过续聊）；「继续」无绑定会话时提示", async () => {
    const continueChat = vi.fn(async () => ({ ok: true, sessionId: "s9", title: "旧" }));
    const startChat = vi.fn(async () => ({ ok: true, sessionId: "s10", title: "新任务" }));
    const { gateway, sent } = gatewayOf({ continueChat, startChat });
    gateway.trackSession("s9", "旧");

    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText(
      "新会话 帮我写个快排",
    );
    expect(continueChat).not.toHaveBeenCalled();
    expect(startChat).toHaveBeenCalledWith(null, "帮我写个快排");
    expect(sent[0]).toContain("已在公共区开始新会话");

    const { gateway: g2, sent: s2 } = gatewayOf({ continueChat, startChat });
    await (g2 as unknown as { handleText(text: string): Promise<void> }).handleText("继续 追加内容");
    expect(s2[0]).toContain("当前没有绑定的会话");
  });

  it("指令打断待答问询 → 回复末尾提醒剩余待答数量", async () => {
    const resolveAsk = vi.fn(() => true);
    const { gateway, sent } = gatewayOf({ resolveAsk });
    gateway.pushAsk(
      {
        askId: "a1",
        toolCallId: "tc1",
        question: "选择哪个方案？",
        options: [],
        allowFreeText: true,
      },
      "s1",
      "重构登录模块",
    );
    await flush();
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText("状态");
    expect(sent[sent.length - 1]).toContain("⚠️ 还有 1 个问询未回答，回复 #序号 可回答");
  });
});

describe("跨进程单实例锁（gateway.start）", () => {
  it("锁占用 → error 态且不 spawn consumer；stop 释放锁", async () => {
    const spawnEvents = vi.fn();
    const acquireLock = vi.fn(() => ({ ok: false, holderPid: 4242 }));
    const releaseLock = vi.fn();
    const { gateway } = gatewayOf({ spawnEvents, acquireLock, releaseLock });
    (gateway as unknown as { state: string }).state = "off";
    await gateway.start({ allowedOpenId: "ou_allowed" });
    expect(acquireLock).toHaveBeenCalled();
    expect(gateway.snapshot().state).toBe("error");
    expect(gateway.snapshot().gatewayError).toContain("PID 4242");
    expect(spawnEvents).not.toHaveBeenCalled();
    // 未抢到锁不释放
    expect(releaseLock).not.toHaveBeenCalled();
  });

  it("抢到锁后 stop → 调用 releaseLock", async () => {
    const acquireLock = vi.fn(() => ({ ok: true }));
    const releaseLock = vi.fn();
    const { gateway } = gatewayOf({ acquireLock, releaseLock });
    (gateway as unknown as { state: string }).state = "off";
    // start 会走真实 cli/auth 探测后失败——只验证锁生命周期：手动置 lockHeld 后 stop
    (gateway as unknown as { lockHeld: boolean }).lockHeld = true;
    gateway.stop();
    expect(releaseLock).toHaveBeenCalled();
  });
});

describe("卡片延迟更新与发送失败摘要", () => {
  async function flush(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  async function feedCardAction(gateway: LarkGateway, line: string): Promise<void> {
    (gateway as unknown as { handleCardActionLine(line: string): void }).handleCardActionLine(line);
    await flush();
    await flush();
  }

  it("写回成功且带 token → updateCard 以「已选择」卡片替换；失败静默不影响回执", async () => {
    const resolveAsk = vi.fn(() => true);
    const updateCard = vi.fn(async () => undefined);
    const { gateway, sent } = gatewayOf({ resolveAsk, updateCard });
    gateway.pushAsk(
      {
        askId: "a1",
        toolCallId: "tc1",
        question: "选择哪个方案？",
        options: ["方案 A", "方案 B"],
        allowFreeText: true,
      },
      "s1",
      "重构登录模块",
    );
    await flush();
    await feedCardAction(
      gateway,
      JSON.stringify({
        event_id: "ev1",
        operator_id: "ou_allowed",
        action_tag: "button",
        action_value: buildAskActionValue("a1", 1, "方案 B"),
        token: "delay-token-1",
      }),
    );
    expect(updateCard).toHaveBeenCalledTimes(1);
    const [cli, token, cardJson] = updateCard.mock.calls[0]! as unknown as [string, string, string];
    expect(cli).toBe("lark-cli-stub");
    expect(token).toBe("delay-token-1");
    expect(cardJson).toContain("已选择");
    expect(cardJson).toContain("方案 B");
    expect(cardJson).toContain("已写回会话");
    expect(sent[sent.length - 1]).toContain("✅ 已回答");

    // 更新失败静默：写回回执照发
    const failing = gatewayOf({ resolveAsk, updateCard: vi.fn(async () => { throw new Error("token expired"); }) });
    failing.gateway.pushAsk(
      {
        askId: "a2",
        toolCallId: "tc1",
        question: "选哪个？",
        options: ["A"],
        allowFreeText: true,
      },
      "s1",
      "任务",
    );
    await flush();
    await feedCardAction(
      failing.gateway,
      JSON.stringify({
        event_id: "ev2",
        operator_id: "ou_allowed",
        action_tag: "button",
        action_value: buildAskActionValue("a2", 1, "A"),
        token: "expired-token",
      }),
    );
    expect(failing.sent[failing.sent.length - 1]).toContain("✅ 已回答");
  });

  it("buildAskAnsweredCard：已选择答案 + 尾注「已写回会话」，无交互元素", () => {
    const entry = pendingOf({ askId: "a1", seq: 1 });
    entry.question.options = [{ label: "方案 A" }, { label: "方案 B" }];
    const card = buildAskAnsweredCard(entry, "方案 B");
    const body = JSON.stringify(card);
    expect(body).toContain("已选择");
    expect(body).toContain("方案 B");
    expect(body).toContain("已写回会话");
    expect(body).not.toContain("button");
    expect(body).not.toContain("select_static");
  });

  it("summarizeSendError：丢掉命令行 dump，截断 200 字并保留 log_id", () => {
    const detail = [
      "Command failed: lark-cli im +messages-send --content {\"schema\":\"2.0\",\"body\":{\"elements\":[{\"tag\":\"markdown\",\"content\":\"超长卡片正文……\"}]}",
      '{"code":230001,"msg":"param invalid","log_id":"20261008104300ABCDEF"}',
    ].join("\n");
    const summary = summarizeSendError(detail);
    expect(summary).not.toContain("Command failed");
    expect(summary).not.toContain("schema");
    expect(summary).toContain("log_id: 20261008104300ABCDEF");
    expect(summary.split("\n")[0]!.length).toBeLessThanOrEqual(200);
    // 纯命令行错误：兜底文案
    expect(summarizeSendError("Command failed: lark-cli foo --bar")).toBe("发送失败");
  });

  it("发送失败后的下一条通知只带短摘要（不 dump 卡片 JSON）", async () => {
    let call = 0;
    const out: string[] = [];
    const sendMessage = vi.fn(async (_cli: string, _open: string, markdown: string) => {
      call += 1;
      if (call === 1) {
        throw new Error(
          'Command failed: lark-cli im +messages-send --content {"schema":"2.0","secret":"卡片JSON"}\n{"msg":"denied","log_id":"LOG123"}',
        );
      }
      out.push(markdown);
      return null;
    });
    const { gateway } = gatewayOf({ sendMessage });
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText("列表");
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText("列表");
    const notice = out[out.length - 1] ?? "";
    expect(notice).toContain("⚠️ 上一条消息发送失败");
    expect(notice).toContain("log_id: LOG123");
    expect(notice).not.toContain("卡片JSON");
  });
});


// ---------- 自定义快捷命令（/别名）与菜单卡片按钮 ----------

describe("自定义快捷命令解析与展开", () => {
  it("parseQuickCommand：/别名 与 /别名 附加文本；含斜杠路径不误判", () => {
    expect(parseQuickCommand("/review")).toEqual({ alias: "review", arg: "" });
    expect(parseQuickCommand("/Review 登录模块")).toEqual({ alias: "review", arg: "登录模块" });
    // 含内部斜杠的路径类文本不是快捷命令
    expect(parseQuickCommand("/Users/x/y")).toBeNull();
    expect(parseQuickCommand("普通文本")).toBeNull();
  });

  it("expandQuickCommand：$1 占位替换；无占位追加附加文本", () => {
    expect(expandQuickCommand("审查 $1", "登录模块")).toBe("审查 登录模块");
    expect(expandQuickCommand("审查当前分支改动", "顺便跑测试")).toBe("审查当前分支改动 顺便跑测试");
    expect(expandQuickCommand("状态", "")).toBe("状态");
  });

  it("CmdActionValue 往返 + extractCardCommand 只认按钮", () => {
    const raw = buildCmdActionValue("/review");
    expect(parseCmdActionValue(raw)).toEqual({ k: "cmd", t: "/review" });
    const record = {
      eventId: "e1",
      operatorId: "ou",
      messageId: "m",
      chatId: "c",
      actionTag: "button",
      actionName: "",
      actionValue: raw,
      option: "",
      options: "",
      formValue: "",
      token: "",
      cardContent: "",
    } as LarkCardActionRecord;
    expect(extractCardCommand(record)).toBe("/review");
    // 问询按钮不是指令按钮
    expect(extractCardCommand({ ...record, actionValue: buildAskActionValue("a1", 1, "x") })).toBeNull();
    expect(extractCardCommand({ ...record, actionTag: "select_static" })).toBeNull();
  });
});

describe("快捷命令执行与菜单按钮（mock deps）", () => {
  const quick = [{ id: "qc1", alias: "review", label: "评审", prompt: "审查当前分支改动" }];

  async function gatewayWithQuick() {
    const startChat = vi.fn(async () => ({ ok: true, sessionId: "s1", title: "审查" }));
    const g = gatewayOf({ startChat });
    await (g.gateway as unknown as { start(s: unknown): Promise<void> }).start({
      allowedOpenId: "ou_allowed",
      quickCommands: quick,
    });
    return { ...g, startChat };
  }

  it("/别名 → 展开 prompt 走会话管线（回执含展开内容）", async () => {
    const { gateway, sent, startChat } = await gatewayWithQuick();
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText("/review");
    expect(startChat).toHaveBeenCalledWith(null, "审查当前分支改动");
    expect(sent[0]).toContain("审查当前分支改动");
  });

  it("/别名 附加文本 → 追加到 prompt 后执行", async () => {
    const { gateway, startChat } = await gatewayWithQuick();
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText(
      "/review 顺便跑测试",
    );
    expect(startChat).toHaveBeenCalledWith(null, "审查当前分支改动 顺便跑测试");
  });

  it("prompt 为内置指令词（状态）→ 直接执行指令而不是开会话", async () => {
    const { gateway, sent, startChat } = await gatewayWithQuick();
    await (
      gateway as unknown as { start(s: unknown): Promise<void> }
    ).start({
      allowedOpenId: "ou_allowed",
      quickCommands: [{ id: "qc2", alias: "st", label: "状态", prompt: "状态" }],
    });
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText("/st");
    expect(startChat).not.toHaveBeenCalled();
    expect(sent[sent.length - 1]).toContain("Vela 状态");
  });

  it("未配置的 /别名 → 提示可用快捷命令，不误开新会话", async () => {
    const { gateway, sent, startChat } = await gatewayWithQuick();
    await (gateway as unknown as { handleText(text: string): Promise<void> }).handleText("/nope");
    expect(startChat).not.toHaveBeenCalled();
    expect(sent[sent.length - 1]).toContain("未识别的快捷命令");
    expect(sent[sent.length - 1]).toContain("/review");
  });

  it("帮助文案与菜单卡片含自定义快捷命令与可点按钮", async () => {
    const help = buildHelpReply(quick);
    expect(help).toContain("/review");
    expect(help).toContain("审查当前分支改动");
    const card = buildMenuCard(quick);
    const body = JSON.stringify(card);
    expect(body).toContain("/review");
    // 按钮 behaviors.value 里的 CmdActionValue（内层 JSON 在卡片 JSON 里会转义，解析后比较）
    const buttons = (card.body.elements as Array<Record<string, any>>).filter(
      (el) => el.tag === "button",
    );
    const values = buttons.map(
      (btn) => parseCmdActionValue(btn.behaviors[0].value as string)?.t,
    );
    expect(values).toContain("状态");
    expect(values).toContain("/review");
  });

  it("菜单按钮回调（k=cmd）→ 按输入文本执行指令", async () => {
    const { gateway, sent } = await gatewayWithQuick();
    const line = JSON.stringify({
      event_id: "ev-cmd-1",
      operator_id: "ou_allowed",
      message_id: "om_1",
      chat_id: "oc_1",
      action_tag: "button",
      action_value: buildCmdActionValue("列表"),
      option: "",
      options: "",
      form_value: "",
      token: "",
      card_content: "",
    });
    (gateway as unknown as { handleCardActionLine(line: string): void }).handleCardActionLine(line);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent[sent.length - 1]).toContain("Vela 会话");
  });
});

// ---------- 边界补测（纯函数边角 + 网关生命周期/默认封装） ----------

describe("纯函数边角", () => {
  it("parseProjectCommand：空文本无指令头 → null", () => {
    expect(parseProjectCommand("")).toBeNull();
    expect(parseProjectCommand("   ")).toBeNull();
  });

  it("parseAskActionValue / parseCmdActionValue：非对象 JSON → null", () => {
    expect(parseAskActionValue("null")).toBeNull();
    expect(parseAskActionValue("[]")).toBeNull();
    expect(parseAskActionValue("123")).toBeNull();
    expect(parseCmdActionValue("null")).toBeNull();
    expect(parseCmdActionValue("[]")).toBeNull();
  });

  it("extractCardCommand：坏 action_value → null", () => {
    const record = {
      eventId: "e1",
      operatorId: "ou_allowed",
      messageId: "om_1",
      chatId: "oc_1",
      actionTag: "button",
      actionName: "btn_ok",
      actionValue: "{not-json",
      option: "",
      options: "",
      formValue: "",
      token: "",
      cardContent: "",
    };
    expect(extractCardCommand(record)).toBeNull();
  });

  it("buildAskAnsweredCard：带 agentName 时标注来源", () => {
    const entry = pendingOf({
      askId: "a1",
      seq: 1,
      question: {
        askId: "a1",
        toolCallId: "tc1",
        question: "选哪个？",
        options: [],
        allowFreeText: true,
        agentName: "coder",
      },
    });
    const card = buildAskAnsweredCard(entry, "方案 A");
    const body = JSON.stringify(card);
    expect(body).toContain("来自");
    expect(body).toContain("coder");
  });

  it("applyAskReply：防御分支（pending[0] 缺失）→ 无待答提示", () => {
    const result = applyAskReply("答案", [undefined as unknown as LarkPendingAsk], () => true);
    expect(result.reply).toBe("当前没有待回答的问询。");
    expect(result.resolvedAskIds).toEqual([]);
  });

  it("extractCardAskAction：form pick 混入非字符串段 → 跳过并按顿号拼接", () => {
    const record = {
      eventId: "e1",
      operatorId: "ou",
      messageId: "om",
      chatId: "oc",
      actionTag: "button",
      actionName: "btn_ok",
      actionValue: "",
      option: "",
      options: "",
      formValue: JSON.stringify({ pick: [123, "甲", null, "乙"] }),
      token: "",
      cardContent: "",
    };
    expect(extractCardAskAction(record)).toEqual({
      kind: "answer",
      askId: "",
      seq: 0,
      answer: "甲、乙",
      empty: false,
    });
  });

  it("LarkMessageDeduper：limit 为负时安全退出淘汰循环", () => {
    const deduper = new LarkMessageDeduper(-1);
    expect(deduper.firstSeen("m1")).toBe(true);
  });
});

describe("gateway.start 生命周期分支（mock cli/auth/lock）", () => {
  function offGateway(deps: Partial<ConstructorParameters<typeof LarkGateway>[0]> = {}) {
    const g = gatewayOf(deps);
    (g.gateway as unknown as { state: string }).state = "off";
    (g.gateway as unknown as { cliPath: string | null }).cliPath = null;
    return g;
  }

  it("抢到锁后 cli 探测失败 → error 且释放锁", async () => {
    const releaseLock = vi.fn();
    const spawnEvents = vi.fn();
    const { gateway } = offGateway({
      acquireLock: () => ({ ok: true }),
      releaseLock,
      spawnEvents,
    });
    cliState.path = null;
    await gateway.start({ allowedOpenId: "ou_allowed" });
    expect(gateway.snapshot().state).toBe("error");
    expect(gateway.snapshot().gatewayError).toContain("未找到 lark-cli");
    expect(releaseLock).toHaveBeenCalled();
    expect(spawnEvents).not.toHaveBeenCalled();
  });

  it("auth 不可用 → error；bot 未就绪 → error", async () => {
    cliState.path = "/tmp/lark-cli";
    authState.snapshot = { available: false, error: "token 过期" };
    const a = offGateway({ acquireLock: () => ({ ok: true }), releaseLock: vi.fn() });
    await a.gateway.start({ allowedOpenId: "ou" });
    expect(a.gateway.snapshot().gatewayError).toContain("token 过期");

    authState.snapshot = { available: true, botReady: false };
    const b = offGateway({ acquireLock: () => ({ ok: true }), releaseLock: vi.fn() });
    await b.gateway.start({ allowedOpenId: "ou" });
    expect(b.gateway.snapshot().state).toBe("error");
    expect(b.gateway.snapshot().gatewayError).toContain("bot 身份未就绪");
  });

  it("auth 可用 → spawn 两个通道；再 start 时重置连续失败计数", async () => {
    cliState.path = "/tmp/lark-cli";
    authState.snapshot = { available: true, botReady: true };
    const spawned: string[] = [];
    const { gateway } = offGateway({
      acquireLock: () => ({ ok: true }),
      releaseLock: vi.fn(),
      spawnEvents: (_cli, eventKey) => {
        spawned.push(eventKey);
        return fakeChild() as unknown as import("node:child_process").ChildProcess;
      },
    });
    await gateway.start({ allowedOpenId: "ou_allowed" });
    expect(gateway.snapshot().state).toBe("starting");
    expect(spawned).toEqual(["im.message.receive_v1", "card.action.trigger"]);
    // 重复 start 幂等（starting 态直接返回，不重复 spawn）
    await gateway.start({ allowedOpenId: "ou_allowed" });
    expect(spawned).toHaveLength(2);
  });

  it("stop 清重启定时器并 SIGTERM 子进程；无子进程时安全", () => {
    const { gateway } = gatewayOf();
    (gateway as unknown as { handleUnexpectedExit(c: string, r: string): void }).handleUnexpectedExit(
      "messages",
      "boom",
    );
    gateway.stop();
    expect(gateway.snapshot().state).toBe("off");
    // 再 stop 幂等
    gateway.stop();
  });

  it("pushAsk：off 态静默丢弃；同 askId 不重复推送", async () => {
    const { gateway, sent } = gatewayOf();
    (gateway as unknown as { state: string }).state = "off";
    gateway.pushAsk(
      { askId: "a1", toolCallId: "t", question: "q", options: [], allowFreeText: true },
      "s1",
      "会话",
    );
    expect(sent).toHaveLength(0);

    (gateway as unknown as { state: string }).state = "ready";
    gateway.pushAsk(
      { askId: "a1", toolCallId: "t", question: "q", options: [], allowFreeText: true },
      "s1",
      "会话",
    );
    gateway.pushAsk(
      { askId: "a1", toolCallId: "t", question: "q", options: [], allowFreeText: true },
      "s1",
      "会话",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toHaveLength(1);
  });

  it("onAskResolved：未知 askId 静默；自写回不补提示；外部回答补提示", async () => {
    const { gateway, sent } = gatewayOf();
    gateway.onAskResolved("ghost");
    expect(sent).toHaveLength(0);

    gateway.pushAsk(
      { askId: "a1", toolCallId: "t", question: "q", options: [], allowFreeText: true },
      "s1",
      "会话",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    sent.length = 0;

    // 模拟真实自写回链路：卡片回调已 dropPendingAsk 并标记 selfResolved →
    // ask_resolved 事件到达时 pendingAsks 无此 askId，早退静默（不重复提示）
    const internals1 = gateway as unknown as {
      pendingAsks: Map<string, unknown>;
      selfResolved: Set<string>;
    };
    internals1.pendingAsks.delete("a1");
    internals1.selfResolved.add("a1");
    gateway.onAskResolved("a1");
    expect(sent).toHaveLength(0);

    gateway.pushAsk(
      { askId: "a2", toolCallId: "t", question: "q2", options: [], allowFreeText: true },
      "s1",
      "会话",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    sent.length = 0;
    gateway.onAskResolved("a2");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toEqual(["ℹ️ 该问询已在 Vela 内回答"]);
  });

  it("onSessionDone：清掉该会话全部待答；无登记标题时不推送", async () => {
    const { gateway, sent } = gatewayOf();
    gateway.pushAsk(
      { askId: "a1", toolCallId: "t", question: "q", options: [], allowFreeText: true },
      "s1",
      "会话",
    );
    gateway.pushAsk(
      { askId: "a2", toolCallId: "t", question: "q", options: [], allowFreeText: true },
      "s2",
      "会话2",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    sent.length = 0;

    gateway.onSessionDone("s1");
    expect(sent).toHaveLength(0); // s1 未 trackSession（无标题）→ 不推送
    // s1 的待答已清：直接回文本不再走问询
    await (gateway as unknown as { handleText(t: string): Promise<void> }).handleText("随便聊聊");
    expect(sent[sent.length - 1]).not.toContain("已回答");
  });

  it("firstPendingQuestion：命中返回问题文本，否则 null", async () => {
    const { gateway } = gatewayOf();
    gateway.pushAsk(
      { askId: "a1", toolCallId: "t", question: "选哪个？", options: [], allowFreeText: true },
      "s1",
      "会话",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(gateway.firstPendingQuestion("s1")).toBe("选哪个？");
    expect(gateway.firstPendingQuestion("s9")).toBeNull();
  });

  it("「状态」指令带出 firstPendingQuestion；指令打断问询时尾注剩余数量", async () => {
    const sessions = [sessionOf({ id: "s1", title: "重构", updatedAt: NOW })];
    const { gateway, sent } = gatewayOf({ listSessions: () => sessions.map((s) => ({
      id: s.id, title: s.title, state: "running", updatedAt: s.updatedAt, isCurrent: true,
    })) });
    gateway.pushAsk(
      { askId: "a1", toolCallId: "t", question: "选哪个？", options: [], allowFreeText: true },
      "s1",
      "重构",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    sent.length = 0;
    await (gateway as unknown as { handleText(t: string): Promise<void> }).handleText("状态");
    expect(sent[0]).toContain("选哪个？");
    expect(sent[0]).toContain("还有 1 个问询未回答");
  });
});

describe("消费通道与默认封装", () => {
  async function flush(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  it("spawnConsumer：spawn 抛错 → 走异常退出重试；restartTimer 清理", () => {
    const spawnEvents = vi.fn(() => {
      throw new Error("spawn boom");
    });
    const { gateway } = gatewayOf({ spawnEvents });
    (gateway as unknown as { spawnConsumer(c: string): void }).spawnConsumer("messages");
    expect(gateway.snapshot().state).toBe("starting");
    expect(gateway.snapshot().gatewayError).toContain("spawn boom");
    // 再次 spawn 清掉旧 timer
    (gateway as unknown as { spawnConsumer(c: string): void }).spawnConsumer("messages");
    gateway.stop();
  });

  it("child error 事件 → 异常退出处理；close 在 settled 后静默", async () => {
    const child = fakeChild();
    const { gateway } = gatewayOf({ spawnEvents: () => child as unknown as import("node:child_process").ChildProcess });
    (gateway as unknown as { spawnConsumer(c: string): void }).spawnConsumer("messages");
    child.emit("error", new Error("pipe broke"));
    expect(gateway.snapshot().gatewayError).toContain("pipe broke");
    // settled 后 close/error 不再处理
    child.emit("error", new Error("again"));
    child.emit("close", 1, null);
    gateway.stop();
  });

  it("close 在 stopping 后静默；stdout 半行超长丢弃；坏行跳过", async () => {
    const child = fakeChild();
    const { gateway, sent } = gatewayOf({ spawnEvents: () => child as unknown as import("node:child_process").ChildProcess });
    (gateway as unknown as { spawnConsumer(c: string): void }).spawnConsumer("messages");
    child.stdout.emit("data", "not-json\n");
    child.stdout.emit("data", "x".repeat(1_000_001));
    await flush();
    expect(sent).toHaveLength(0);
    gateway.stop();
    child.emit("close", 1, null);
    expect(gateway.snapshot().state).toBe("off");
  });

  it("stderr：超 20 行滚动截尾；ready marker 恢复并保留永久错误提示", () => {
    const messages = fakeChild();
    const cardActions = fakeChild();
    const spawned: Record<string, FakeChild> = {};
    const { gateway } = gatewayOf({
      spawnEvents: (_cli, eventKey) => {
        const child = eventKey === "card.action.trigger" ? cardActions : messages;
        spawned[eventKey] = child;
        return child as unknown as import("node:child_process").ChildProcess;
      },
    });
    (gateway as unknown as { spawnAll(): void }).spawnAll();
    // messages 通道滚动截尾
    for (let i = 0; i < 25; i += 1) {
      messages.stderr.emit("data", `warn ${i}\n`);
    }
    // cardActions 通道报未订阅 → 永久错误
    cardActions.stderr.emit(
      "data",
      "EventKey card.action.trigger requires callbacks not subscribed\n",
    );
    // messages ready marker 恢复 → 保留 cardActions 的永久错误
    messages.stderr.emit("data", "[event] ready event_key=im.message.receive_v1\n");
    expect(gateway.snapshot().gatewayError).toContain("card.action.trigger");
    // 再次 ready marker 不重复广播状态变化
    messages.stderr.emit("data", "[event] ready event_key=im.message.receive_v1\n");
    gateway.stop();
  });

  it("handleEventLine：同 message_id 重投只处理一次；handleText 抛错被吞", async () => {
    const listSessions = vi.fn(() => {
      throw new Error("db down");
    });
    const child = fakeChild();
    const { gateway } = gatewayOf({
      listSessions,
      spawnEvents: () => child as unknown as import("node:child_process").ChildProcess,
    });
    (gateway as unknown as { spawnConsumer(c: string): void }).spawnConsumer("messages");
    const line = JSON.stringify({
      message_id: "om_dup",
      chat_id: "oc_1",
      chat_type: "p2p",
      message_type: "text",
      sender_id: "ou_allowed",
      sender_type: "user",
      content: "列表",
    });
    child.stdout.emit("data", `${line}\n${line}\n`);
    await flush();
    await flush();
    expect(listSessions).toHaveBeenCalledTimes(1);
    gateway.stop();
  });

  it("未授权私信回执独立通道：cliPath 缺失时静默", async () => {
    const sendMessage = vi.fn(async (_cli: string, _open: string, _markdown: string) => null);
    const child = fakeChild();
    const { gateway } = gatewayOf({
      sendMessage,
      spawnEvents: () => child as unknown as import("node:child_process").ChildProcess,
    });
    (gateway as unknown as { spawnConsumer(c: string): void }).spawnConsumer("messages");
    (gateway as unknown as { cliPath: string | null }).cliPath = null;
    child.stdout.emit(
      "data",
      `${JSON.stringify({
        message_id: "om_x",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        sender_id: "ou_intruder",
        sender_type: "user",
        content: "列表",
      })}\n`,
    );
    await flush();
    await flush();
    expect(sendMessage).not.toHaveBeenCalled();

    // cliPath 就绪后同一场景回无权限提示（且 message_id 去重防重投）
    (gateway as unknown as { cliPath: string | null }).cliPath = "lark-cli-stub";
    child.stdout.emit(
      "data",
      `${JSON.stringify({
        message_id: "om_y",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        sender_id: "ou_intruder",
        sender_type: "user",
        content: "列表",
      })}\n`,
    );
    await flush();
    await flush();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]?.[2]).toContain("无权限");
  });

  it("defaultSendMessage：cardJson 走 interactive，markdown 走 --markdown；defaultUpdateCard 走 api POST", async () => {
    // promisify(execFile) 在替身下按回调参数原样 resolve：给足 {stdout} 才能解析出 message_id
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        callback: (err: Error | null, value?: { stdout: string }) => void,
      ) => callback(null, { stdout: JSON.stringify({ ok: true, data: { message_id: "om_1" } }) }),
    );
    // 不注入 sendMessage/updateCard → 走默认封装
    const gateway = new LarkGateway({
      listSessions: () => [],
      resolveAsk: () => true,
      onStateChange: () => undefined,
    });
    (gateway as unknown as { cliPath: string }).cliPath = "lark-cli-stub";
    (gateway as unknown as { allowedOpenId: string }).allowedOpenId = "ou_allowed";
    (gateway as unknown as { state: string }).state = "ready";

    await gateway.sendMarkdown("hello");
    let call = execFileMock.mock.calls.at(-1);
    expect(call?.[0]).toBe("lark-cli-stub");
    expect(call?.[1]).toContain("--markdown");
    expect(call?.[1]).toContain("--idempotency-key");

    gateway.pushAsk(
      { askId: "a1", toolCallId: "t", question: "q", options: ["A"], allowFreeText: true },
      "s1",
      "会话",
    );
    // 默认 sendMessage 经 execFile promisify（execFileMock 回调同步 resolve）：
    // 微任务 2 tick 不够，用宏任务确保卡片发送落账
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    call = execFileMock.mock.calls.at(-1);
    expect(call?.[1]).toContain("--msg-type");
    expect(call?.[1]).toContain("interactive");

    // updateCard：带 token 写回成功 → api POST 替换卡片
    const line = JSON.stringify({
      event_id: "ev-1",
      operator_id: "ou_allowed",
      message_id: "om_1",
      chat_id: "oc_1",
      action_tag: "button",
      action_value: buildAskActionValue("a1", 1, "A"),
      option: "",
      options: "",
      form_value: "",
      token: "tk-1",
      card_content: "",
    });
    (gateway as unknown as { handleCardActionLine(l: string): void }).handleCardActionLine(line);
    await flush();
    await flush();
    await flush();
    const updateCall = execFileMock.mock.calls.find((item) =>
      (item[1] as string[]).some((arg) => String(arg).includes("/open-apis/interactive/v1/card/update")),
    );
    expect(updateCall).toBeTruthy();
    expect(updateCall?.[1]).toContain("api");
  });

  it("sendTestAskCard：未配置操控者报错；就绪时发测试卡片", async () => {
    const gateway = new LarkGateway({
      listSessions: () => [],
      resolveAsk: () => false,
      onStateChange: () => undefined,
      sendMessage: vi.fn(async () => null),
    });
    expect(gateway.sendTestAskCard().ok).toBe(false);
    (gateway as unknown as { cliPath: string }).cliPath = "lark-cli-stub";
    (gateway as unknown as { allowedOpenId: string }).allowedOpenId = "ou_allowed";
    (gateway as unknown as { state: string }).state = "ready";
    expect(gateway.sendTestAskCard()).toEqual({ ok: true });
  });

  it("无 allowedOpenId 发送 → 记录失败原因，下一条消息前置短提示", async () => {
    const sendMessage = vi.fn(async (_cli: string, _open: string, _markdown: string) => null);
    const gateway = new LarkGateway({
      listSessions: () => [],
      resolveAsk: () => false,
      onStateChange: () => undefined,
      sendMessage,
    });
    (gateway as unknown as { cliPath: string }).cliPath = "lark-cli-stub";
    (gateway as unknown as { state: string }).state = "ready";
    await gateway.sendMarkdown("第一条");
    expect(sendMessage).not.toHaveBeenCalled();
    (gateway as unknown as { allowedOpenId: string }).allowedOpenId = "ou_allowed";
    await gateway.sendMarkdown("第二条");
    expect(sendMessage.mock.calls[0]?.[2]).toContain("上一条消息发送失败");
    expect(sendMessage.mock.calls[0]?.[2]).toContain("第二条");
  });
});

describe("项目指令边界分支", () => {
  it("「继续」缺消息 → 用法提示；有绑定时续聊", async () => {
    const continueChat = vi.fn(async () => ({ ok: true, title: "T" }));
    const { gateway, sent } = gatewayOf({ continueChat });
    await (gateway as unknown as { handleText(t: string): Promise<void> }).handleText("继续");
    expect(sent[0]).toContain("继续 <消息>");
    gateway.trackSession("s1", "T");
    await (gateway as unknown as { handleText(t: string): Promise<void> }).handleText("继续 加一句");
    expect(continueChat).toHaveBeenCalledWith("s1", "加一句");
  });

  it("「新会话」强制新建（hint 变化）；项目无本地路径提示", async () => {
    const startChat = vi.fn(async () => ({ ok: true, sessionId: "s1", title: "t" }));
    const { gateway, sent } = gatewayOf({
      startChat,
      listProjects: () => [projectOf({ id: "w1", name: "zen", path: "" })],
    });
    await (gateway as unknown as { handleText(t: string): Promise<void> }).handleText("新会话 你好");
    expect(startChat).toHaveBeenCalledWith(null, "你好");
    expect(sent[0]).not.toContain("可另起会话");

    sent.length = 0;
    await (gateway as unknown as { handleText(t: string): Promise<void> }).handleText("对话 zen hi");
    expect(sent[0]).toContain("没有本地路径");
  });

  it("网关未装配 startChat：普通文本与对话指令均提示", async () => {
    const { gateway, sent } = gatewayOf({
      listProjects: () => [projectOf({ id: "w1", name: "zen", path: "/tmp/zen" })],
    });
    await (gateway as unknown as { handleText(t: string): Promise<void> }).handleText("你好");
    expect(sent[0]).toContain("网关未装配会话启动能力");
    sent.length = 0;
    await (gateway as unknown as { handleText(t: string): Promise<void> }).handleText("对话 zen hi");
    expect(sent[0]).toContain("网关未装配会话启动能力");
  });

  it("分支获取失败 → 错误摘要；切换成功/失败分支文案", async () => {
    const projects = () => [projectOf({ id: "w1", name: "zen", path: "/tmp/zen" })];
    const failing = gatewayOf({
      listProjects: projects,
      listBranches: vi.fn(async () => {
        throw new Error("not a git repo");
      }),
    });
    await (failing.gateway as unknown as { handleText(t: string): Promise<void> }).handleText("分支 zen");
    expect(failing.sent[0]).toContain("获取分支失败");
    expect(failing.sent[0]).toContain("not a git repo");

    const okCheckout = gatewayOf({
      listProjects: projects,
      checkoutBranch: vi.fn(async () => ({ ok: true })),
    });
    await (okCheckout.gateway as unknown as { handleText(t: string): Promise<void> }).handleText("切换 zen dev");
    expect(okCheckout.sent[0]).toContain("✅ 已切换到分支 dev");

    const badCheckout = gatewayOf({
      listProjects: projects,
      checkoutBranch: vi.fn(async () => ({ ok: false, error: "分支不存在" })),
    });
    await (badCheckout.gateway as unknown as { handleText(t: string): Promise<void> }).handleText("切换 zen nope");
    expect(badCheckout.sent[0]).toContain("❌ 切换失败：分支不存在");

    const badCommit = gatewayOf({
      listProjects: projects,
      commitProject: vi.fn(async () => ({ ok: false, error: "钩子拒绝" })),
    });
    await (badCommit.gateway as unknown as { handleText(t: string): Promise<void> }).handleText("提交 zen x");
    expect(badCommit.sent[0]).toContain("❌ 提交失败：钩子拒绝");
  });
});
