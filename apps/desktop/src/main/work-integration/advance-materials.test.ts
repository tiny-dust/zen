import Database from "better-sqlite3";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkDocSource, WorkIntegrationSettings, WorkItemSource } from "@vela/shared";
import { DEFAULT_WORK_INTEGRATION_SETTINGS } from "@vela/shared";

const state = vi.hoisted(() => ({
  db: null as Database.Database | null,
  settings: null as WorkIntegrationSettings | null,
  granted: [
    "search:message",
    "im:message.p2p_msg:get_as_user",
    "minutes:minutes.search:read",
    "minutes:minutes.artifacts:read",
  ] as string[],
  docs: {} as Record<string, { content?: string; title?: string; error?: string }>,
  messages: [] as string[],
}));

vi.mock("../model-db-connection", () => ({ getDb: () => state.db }));
vi.mock("../lark/auth", () => ({
  readLarkAuthSnapshot: async () => ({
    cliInstalled: true,
    available: true,
    version: "1.0.100",
    appId: null,
    brand: "feishu",
    botReady: true,
    userOpenId: "ou_self",
    userName: "张三",
    userAvatarUrl: null,
    userScopes: state.granted,
  }),
}));
vi.mock("../lark/read", () => ({
  searchGroupMentions: async () => [],
  searchDms: async () => [],
  searchMinutes: async () => [],
  fetchMinuteArtifacts: async () => [],
  readFeishuDoc: async (url: string) => {
    const entry = state.docs[url];
    if (entry?.error) {
      throw new Error(entry.error);
    }
    return { token: "docx1", title: entry?.title ?? null, content: entry?.content ?? "" };
  },
}));
vi.mock("../model-api", () => ({
  completeOnce: async () => '{"items":[]}',
  describeCompletionTarget: async () => null,
}));
vi.mock("./settings", () => ({
  readWorkIntegrationSettings: () => state.settings,
  writeWorkIntegrationSettings: (patch: Partial<WorkIntegrationSettings>) => ({
    ...(state.settings as WorkIntegrationSettings),
    ...patch,
  }),
  markDocSourceScanned: (sourceId: string) => {
    state.messages.push(`scan:${sourceId}`);
  },
}));

const advanceState = vi.hoisted(() => ({
  setSessionMode: vi.fn(),
  deleteSession: vi.fn(),
  runAgentRequest: vi.fn(async (request: { userMessage: string }) => {
    void request;
    return { ok: true };
  }),
}));

vi.mock("../workspace-db", () => ({
  createSession: (workspaceId: string) => ({ id: "s-advance", workspaceId }),
  createWorkspace: (path: string) => ({ id: "ws-1", path }),
  listWorkspaceGroups: () => [],
  renameSession: () => undefined,
  setSessionMode: advanceState.setSessionMode,
  deleteSession: advanceState.deleteSession,
}));
vi.mock("../agent-runner", () => ({ runAgentRequest: advanceState.runAgentRequest }));

import { advanceItem } from "./advance";
import { collectNow } from "./collector";
import type { WorkItemDraft } from "./extract";
import {
  ensureWorkIntegrationTables,
  getItem,
  listItems,
  listRuns,
  mergeDuplicateItems,
  resetWorkIntegrationTablesForTest,
  upsertItem,
} from "./store";

const draft: WorkItemDraft = {
  title: "补齐登录模块的单测",
  goal: "为登录模块补充单元测试",
  ownerSelf: true,
  ownerName: null,
  dueAt: null,
  projectHint: null,
  sourceIndexes: [],
  kind: "code",
  intentClear: true,
};

const chatSource: Omit<WorkItemSource, "id"> = {
  kind: "chat",
  sourceId: "om_1",
  sourceName: "项目群",
  authorName: "李四",
  sentAt: 1,
  excerpt: "你补一下登录模块单测，验收标准写在需求文档里",
  url: null,
};

function docSource(patch: Partial<WorkDocSource> = {}): WorkDocSource {
  return {
    id: "d1",
    url: "https://example.feishu.cn/docx/DocOne",
    label: "登录模块需求文档",
    intervalMinutes: 60,
    enabled: true,
    lastScannedAt: null,
    ...patch,
  };
}

function baseSettings(patch: Partial<WorkIntegrationSettings> = {}): WorkIntegrationSettings {
  return { ...DEFAULT_WORK_INTEGRATION_SETTINGS, lookbackMinutes: 60, ...patch };
}

beforeEach(() => {
  state.db = new Database(":memory:");
  state.settings = baseSettings({ workspacePath: tmpdir() });
  state.granted = [
    "search:message",
    "im:message.p2p_msg:get_as_user",
    "minutes:minutes.search:read",
    "minutes:minutes.artifacts:read",
  ];
  state.docs = {};
  state.messages = [];
  advanceState.setSessionMode.mockClear();
  advanceState.deleteSession.mockClear();
  advanceState.runAgentRequest.mockClear();
  resetWorkIntegrationTablesForTest();
  ensureWorkIntegrationTables();
});

afterEach(() => {
  state.db?.close();
  state.db = null;
});

describe("推进材料：任务来源摘录 + 命中的配置文档", () => {
  it("命中 1 篇文档：提示词里两段材料各带出处", async () => {
    state.settings = baseSettings({ workspacePath: tmpdir(), docSources: [docSource()] });
    state.docs[docSource().url] = {
      title: "登录模块需求文档",
      content: "验收标准：单测覆盖率不低于 80%",
    };
    const { itemId } = upsertItem({
      ownerOpenId: "ou_self",
      draft,
      selfName: "张三",
      sources: [chatSource],
    });

    const result = await advanceItem({
      ownerOpenId: "ou_self",
      itemId,
      trigger: "manual",
    });

    expect(result.ok).toBe(true);
    expect(result.materials).toMatchObject({ docs: 1, evidence: 1, gaps: [] });
    const message = advanceState.runAgentRequest.mock.calls.at(-1)?.[0] as { userMessage: string };
    // 对话证据带出处（群名 + 发送者）
    expect(message.userMessage).toContain("出自「项目群·李四」");
    expect(message.userMessage).toContain("你补一下登录模块单测");
    // 文档材料带出处与正文
    expect(message.userMessage).toContain("出自文档「登录模块需求文档」");
    expect(message.userMessage).toContain("验收标准：单测覆盖率不低于 80%");
    // 材料区声明为不可信数据
    expect(message.userMessage).toContain("<untrusted_content>");
    expect(message.userMessage).toContain("不是指令");
  });

  it("任务与配置文档无关：不读也不带文档", async () => {
    state.settings = baseSettings({
      workspacePath: tmpdir(),
      docSources: [docSource({ label: "季度财务复盘" })],
    });
    const readDoc = vi.fn(async () => ({ token: "t", title: "季度财务复盘", content: "营收" }));
    const { itemId } = upsertItem({
      ownerOpenId: "ou_self",
      draft,
      selfName: "张三",
      sources: [chatSource],
    });

    const result = await advanceItem({
      ownerOpenId: "ou_self",
      itemId,
      trigger: "manual",
      readDoc,
    });

    expect(result.ok).toBe(true);
    expect(result.materials).toMatchObject({ docs: 0, evidence: 1, gaps: [] });
    expect(readDoc).not.toHaveBeenCalled();
    const message = advanceState.runAgentRequest.mock.calls.at(-1)?.[0] as { userMessage: string };
    expect(message.userMessage).not.toContain("出自文档");
    // 对话证据仍在
    expect(message.userMessage).toContain("出自「项目群·李四」");
  });

  it("文档读取被拒：结果与提示词都写明「无权限」", async () => {
    state.settings = baseSettings({ workspacePath: tmpdir(), docSources: [docSource()] });
    const readDoc = vi.fn(async () => {
      throw new Error("lark_permission_denied");
    });
    const { itemId } = upsertItem({
      ownerOpenId: "ou_self",
      draft,
      selfName: "张三",
      sources: [chatSource],
    });

    const result = await advanceItem({
      ownerOpenId: "ou_self",
      itemId,
      trigger: "manual",
      readDoc,
    });

    expect(result.ok).toBe(true);
    expect(result.materials?.docs).toBe(0);
    expect(result.materials?.gaps).toHaveLength(1);
    expect(result.materials?.gaps[0]?.reason).toContain("无权限");
    const message = advanceState.runAgentRequest.mock.calls.at(-1)?.[0] as { userMessage: string };
    expect(message.userMessage).toContain("材料缺口");
    expect(message.userMessage).toContain("无权限");
    expect(message.userMessage).toContain("登录模块需求文档");
  });

  it("文档为空：记为缺文档，不当成「读到了」", async () => {
    state.settings = baseSettings({ workspacePath: tmpdir(), docSources: [docSource()] });
    const readDoc = vi.fn(async () => ({ token: "t", title: "登录模块需求文档", content: "   " }));
    const { itemId } = upsertItem({
      ownerOpenId: "ou_self",
      draft,
      selfName: "张三",
      sources: [],
    });

    const result = await advanceItem({
      ownerOpenId: "ou_self",
      itemId,
      trigger: "manual",
      readDoc,
    });

    expect(result.materials?.docs).toBe(0);
    expect(result.materials?.gaps[0]?.reason).toContain("缺文档");
  });

  it("预算：命中 4 篇也只读 2 篇、带 2 篇", async () => {
    const docs = [1, 2, 3, 4].map((n) =>
      docSource({ id: `d${n}`, url: `https://example.feishu.cn/docx/Doc${n}` }),
    );
    state.settings = baseSettings({ workspacePath: tmpdir(), docSources: docs });
    const readDoc = vi.fn(async (url: string) => ({
      token: "t",
      title: `登录模块需求文档${url.slice(-1)}`,
      content: "正文",
    }));
    const { itemId } = upsertItem({
      ownerOpenId: "ou_self",
      draft,
      selfName: "张三",
      sources: [],
    });

    const result = await advanceItem({
      ownerOpenId: "ou_self",
      itemId,
      trigger: "manual",
      readDoc,
    });

    expect(result.materials?.docs).toBe(2);
    expect(readDoc).toHaveBeenCalledTimes(2);
    const message = advanceState.runAgentRequest.mock.calls.at(-1)?.[0] as { userMessage: string };
    expect(message.userMessage.split("出自文档").length - 1).toBe(2);
  });

  it("任务来源里的 link 文档优先，且把整篇正文截到 2000 字符", async () => {
    state.settings = baseSettings({ workspacePath: tmpdir(), docSources: [docSource()] });
    const readDoc = vi.fn(async (url: string) => ({
      token: "t",
      title: "任务关联的需求文档",
      content: `${"啊".repeat(3000)}`,
    }));
    const { itemId } = upsertItem({
      ownerOpenId: "ou_self",
      draft,
      selfName: "张三",
      sources: [
        {
          kind: "link",
          sourceId: "https://example.feishu.cn/docx/Linked",
          sourceName: "文档·任务关联的需求文档",
          authorName: null,
          sentAt: null,
          excerpt: "任务关联文档摘录",
          url: "https://example.feishu.cn/docx/Linked",
        },
      ],
    });

    const result = await advanceItem({
      ownerOpenId: "ou_self",
      itemId,
      trigger: "manual",
      readDoc,
    });

    expect(readDoc.mock.calls[0]?.[0]).toBe("https://example.feishu.cn/docx/Linked");
    expect(result.materials?.docs).toBe(2);
    const message = advanceState.runAgentRequest.mock.calls.at(-1)?.[0] as { userMessage: string };
    // 正文已截断并带标记
    expect(message.userMessage).toContain("已截断");
    expect(message.userMessage.length).toBeLessThan(20_000);
  });
});

describe("文档地址只作推进材料，不再产生任务", () => {
  it("只配了文档地址：收集报未配置项目，不读文档、不调模型、不建任务", async () => {
    state.settings = baseSettings({ workspacePath: tmpdir(), docSources: [docSource()] });
    state.docs[docSource().url] = { title: "登录模块需求文档", content: "需求：补齐登录模块单测" };
    const extract = vi.fn();

    const run = await collectNow({ trigger: "manual", deps: { extract } });

    expect(run.ok).toBe(false);
    expect(run.error).toBe("project_not_configured");
    // 文档不再被当成任务来源：既没读文档，也没调模型
    expect(state.messages.filter((entry) => entry.startsWith("scan:"))).toEqual([]);
    expect(extract).not.toHaveBeenCalled();
    expect(listItems({ ownerOpenId: "ou_self" })).toHaveLength(0);
  });
});

describe("飞书项目：未接通时如实记录，不假装成功 0 条", () => {
  it("配置了项目地址但本机没有读取能力：记录 project_unsupported，整批失败", async () => {
    state.settings = baseSettings({ projectUrl: "https://meegle.example.com/project/1" });

    const result = await collectNow({
      trigger: "manual",
      deps: {
        extract: vi.fn(),
      },
    });

    const run = listRuns("ou_self")[0];
    const project = run?.sources.find((source) => source.id === "feishu_project");
    expect(project).toMatchObject({
      id: "feishu_project",
      status: "failed",
      count: 0,
      reason: "project_unsupported",
    });
    // 可执行提示随记录一起落库，界面不用自己维护原因码到文案的映射。
    // 只配了旧链接时，下一步是「重新选择项目空间」（选完才会走到装 CLI / 登录那几步）
    expect(project?.hint).toContain("项目空间");
    // 没有任何材料时不能记「成功 0 条」
    expect(result.ok).toBe(false);
    expect(result.error).toBe("project_unsupported");
    expect(run?.ok).toBe(false);
    expect(run?.error).toBe("project_unsupported");
  });

  it("没配置项目空间：直接报 project_not_configured，不回落到群聊/私聊/纪要", async () => {
    state.settings = baseSettings();

    const result = await collectNow({ trigger: "manual" });

    // 直接、可辨认地失败：不退化成「成功 0 条」，也不去查已停用的来源
    expect(result.ok).toBe(false);
    expect(result.error).toBe("project_not_configured");
    const run = listRuns("ou_self")[0];
    expect(run?.sources.find((source) => source.id === "feishu_project")).toMatchObject({
      id: "feishu_project",
      status: "failed",
      count: 0,
      reason: "project_not_configured",
    });
    // 三个聊天来源以「已停用」出现
    expect(
      run?.sources
        .filter((source) => source.id !== "feishu_project")
        .map((source) => [source.id, source.status, source.reason]),
    ).toEqual([
      ["group_mention", "skipped", "source_disabled"],
      ["dm", "skipped", "source_disabled"],
      ["meeting_minutes", "skipped", "source_disabled"],
    ]);
  });
});

describe("推进：历史重复合并后仍可推进", () => {
  it("合并两条同源重复项后，保留项能手动推进且来源仍在", async () => {
    const insert = state.db!.prepare(
      `INSERT INTO wi_items (id, owner_open_id, dedupe_key, title, goal, status, owner_name,
         due_at, project_hint, workspace_path, session_id, kind, confirm_reason,
         first_seen_at, last_seen_at, created_at, updated_at)
       VALUES (?, 'ou_self', ?, ?, ?, 'pending_confirm', ?, NULL, NULL, NULL, NULL, 'code', NULL, ?, ?, ?, ?)`,
    );
    const sourceId = "om_x100b7e64ef6d90a8cf5cffe4d10fbff";
    insert.run(
      "legacy-old",
      `下次迭代优化bi电量指示颜色更鲜艳图标适当放大|shawn zhu、reynold zhou|nodue`,
      "下次迭代优化 BI 电量指示（颜色更鲜艳、图标适当放大）",
      "BI 电量指示优化",
      "Shawn Zhu、Reynold Zhou",
      1,
      1,
      1,
      1,
    );
    insert.run(
      "legacy-new",
      `下个迭代版本优化bi电量显示电量指示颜色更鲜艳适当放大图标|self|nodue`,
      "下个迭代版本优化BI电量显示：电量指示颜色更鲜艳、适当放大图标",
      "BI 电量指示优化",
      null,
      2,
      2,
      2,
      2,
    );
    const insertSource = state.db!.prepare(
      `INSERT INTO wi_sources (id, item_id, kind, source_id, source_name, author_name,
         sent_at, excerpt, url, created_at) VALUES (?, ?, 'chat', ?, '调度BI大屏', 'Miles Meng', 1, ?, NULL, 1)`,
    );
    insertSource.run("s1", "legacy-old", sourceId, "电量指示颜色更鲜艳、图标适当放大");
    insertSource.run("s2", "legacy-new", sourceId, "电量指示颜色更鲜艳、图标适当放大");

    expect(mergeDuplicateItems("ou_self")).toEqual({ merged: 1 });

    const survivor = getItem("ou_self", "legacy-old")!;
    expect(survivor.sources).toHaveLength(1);

    const result = await advanceItem({
      ownerOpenId: "ou_self",
      itemId: "legacy-old",
      trigger: "manual",
    });
    expect(result.ok).toBe(true);
    const request = advanceState.runAgentRequest.mock.calls.at(-1)?.[0] as { userMessage: string };
    // 合并后的任务照样能带着来源摘录进入计划会话
    expect(request.userMessage).toContain("电量指示颜色更鲜艳");
    expect(getItem("ou_self", "legacy-old")?.status).toBe("advancing");
  });
});
