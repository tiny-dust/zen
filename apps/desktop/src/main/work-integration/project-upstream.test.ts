import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkIntegrationSettings } from "@vela/shared";
import { DEFAULT_WORK_INTEGRATION_SETTINGS } from "@vela/shared";

/**
 * 项目来源的两个行为：
 * 1) 同一条工单只更新同一条任务（改名不新建、已完成/已删除不复活、上游状态刷新）；
 * 2) 上游离开允许状态后停止后续自动推进，但不取消会话、不标完成；
 * 3) 自动推进覆盖**所有**未完成任务（不只本轮新建），有上限、不重复启动。
 */

const state = vi.hoisted(() => ({
  db: null as Database.Database | null,
  settings: null as WorkIntegrationSettings | null,
  /** 本轮「按允许状态」读到的工单（与真实读取口径一致：已经过滤过状态） */
  projectItems: [] as ProjectWorkItem[],
  /** 按 ID 复查的返回（模拟已跟踪工单的真实快照） */
  rereadStates: [] as TrackedProjectState[],
  rereadCalls: [] as Array<Array<{ typeKey: string; id: string }>>,
  /** 本轮模型输出（原始 JSON items） */
  drafts: [] as Array<Record<string, unknown>>,
  /** 自动推进实际收到的任务 id（按调用顺序） */
  advanced: [] as string[],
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
    userScopes: ["search:message", "im:message.p2p_msg:get_as_user"],
  }),
}));
vi.mock("../lark/read", () => ({
  searchGroupMentions: async () => [],
  searchDms: async () => [],
  searchMinutes: async () => [],
  fetchMinuteArtifacts: async () => [],
  readFeishuDoc: async () => {
    throw new Error("unused");
  },
  SOURCE_UNSUPPORTED: "source_unsupported",
}));
vi.mock("../model-api", () => ({
  completeOnce: async () => '{"items":[]}',
  completeOnceWithUsage: async () => ({
    text: JSON.stringify({ items: state.drafts }),
    finishReason: "stop",
  }),
  describeCompletionTarget: async () => null,
}));
vi.mock("./settings", () => ({
  readWorkIntegrationSettings: () => state.settings,
  writeWorkIntegrationSettings: (patch: Partial<WorkIntegrationSettings>) => ({
    ...(state.settings as WorkIntegrationSettings),
    ...patch,
  }),
  markDocSourceScanned: () => undefined,
}));
// 自动推进只关心「有没有被调用、调了哪些」：真实实现会建会话，这里不落库
vi.mock("./advance", () => ({
  advanceItem: async (input: { itemId: string }) => {
    state.advanced.push(input.itemId);
    return { ok: true, sessionId: "s-mock" };
  },
}));

import { collectNow } from "./collector";
import type { ProjectWorkItem, TrackedProjectState } from "./project";
import {
  ensureWorkIntegrationTables,
  getItem,
  listItems,
  resetWorkIntegrationTablesForTest,
  updateItem,
  upsertItem,
} from "./store";

const OWNER = "ou_self";
const PROJECT = "proj_a";

function baseSettings(patch: Partial<WorkIntegrationSettings> = {}): WorkIntegrationSettings {
  return {
    ...DEFAULT_WORK_INTEGRATION_SETTINGS,
    lookbackMinutes: 60,
    projectKey: PROJECT,
    projectName: "A 空间",
    ...patch,
  };
}

function projectItem(patch: Partial<ProjectWorkItem> = {}): ProjectWorkItem {
  return {
    projectKey: PROJECT,
    typeKey: "story",
    id: "1",
    title: "支持批量导出",
    kind: "requirement",
    status: "进行中",
    relations: ["owner"],
    ownerSummary: "张三",
    updatedAt: Date.parse("2026-12-01T00:00:00"),
    url: "https://project.feishu.cn/proj_a/cpxq/detail/1",
    ...patch,
  };
}

function trackedState(patch: Partial<TrackedProjectState> = {}): TrackedProjectState {
  return {
    projectKey: PROJECT,
    typeKey: "story",
    id: "1",
    title: "支持批量导出",
    status: "进行中",
    active: true,
    updatedAt: null,
    ...patch,
  };
}

/** 项目工单来源：自动推进只认这种来源（历史群聊/文档任务不再推进） */
function projectSource(title: string) {
  return {
    kind: "project" as const,
    sourceId: `proj_a|story|${title}`,
    sourceName: `飞书项目·需求·${title}`,
    authorName: "张三",
    sentAt: 1,
    excerpt: "状态：进行中；类型：需求",
    url: "https://project.feishu.cn/proj_a/cpxq/detail/1",
  };
}

/** 模型草稿：只给白名单字段，sourceIndexes[0] 指向本轮唯一一张工单 */
function projectDraft(title: string, patch: Record<string, unknown> = {}) {
  return {
    title,
    ownerSelf: true,
    ownerName: null,
    dueAt: null,
    projectHint: "A 空间",
    goal: `完成${title}`,
    kind: "code",
    intentClear: true,
    sourceIndexes: [0],
    ...patch,
  };
}

async function collect(deps: { projectItems?: ProjectWorkItem[] } = {}) {
  state.projectItems = deps.projectItems ?? state.projectItems;
  return collectNow({
    trigger: "manual",
    deps: {
      readProjectWorkItems: async () => state.projectItems,
      readTrackedProjectStates: async (_projectKey, targets) => {
        state.rereadCalls.push(targets);
        return state.rereadStates;
      },
    },
  });
}

beforeEach(() => {
  state.db = new Database(":memory:");
  state.settings = baseSettings();
  state.projectItems = [];
  state.rereadStates = [];
  state.rereadCalls = [];
  state.drafts = [];
  state.advanced = [];
  resetWorkIntegrationTablesForTest();
  ensureWorkIntegrationTables();
});

afterEach(() => {
  state.db?.close();
  state.db = null;
});

describe("项目来源：同一条工单只更新原任务", () => {
  it("工单改名 + 状态快照刷新：id 不变、不新建、状态不被改动", async () => {
    state.drafts = [projectDraft("支持批量导出")];
    await collect({ projectItems: [projectItem()] });

    const first = listItems({ ownerOpenId: OWNER });
    expect(first).toHaveLength(1);
    const itemId = first[0]!.id;
    expect(first[0]).toMatchObject({
      upstreamStatus: "进行中",
      upstreamActive: true,
      status: "todo",
    });

    // 第二轮：同一工单改名（模型也换了措辞）
    state.drafts = [projectDraft("支持批量导出（含权限）")];
    await collect({
      projectItems: [projectItem({ title: "支持批量导出（含权限）", status: "开始" })],
    });

    const second = listItems({ ownerOpenId: OWNER });
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({
      id: itemId,
      title: "支持批量导出（含权限）",
      upstreamStatus: "开始",
      upstreamActive: true,
    });
  });

  it("已完成/已删除的工单任务不复活、不重开", async () => {
    state.drafts = [projectDraft("支持批量导出")];
    await collect({ projectItems: [projectItem()] });
    const itemId = listItems({ ownerOpenId: OWNER })[0]!.id;

    expect(updateItem(OWNER, itemId, { status: "done" })?.status).toBe("done");
    state.drafts = [projectDraft("支持批量导出")];
    await collect({ projectItems: [projectItem({ title: "支持批量导出 v2" })] });

    const items = listItems({ ownerOpenId: OWNER });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: itemId, status: "done" });
  });
});

describe("项目来源：上游离开允许状态", () => {
  it("按工单 ID 复查到「已结束」→ upstreamActive=false，写清原因，不取消会话、不标完成", async () => {
    state.settings = baseSettings({ autoAdvance: true, workspacePath: "/tmp" });
    state.drafts = [projectDraft("支持批量导出")];
    await collect({ projectItems: [projectItem()] });
    const itemId = listItems({ ownerOpenId: OWNER })[0]!.id;
    expect(state.advanced).toEqual([itemId]);

    // 模拟已有一个正在跑的执行会话
    updateItem(OWNER, itemId, { status: "advancing", sessionId: "s-existing" });

    // 第二轮：允许状态列表里已经读不到它，按 ID 复查到「已结束」
    state.drafts = [];
    state.rereadStates = [
      trackedState({ title: "支持批量导出", status: "已结束", active: false }),
    ];
    await collect({ projectItems: [] });

    expect(state.rereadCalls).toEqual([[{ typeKey: "story", id: "1" }]]);
    const item = getItem(OWNER, itemId);
    expect(item).toMatchObject({
      upstreamStatus: "已结束",
      upstreamActive: false,
      status: "advancing",
      sessionId: "s-existing",
    });
    // 原因写清楚（状态名带上），会话没有被取消、任务没有被标完成
    expect(item?.blockedReason).toBe("upstream_inactive:已结束");
    // 自动推进没有被再次触发（会话存在 + 上游已离开）
    expect(state.advanced).toEqual([itemId]);
  });

  it("复查查不到（权限变化 / 被删）时不改快照，也不判完成", async () => {
    state.drafts = [projectDraft("支持批量导出")];
    await collect({ projectItems: [projectItem()] });
    const itemId = listItems({ ownerOpenId: OWNER })[0]!.id;

    state.drafts = [];
    state.rereadStates = [];
    await collect({ projectItems: [] });

    expect(getItem(OWNER, itemId)).toMatchObject({
      upstreamStatus: "进行中",
      upstreamActive: true,
      status: "todo",
    });
  });
});

describe("自动推进：覆盖所有未完成任务", () => {
  it("覆盖上一轮遗留的 todo（不只本轮新建），每轮最多 5 条、同轮不重复", async () => {
    state.settings = baseSettings({ autoAdvance: true, workspacePath: "/tmp" });

    // 6 条遗留未完成任务（越晚更新的越先被推进）
    const seeded: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const result = upsertItem({
        ownerOpenId: OWNER,
        draft: {
          title: `遗留任务 ${index}`,
          goal: `做完 ${index}`,
          ownerSelf: true,
          ownerName: null,
          dueAt: null,
          projectHint: null,
          sourceIndexes: [],
          kind: "code",
          intentClear: true,
        },
        sources: [projectSource(`遗留 ${index}`)],
        selfName: "张三",
        now: 1_000 + index,
      });
      seeded.push(result.itemId);
    }
    // 已推进中 / 被阻塞的两条不该被选中
    const running = upsertItem({
      ownerOpenId: OWNER,
      draft: {
        title: "已推进的任务",
        goal: "已推进",
        ownerSelf: true,
        ownerName: null,
        dueAt: null,
        projectHint: null,
        sourceIndexes: [],
        kind: "code",
        intentClear: true,
      },
      sources: [],
      selfName: "张三",
      now: 2_000,
    });
    updateItem(OWNER, running.itemId, { status: "advancing", sessionId: "s-running" });
    const blocked = upsertItem({
      ownerOpenId: OWNER,
      draft: {
        title: "被阻塞的任务",
        goal: "被阻塞",
        ownerSelf: true,
        ownerName: null,
        dueAt: null,
        projectHint: null,
        sourceIndexes: [],
        kind: "code",
        intentClear: true,
      },
      sources: [],
      selfName: "张三",
      now: 2_100,
    });
    updateItem(OWNER, blocked.itemId, { blockedReason: "dir_missing" });
    // 历史群聊来源的任务（来源已停用）：保留、可手动推进，但自动推进不接手
    const legacyChat = upsertItem({
      ownerOpenId: OWNER,
      draft: {
        title: "旧的群聊任务",
        goal: "旧的群聊任务",
        ownerSelf: true,
        ownerName: null,
        dueAt: null,
        projectHint: null,
        sourceIndexes: [],
        kind: "code",
        intentClear: true,
      },
      sources: [
        {
          kind: "chat",
          sourceId: "om_old",
          sourceName: "项目群",
          authorName: "李四",
          sentAt: 1,
          excerpt: "旧消息",
          url: null,
        },
      ],
      selfName: "张三",
      now: 2_200,
    });

    // 本轮有材料但模型没产出新任务：仍然要把遗留的项目需求任务推进
    state.drafts = [];
    await collect({ projectItems: [projectItem()] });

    expect(state.advanced).toHaveLength(5);
    expect(state.advanced).not.toContain(legacyChat.itemId);
    expect(new Set(state.advanced).size).toBe(5);
    // 最近更新的 5 条：index 1..5（index 0 最旧，被上限挤掉）
    expect(state.advanced).toEqual([
      seeded[5],
      seeded[4],
      seeded[3],
      seeded[2],
      seeded[1],
    ]);
  });

  it("本轮新建的 code 任务同样在当轮推进", async () => {
    state.settings = baseSettings({ autoAdvance: true, workspacePath: "/tmp" });
    state.drafts = [projectDraft("支持批量导出")];
    await collect({ projectItems: [projectItem()] });

    const [item] = listItems({ ownerOpenId: OWNER });
    expect(state.advanced).toEqual([item!.id]);
  });
});
