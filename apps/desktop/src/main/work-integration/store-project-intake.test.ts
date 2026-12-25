import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as Database.Database | null }));

vi.mock("../model-db-connection", () => ({ getDb: () => state.db }));

import {
  applyProjectEnrichment,
  deleteItem,
  ensureWorkIntegrationTables,
  ingestProjectWorkItem,
  listItems,
  listItemsPage,
  resetWorkIntegrationTablesForTest,
  updateItem,
} from "./store";
import type { ProjectIngestInput } from "./store";
import { upsertItem } from "./store";

const OWNER = "ou_self";
const day = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime();

function inputOf(patch: Partial<ProjectIngestInput> = {}): ProjectIngestInput {
  const start = day(2026, 12, 1);
  const end = day(2026, 12, 10);
  return {
    ownerOpenId: OWNER,
    key: `proj_a|story|${patch.key ?? "1"}`,
    title: "优化 BI 电量显示",
    projectKind: "requirement",
    projectTypeName: "产品需求",
    owners: [
      { key: "u1", name: "A" },
      { key: "u2", name: "B" },
      { key: "u3", name: "C" },
      { key: "u4", name: "D" },
      { key: "u5", name: "E" },
      { key: "u6", name: "Reynold Zhou" },
    ],
    ownerSelf: true,
    status: "进行中",
    active: true,
    version: "S-XRobot-2.16.1",
    planVersion: "S-XRobot-2.16.1",
    planDates: [
      { label: "计划开始", at: start, source: "schedule_start" },
      { label: "计划结束", at: end, source: "schedule_end" },
    ],
    planStartAt: start,
    planEndAt: end,
    dueAt: end,
    dateSource: "schedule",
    updatedAt: day(2026, 11, 15),
    projectName: "IPS项目",
    url: "https://project.feishu.cn/proj_a/story/detail/1",
    sourceName: "飞书项目·需求·优化 BI 电量显示",
    excerpt: "状态：进行中；类型：需求",
    now: day(2026, 12, 20),
    ...patch,
  };
}

beforeEach(() => {
  state.db = new Database(":memory:");
  resetWorkIntegrationTablesForTest();
  ensureWorkIntegrationTables();
});

afterEach(() => {
  state.db?.close();
  state.db = null;
});

describe("确定性入库：飞书工单 → 本地任务", () => {
  it("不依赖模型即创建任务，保存完整负责人/类型/版本/排期与上游更新时间", () => {
    const result = ingestProjectWorkItem(inputOf());
    expect(result.created).toBe(true);
    const [item] = listItems({ ownerOpenId: OWNER });
    expect(item).toMatchObject({
      title: "优化 BI 电量显示",
      status: "pending_confirm",
      confirmReason: "intent_unclear",
      projectKind: "requirement",
      projectTypeName: "产品需求",
      ownerSelf: true,
      upstreamStatus: "进行中",
      upstreamActive: true,
      upstreamVersion: "S-XRobot-2.16.1",
      planVersion: "S-XRobot-2.16.1",
      planStartAt: day(2026, 12, 1),
      planEndAt: day(2026, 12, 10),
      dueAt: day(2026, 12, 10),
      upstreamUpdatedAt: day(2026, 11, 15),
      dateSource: "schedule",
    });
    // 6 个负责人全部保存，不截断到 5 个
    expect(item!.owners).toHaveLength(6);
    expect(item!.owners?.[5]?.name).toBe("Reynold Zhou");
    expect(item!.goal).toContain("优化 BI 电量显示");
    expect(item!.sources[0]?.sourceId).toBe("proj_a|story|1");
  });

  it("同一工单再收集：刷新权威字段但保留人工完成状态与首次收集时间", () => {
    const first = ingestProjectWorkItem(inputOf());
    expect(first.created).toBe(true);
    updateItem(OWNER, first.itemId, { status: "done" });

    const second = ingestProjectWorkItem(
      inputOf({
        title: "优化 BI 电量显示与图标",
        status: "开始",
        active: false,
        updatedAt: day(2026, 12, 25),
        now: day(2026, 12, 26),
      }),
    );
    expect(second).toMatchObject({ itemId: first.itemId, created: false, changed: true });
    const [item] = listItems({ ownerOpenId: OWNER });
    expect(item!.title).toBe("优化 BI 电量显示与图标");
    expect(item!.status).toBe("done");
    expect(item!.upstreamStatus).toBe("开始");
    expect(item!.upstreamActive).toBe(false);
    expect(item!.firstSeenAt).toBe(day(2026, 12, 20));
    expect(item!.lastSeenAt).toBe(day(2026, 12, 26));
    expect(item!.upstreamUpdatedAt).toBe(day(2026, 12, 25));
    expect(item!.sources).toHaveLength(1);
  });

  it("已删除墓碑不复活、不重挂来源", () => {
    const first = ingestProjectWorkItem(inputOf());
    expect(deleteItem(OWNER, first.itemId)).toBe(true);
    const again = ingestProjectWorkItem(inputOf({ title: "改名也不复活" }));
    expect(again.skippedDeleted).toBe(true);
    expect(listItems({ ownerOpenId: OWNER })).toHaveLength(0);
  });

  it("模型补充整理只写非权威字段，并只在意图/分类可靠时从待确认推进到待推进", () => {
    const { itemId } = ingestProjectWorkItem(inputOf());
    expect(
      applyProjectEnrichment({
        ownerOpenId: OWNER,
        itemId,
        goal: "优化电量显示颜色",
        kind: "code",
        intentClear: false,
      }),
    ).toBe(true);
    let [item] = listItems({ ownerOpenId: OWNER });
    expect(item!.status).toBe("pending_confirm");
    expect(item!.goal).toBe("优化电量显示颜色");

    applyProjectEnrichment({
      ownerOpenId: OWNER,
      itemId,
      goal: "优化电量显示颜色",
      kind: "code",
      intentClear: true,
    });
    [item] = listItems({ ownerOpenId: OWNER });
    expect(item!.status).toBe("todo");
    expect(item!.confirmReason).toBeNull();
    expect(item!.kind).toBe("code");
    // 标题仍来自飞书，不由模型覆盖
    expect(item!.title).toBe("优化 BI 电量显示");
  });
});

describe("列表筛选：类型 + 三种时间口径 + 分页", () => {
  function seed() {
    const a = ingestProjectWorkItem(
      inputOf({
        key: "a",
        title: "A 需求",
        projectKind: "requirement",
        planStartAt: day(2026, 12, 1),
        planEndAt: day(2026, 12, 10),
        planDates: [
          { label: "计划开始", at: day(2026, 12, 1), source: "schedule_start" },
          { label: "计划结束", at: day(2026, 12, 10), source: "schedule_end" },
        ],
        updatedAt: day(2026, 11, 15),
        now: day(2026, 12, 20),
      }),
    );
    const b = ingestProjectWorkItem(
      inputOf({
        key: "b",
        title: "B 缺陷",
        projectKind: "defect",
        planStartAt: day(2026, 12, 15),
        planEndAt: day(2026, 12, 15),
        planDates: [{ label: "里程碑", at: day(2026, 12, 15), source: "milestone" }],
        updatedAt: day(2026, 12, 2),
        now: day(2026, 12, 21),
      }),
    );
    const c = ingestProjectWorkItem(
      inputOf({
        key: "c",
        title: "C 无排期任务",
        projectKind: "task",
        planDates: [],
        planStartAt: null,
        planEndAt: null,
        dueAt: null,
        dateSource: null,
        updatedAt: null,
        now: day(2026, 12, 22),
      }),
    );
    return { a, b, c };
  }

  it("按需求 / 缺陷 / 任务类型筛选；历史无类型保留在全部", () => {
    seed();
    upsertItem({
      ownerOpenId: OWNER,
      draft: {
        title: "历史无类型",
        ownerSelf: true,
        ownerName: "张三",
        dueAt: null,
        projectHint: null,
        goal: "旧数据",
        sourceIndexes: [],
        kind: "code",
        intentClear: true,
      },
      sources: [],
      selfName: "张三",
    });
    expect(listItems({ ownerOpenId: OWNER }).map((item) => item.title).sort()).toEqual([
      "A 需求",
      "B 缺陷",
      "C 无排期任务",
      "历史无类型",
    ]);
    expect(listItems({ ownerOpenId: OWNER, projectKind: "requirement" }).map((i) => i.title)).toEqual(["A 需求"]);
    expect(listItems({ ownerOpenId: OWNER, projectKind: "defect" }).map((i) => i.title)).toEqual(["B 缺陷"]);
    expect(listItems({ ownerOpenId: OWNER, projectKind: "task" }).map((i) => i.title)).toEqual(["C 无排期任务"]);
    expect(listItems({ ownerOpenId: OWNER, projectKind: "unclassified" }).map((i) => i.title)).toEqual([
      "历史无类型",
    ]);
  });

  it("工期/计划日期：区间相交匹配；单日里程碑按单日；缺失日期不匹配", () => {
    seed();
    const range = (from: number, to: number) =>
      listItems({
        ownerOpenId: OWNER,
        dateRange: { field: "schedule", from, toExclusive: to },
      }).map((i) => i.title).sort();

    // A [12/1,12/10] 与 [12/5,12/12] 相交；B 12/15 不在；C 缺失不匹配
    expect(range(day(2026, 12, 5), day(2026, 12, 13))).toEqual(["A 需求"]);
    // 跨月区间覆盖 A、B
    expect(range(day(2026, 11, 1), day(2027, 1, 1))).toEqual(["A 需求", "B 缺陷"]);
    // 单日里程碑：12/15 当天命中（结束日次日零点为开区间）
    expect(range(day(2026, 12, 15), day(2026, 12, 16))).toEqual(["B 缺陷"]);
    expect(range(day(2026, 12, 16), day(2026, 12, 17))).toEqual([]);
  });

  it("飞书更新时间与首次收集时间各用各的字段，缺失不冒充", () => {
    seed();
    const query = (field: "upstreamUpdated" | "collected", from: number, toExclusive: number) =>
      listItems({
        ownerOpenId: OWNER,
        dateRange: { field, from, toExclusive },
      }).map((i) => i.title).sort();

    // 飞书更新时间：只有 B 在 12 月；A 的 11/15 与 C 的缺失都不匹配
    expect(query("upstreamUpdated", day(2026, 12, 1), day(2027, 1, 1))).toEqual(["B 缺陷"]);
    // 首次收集时间：A 12/20、B 12/21、C 12/22 各归各日
    expect(query("collected", day(2026, 12, 20), day(2026, 12, 21))).toEqual(["A 需求"]);
    expect(query("collected", day(2026, 12, 21), day(2026, 12, 22))).toEqual(["B 缺陷"]);
  });

  it("服务端分页：超过 200 条也能完整翻完，过滤后在排序分页前生效", () => {
    for (let i = 0; i < 205; i += 1) {
      ingestProjectWorkItem(
        inputOf({
          key: `bulk-${i}`,
          title: `批量 ${String(i).padStart(3, "0")}`,
          projectKind: i % 2 === 0 ? "requirement" : "defect",
          updatedAt: day(2026, 12, 1) + i * 1000,
          now: day(2026, 12, 20),
        }),
      );
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = listItemsPage(OWNER, { cursor, limit: 80, projectKind: "defect" });
      expect(page.ok).toBe(true);
      if (!page.ok) break;
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor ?? undefined;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(102);
    expect(new Set(seen).size).toBe(102);
    for (const item of listItems({ ownerOpenId: OWNER, projectKind: "defect", limit: 500 })) {
      expect(seen).toContain(item.id);
    }
  });
});
