import { beforeEach, describe, expect, it } from "vitest";

import { invalidateMeegleProjectCache, MeegleError, meegleErrorCode } from "./meegle";
import type { MeegleExec, MeegleExecResult } from "./meegle";
import {
  buildProjectWorkItemMql,
  closedStateLabelsOf,
  invalidateProjectMetaCache,
  isTerminalStateLabel,
  kindOfTypeName,
  listProjects,
  mergeProjectWorkItems,
  MEEGLE_TYPE_UNRESOLVED,
  pickTypes,
  projectFailureHint,
  projectWorkItemKey,
  readProjectWorkItems,
  relationLabel,
  STATE_FILTER_UNVERIFIED,
} from "./project";
import type { ProjectWorkItem } from "./project";

/**
 * 这些用例全部用假 runner（不真调 CLI）：假实现按 meegle v1.0.28 的真实输出形状
 * 返回数据，并**按 MQL 里的条件过滤**，这样测的是我们拼出来的口径，而不是假数据本身。
 */

interface FakeWorkItem {
  projectKey: string;
  typeKey: string;
  id: number;
  name: string;
  statusLabel: string;
  statusKey: string;
  /** 当前负责人（current_status_operator）里的姓名 */
  owners: string[];
  /** 参与人（all_participate_persons）里的姓名 */
  participants: string[];
  updatedAt: string;
}

interface FakeProject {
  key: string;
  name: string;
  simpleName: string;
  /** 类型清单：name → type_key；disabled=true 对应 is_disable=1（空间里停用） */
  types: Array<{ name: string; typeKey: string; disabled?: boolean }>;
  /** 每种类型的 work_item_status 选项 */
  statuses: Record<string, Array<{ name: string; key: string }>>;
  items: FakeWorkItem[];
}

const DEFAULT_STATUSES = [
  { name: "未开始", key: "to_be_started" },
  { name: "进行中", key: "doing" },
  { name: "已关闭", key: "closed" },
  { name: "已终止", key: "systemEnded" },
];

function fakeProject(patch: Partial<FakeProject> = {}): FakeProject {
  return {
    key: "proj_a",
    name: "A 空间",
    simpleName: "proj_a",
    types: [
      { name: "需求", typeKey: "story" },
      { name: "缺陷管理", typeKey: "issue" },
      { name: "版本管理", typeKey: "version" },
    ],
    statuses: { story: DEFAULT_STATUSES, issue: DEFAULT_STATUSES },
    items: [],
    ...patch,
  };
}

function workItem(patch: Partial<FakeWorkItem> = {}): FakeWorkItem {
  return {
    projectKey: "proj_a",
    typeKey: "issue",
    id: 7001,
    name: "登录页偶发白屏",
    statusLabel: "进行中",
    statusKey: "doing",
    owners: ["Reynold Zhou"],
    participants: ["Reynold Zhou"],
    updatedAt: "2026-12-01",
    ...patch,
  };
}

/** 一行的 moql_field_list 形状（与真实接口一致：value 按类型分键） */
function rowOf(item: FakeWorkItem): unknown {
  return {
    moql_field_list: [
      { key: "work_item_id", value: { long_value: item.id }, value_type: "long_value" },
      { key: "name", value: { string_value: item.name }, value_type: "string_value" },
      {
        key: "work_item_status",
        value: { key_label_value_list: [{ key: item.statusKey, label: item.statusLabel }] },
        value_type: "key_label_value_list",
      },
      {
        key: "current_status_operator",
        value: { user_value_list: item.owners.map((name) => ({ name_cn: name, user_key: name })) },
        value_type: "user_value_list",
      },
      { key: "updated_at", value: { string_value: item.updatedAt }, value_type: "string_value" },
    ],
  };
}

function ok(body: unknown): MeegleExecResult {
  return { code: 0, stdout: JSON.stringify(body), stderr: "", spawnError: null };
}

const SELF = "Reynold Zhou";
const PAGE_SIZE = 50;

/** MQL → 过滤条件（模拟服务端执行 WHERE） */
function filterByMql(mql: string, project: FakeProject, typeKey: string): FakeWorkItem[] {
  const relation = mql.includes("all_participate_persons()") ? "participant" : "owner";
  const closedMatch = /`work_item_status` NOT IN \(([^)]*)\)/.exec(mql);
  const closed = closedMatch
    ? [...closedMatch[1]!.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]!.replace(/''/g, "'"))
    : [];
  return project.items.filter((item) => {
    if (item.projectKey !== project.key || item.typeKey !== typeKey) {
      return false;
    }
    const people = relation === "owner" ? item.owners : item.participants;
    if (!people.includes(SELF)) {
      return false;
    }
    return !closed.includes(item.statusLabel);
  });
}

/** 假 CLI：记录调用，按 MQL 真实过滤，分页与真实接口一致（首页 count+session，后续页只给数据） */
function fakeExec(projects: FakeProject[]): { exec: MeegleExec; calls: string[][] } {
  const calls: string[][] = [];
  const sessions = new Map<string, { rows: FakeWorkItem[]; total: number }>();
  const flag = (args: string[], name: string): string | null => {
    const index = args.indexOf(name);
    return index >= 0 ? (args[index + 1] ?? null) : null;
  };
  const exec: MeegleExec = async (args) => {
    calls.push([...args]);
    const projectKey = flag(args, "--project-key");
    const project = projects.find((entry) => entry.key === projectKey);
    if (args[0] === "project" && args[1] === "search") {
      return ok({
        pagination: { page_num: 1, page_size: 50, total: projects.length, has_more: false },
        projects: projects.map((entry) => ({
          name: entry.name,
          project_key: entry.key,
          simple_name: entry.simpleName,
        })),
      });
    }
    if (args[0] === "workitem" && args[1] === "meta-types") {
      if (!project) {
        return {
          code: 1,
          stdout: "",
          stderr: JSON.stringify({
            error: { code: "SERVER_CALL_FAILED", message: "error=ProjectNotFound" },
          }),
          spawnError: null,
        };
      }
      return ok({
        list: project.types.map((type) => ({
          name: type.name,
          type_key: type.typeKey,
          // is_disable 语义实测：1 = 空间里停用，2 = 可用
          is_disable: type.disabled ? 1 : 2,
        })),
      });
    }
    if (args[0] === "workitem" && args[1] === "meta-fields") {
      if (!project) {
        return { code: 1, stdout: "", stderr: "no project", spawnError: null };
      }
      const typeKey = flag(args, "--work-item-type") ?? "";
      const statuses = project.statuses[typeKey];
      return ok({
        list: [
          { field_key: "name", field_name: "名称", field_type: "_name" },
          ...(statuses
            ? [
                {
                  field_key: "work_item_status",
                  field_name: "状态",
                  field_type: "_work_item_status",
                  option: statuses.map((status) => ({
                    option_id: status.key,
                    option_name: status.name,
                  })),
                },
              ]
            : []),
        ],
      });
    }
    if (args[0] === "workitem" && args[1] === "query") {
      if (!project) {
        return { code: 1, stdout: "", stderr: "no project", spawnError: null };
      }
      const sessionIndex = args.indexOf("--session-id");
      if (sessionIndex >= 0) {
        const session = sessions.get(args[sessionIndex + 1]!);
        const pageArg = args[args.indexOf("--group-pagination-list") + 1]!;
        const pageNum = (JSON.parse(pageArg) as Array<{ page_num: number }>)[0]!.page_num;
        const rows = session!.rows.slice((pageNum - 1) * PAGE_SIZE, pageNum * PAGE_SIZE);
        return ok({ data: { "1": rows.map(rowOf) }, list: null, session_id: null });
      }
      const mql = args[args.indexOf("--mql") + 1]!;
      const typeMatch = /FROM `([^`]+)`\.`([^`]+)`/.exec(mql);
      const typeKey = typeMatch?.[2] ?? "";
      const rows = filterByMql(mql, project, typeKey);
      const sessionId = `sess_${calls.length}`;
      sessions.set(sessionId, { rows, total: rows.length });
      return ok({
        data: { "1": rows.slice(0, PAGE_SIZE).map(rowOf) },
        list: [{ count: rows.length, group_infos: [{ group_id: "1", group_name: "未知分组" }] }],
        session_id: sessionId,
      });
    }
    return { code: 1, stdout: "", stderr: `unexpected args ${args.join(" ")}`, spawnError: null };
  };
  return { exec, calls };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    throw new Error("应当失败，但成功返回了");
  } catch (error) {
    return meegleErrorCode(error);
  }
}

beforeEach(() => {
  invalidateProjectMetaCache();
  invalidateMeegleProjectCache();
});

describe("飞书项目：类型与状态口径", () => {
  it("类型名按 meta-types 匹配：需求 / 缺陷 / 缺陷管理，其它不算", () => {
    expect(kindOfTypeName("需求")).toBe("requirement");
    expect(kindOfTypeName("缺陷")).toBe("defect");
    expect(kindOfTypeName("缺陷管理")).toBe("defect");
    expect(kindOfTypeName("版本管理")).toBeNull();
    expect(kindOfTypeName("任务")).toBeNull();
  });

  it("同类多个候选：按规范名优先级取（需求 → 产品需求 → 功能需求）", () => {
    const picked = pickTypes([
      { name: "需求", typeKey: "story" },
      { name: "产品需求", typeKey: "prd" },
      { name: "缺陷管理", typeKey: "issue" },
      { name: "任务", typeKey: "sub_task" },
    ]);
    expect(picked).toEqual([
      { typeKey: "story", kind: "requirement" },
      { typeKey: "issue", kind: "defect" },
    ]);

    // 只有一个候选时直接用
    expect(pickTypes([{ name: "功能需求", typeKey: "fr" }])).toEqual([
      { typeKey: "fr", kind: "requirement" },
    ]);
    // 没有 `需求` 时退到 `产品需求`（本机空间里常见：需求类型被停用，需求实际在 产品需求）
    expect(
      pickTypes([
        { name: "产品需求", typeKey: "a" },
        { name: "功能需求", typeKey: "b" },
      ]),
    ).toEqual([{ typeKey: "a", kind: "requirement" }]);
    // 非规范名的多候选：认不准就跳过该类（不猜）
    expect(
      pickTypes([
        { name: "业务需求", typeKey: "x" },
        { name: "研发需求", typeKey: "y" },
      ]),
    ).toEqual([]);
  });

  it("空间里停用的类型（is_disable=1）不参与匹配", async () => {
    const project = fakeProject({
      types: [
        // `需求` 在该空间被停用：字段接口会报 WorkItemTypeNotFound，不能选
        { name: "需求", typeKey: "story", disabled: true },
        { name: "产品需求", typeKey: "prd" },
        { name: "缺陷管理", typeKey: "issue" },
      ],
      statuses: { prd: DEFAULT_STATUSES, issue: DEFAULT_STATUSES },
      items: [workItem({ id: 5, typeKey: "prd", name: "产品需求 5" })],
    });
    const { exec, calls } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", deps: { exec } });

    expect(items.map((item) => item.typeKey)).toEqual(["prd"]);
    // 停用类型连 meta-fields 都不查
    expect(calls.filter((args) => args.includes("--work-item-type"))).not.toContainEqual(
      expect.arrayContaining(["story"]),
    );
  });

  it("终止态只认明确口径：已关闭/已终止/已结束/Closed 算，已解决/待完成/未开始不算", () => {
    for (const label of ["已关闭", "关闭", "已终止", "已结束", "已完成", "Closed", "Done"]) {
      expect(isTerminalStateLabel(label)).toBe(true);
    }
    for (const label of ["已解决", "Resolved", "待完成", "未开始", "进行中", "待验证"]) {
      expect(isTerminalStateLabel(label)).toBe(false);
    }
  });

  it("字段里没有 work_item_status → 口径未验证（返回 null，不当成全部）", () => {
    expect(closedStateLabelsOf([{ fieldKey: "name", options: [] }])).toBeNull();
    expect(
      closedStateLabelsOf([
        { fieldKey: "work_item_status", options: [{ name: "进行中" }, { name: "待验证" }] },
      ]),
    ).toBeNull();
    expect(
      closedStateLabelsOf([
        {
          fieldKey: "work_item_status",
          options: [{ name: "进行中" }, { name: "已关闭" }, { name: "已终止" }],
        },
      ]),
    ).toEqual(["已关闭", "已终止"]);
  });

  it("MQL 用实测通过的函数与状态名（不是 option_id、不是 = 写法）", () => {
    const owner = buildProjectWorkItemMql({
      projectKey: "proj_a",
      typeKey: "issue",
      relation: "owner",
      closedLabels: ["已关闭", "已终止"],
    });
    expect(owner).toContain("array_contains(`current_status_operator`, current_login_user())");
    expect(owner).toContain("`work_item_status` NOT IN ('已关闭', '已终止')");
    expect(owner).toContain("FROM `proj_a`.`issue`");
    expect(owner.startsWith("SELECT `work_item_id`, `name`")).toBe(true);

    const participant = buildProjectWorkItemMql({
      projectKey: "proj_a",
      typeKey: "story",
      relation: "participant",
      closedLabels: ["已关闭"],
    });
    // participate_persons() 顶层使用会被服务端拒（语义错误），参与口径固定用 all_participate_persons()
    expect(participant).toContain("array_contains(all_participate_persons(), current_login_user())");
    expect(participant).not.toContain("array_contains(`participate_persons()`");
  });
});

describe("飞书项目：合并去重", () => {
  it("同一条工单同时负责+参与：只留一条，两种关系都记下", () => {
    const item = (relations: ProjectWorkItem["relations"]): ProjectWorkItem => ({
      projectKey: "proj_a",
      typeKey: "issue",
      id: "1",
      title: "同一张工单",
      kind: "defect",
      status: "进行中",
      relations,
      ownerSummary: SELF,
      updatedAt: null,
      url: "u",
    });
    const merged = mergeProjectWorkItems([
      { relation: "owner", items: [item(["owner"])] },
      { relation: "participant", items: [item(["participant"])] },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.relations.sort()).toEqual(["owner", "participant"]);
    expect(relationLabel(merged[0]!.relations)).toBe("负责+参与");
    expect(relationLabel(["participant"])).toBe("参与");
    expect(relationLabel(["owner"])).toBe("负责");
  });

  it("去重键是 项目+类型+ID：同名不同 ID、同 ID 不同项目都不合并", () => {
    expect(projectWorkItemKey({ projectKey: "a", typeKey: "issue", id: "1" })).not.toBe(
      projectWorkItemKey({ projectKey: "a", typeKey: "story", id: "1" }),
    );
    expect(projectWorkItemKey({ projectKey: "a", typeKey: "issue", id: "1" })).not.toBe(
      projectWorkItemKey({ projectKey: "b", typeKey: "issue", id: "1" }),
    );
  });
});

describe("飞书项目：读取（假 runner）", () => {
  it("负责 + 参与各查一次，合并去重后条数正确并标注两种关系", async () => {
    const project = fakeProject({
      items: [
        workItem({ id: 1, owners: [SELF], participants: [SELF], name: "负责又参与" }),
        workItem({ id: 2, owners: [SELF], participants: [], name: "只负责" }),
        workItem({ id: 3, owners: [], participants: [SELF], name: "只参与" }),
        workItem({ id: 4, owners: ["别人"], participants: ["别人"], name: "与我无关" }),
      ],
    });
    const { exec, calls } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", deps: { exec } });

    expect(items).toHaveLength(3);
    const byId = new Map(items.map((item) => [item.id, item]));
    expect(byId.get("1")!.relations.sort()).toEqual(["owner", "participant"]);
    expect(relationLabel(byId.get("1")!.relations)).toBe("负责+参与");
    expect(byId.get("2")!.relations).toEqual(["owner"]);
    expect(byId.get("3")!.relations).toEqual(["participant"]);
    expect(byId.get("3")!.ownerSummary).toBeNull();
    // 项目工单链接可直接打开
    expect(byId.get("1")!.url).toBe("https://project.feishu.cn/proj_a/issue/detail/1");

    // 两种类型 × 两种关系 = 4 次 query（不含 meta 调用）
    const queries = calls.filter((args) => args[1] === "query");
    expect(queries).toHaveLength(4);
  });

  it("已关闭/已终止的工单被过滤掉（过滤写进 MQL，不是本地丢弃）", async () => {
    const project = fakeProject({
      items: [
        workItem({ id: 11, statusLabel: "进行中", statusKey: "doing" }),
        workItem({ id: 12, statusLabel: "已关闭", statusKey: "closed" }),
        workItem({ id: 13, statusLabel: "已终止", statusKey: "systemEnded" }),
      ],
    });
    const { exec, calls } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", deps: { exec } });

    expect(items.map((item) => item.id)).toEqual(["11"]);
    const mqls = calls
      .filter((args) => args[1] === "query")
      .map((args) => args[args.indexOf("--mql") + 1]!);
    for (const mql of mqls) {
      expect(mql).toContain("`work_item_status` NOT IN ('已关闭', '已终止')");
    }
  });

  it("同 ID 在两个类型里是两条（类型不同不合并）", async () => {
    const project = fakeProject({
      items: [
        workItem({ id: 42, typeKey: "issue", name: "缺陷 42" }),
        workItem({ id: 42, typeKey: "story", name: "需求 42" }),
      ],
    });
    const { exec } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", deps: { exec } });
    expect(items).toHaveLength(2);
    expect(new Set(items.map((item) => item.typeKey))).toEqual(new Set(["issue", "story"]));
  });

  it("两个项目下同 ID 不误合并（去重键带项目）", async () => {
    const projectA = fakeProject({ key: "proj_a", simpleName: "proj_a" });
    const projectB = fakeProject({ key: "proj_b", simpleName: "proj_b" });
    // 两个空间里各有一张 ID 相同的工单（去重键必须带 project_key 才不会并成一条）
    projectA.items = [workItem({ id: 99, projectKey: "proj_a" })];
    projectB.items = [workItem({ id: 99, projectKey: "proj_b" })];
    const { exec: execA } = fakeExec([projectA]);
    const { exec: execB } = fakeExec([projectB]);
    const itemsA = await readProjectWorkItems({ projectKey: "proj_a", deps: { exec: execA } });
    const itemsB = await readProjectWorkItems({ projectKey: "proj_b", deps: { exec: execB } });
    expect(itemsA[0]!.projectKey).toBe("proj_a");
    expect(itemsB[0]!.projectKey).toBe("proj_b");
    expect(projectWorkItemKey(itemsA[0]!)).not.toBe(projectWorkItemKey(itemsB[0]!));
  });

  it("超过 50 条时按 session 翻页，不重复不遗漏", async () => {
    const items = Array.from({ length: 123 }, (_, index) =>
      workItem({ id: index + 1, name: `工单 ${index + 1}` }),
    );
    const project = fakeProject({ items });
    const { exec, calls } = fakeExec([project]);
    const read = await readProjectWorkItems({ projectKey: "proj_a", deps: { exec } });

    // 缺陷 123 条（需求 0 条）：负责、参与各翻 3 页，ID 唯一（合并后仍是 123）
    expect(read).toHaveLength(123);
    expect(new Set(read.map((item) => item.id)).size).toBe(123);
    const pageCalls = calls.filter((args) => args.includes("--session-id"));
    expect(pageCalls.length).toBe(4); // 两条查询各 3 页 → 各自首页之外再翻 2 页
    for (const args of pageCalls) {
      // 翻页只带 project-key + session-id + 分页参数，不带 MQL（否则会重跑首页）
      expect(args).not.toContain("--mql");
    }
  });
});

describe("飞书项目：失败必须可区分（绝不当成功 0 条）", () => {
  it("CLI 缺失 → meegle_cli_missing", async () => {
    const exec: MeegleExec = async () => ({
      code: 127,
      stdout: "",
      stderr: "bash: line 1: exec: meegle: not found",
      spawnError: null,
    });
    expect(await codeOf(readProjectWorkItems({ projectKey: "proj_a", deps: { exec } }))).toBe(
      "meegle_cli_missing",
    );
  });

  it("未登录 → meegle_not_logged_in", async () => {
    const exec: MeegleExec = async () => ({
      code: 1,
      stdout: "",
      stderr: "Note: Not logged in. Run `meegle auth login`",
      spawnError: null,
    });
    expect(await codeOf(readProjectWorkItems({ projectKey: "proj_a", deps: { exec } }))).toBe(
      "meegle_not_logged_in",
    );
  });

  it("无权限 → meegle_no_access", async () => {
    const exec: MeegleExec = async () => ({
      code: 1,
      stdout: "",
      stderr: JSON.stringify({
        error: { code: "SERVER_CALL_FAILED", message: "error=Forbidden, permission denied" },
      }),
      spawnError: null,
    });
    expect(await codeOf(readProjectWorkItems({ projectKey: "proj_a", deps: { exec } }))).toBe(
      "meegle_no_access",
    );
  });

  it("查询失败 → meegle_cli_failed（不是 0 条）", async () => {
    const exec: MeegleExec = async () => ({
      code: 1,
      stdout: "",
      stderr: "boom",
      spawnError: null,
    });
    expect(await codeOf(readProjectWorkItems({ projectKey: "proj_a", deps: { exec } }))).toBe(
      "meegle_cli_failed",
    );
  });

  it("状态口径认不出来 → state_filter_unverified，不按「全部」读", async () => {
    const project = fakeProject({ statuses: { story: DEFAULT_STATUSES } });
    const { exec, calls } = fakeExec([project]);
    expect(await codeOf(readProjectWorkItems({ projectKey: "proj_a", deps: { exec } }))).toBe(
      STATE_FILTER_UNVERIFIED,
    );
    // 口径没确认就不发 query
    expect(calls.some((args) => args[1] === "query")).toBe(false);
  });

  it("空间里没有需求/缺陷类型 → meegle_type_unresolved", async () => {
    const project = fakeProject({
      types: [
        { name: "版本管理", typeKey: "version" },
        { name: "任务", typeKey: "sub_task" },
      ],
    });
    const { exec } = fakeExec([project]);
    expect(await codeOf(readProjectWorkItems({ projectKey: "proj_a", deps: { exec } }))).toBe(
      MEEGLE_TYPE_UNRESOLVED,
    );
  });

  it("分页不完整 → meegle_query_incomplete（宁可失败也不落半截）", async () => {
    const project = fakeProject({
      items: Array.from({ length: 60 }, (_, index) => workItem({ id: index + 1 })),
    });
    const { exec } = fakeExec([project]);
    const broken: MeegleExec = async (args) => {
      // 第二页返回空：模拟翻页丢页
      if (args.includes("--session-id")) {
        return ok({ data: { "1": [] }, list: null, session_id: null });
      }
      return exec(args);
    };
    expect(await codeOf(readProjectWorkItems({ projectKey: "proj_a", deps: { exec: broken } }))).toBe(
      "meegle_query_incomplete",
    );
  });

  it("失败码都有人可读提示；未知码不编提示", () => {
    for (const code of [
      "meegle_cli_missing",
      "meegle_not_logged_in",
      "meegle_no_access",
      "meegle_query_incomplete",
      "meegle_type_unresolved",
      STATE_FILTER_UNVERIFIED,
      "project_unsupported",
    ]) {
      expect(projectFailureHint(code)).toBeTruthy();
    }
    expect(projectFailureHint("meegle_cli_failed")).toBeNull();
    expect(projectFailureHint("something_else")).toBeNull();
  });
});

describe("飞书项目：项目列表", () => {
  it("返回 name/key/simpleName，并做短期缓存", async () => {
    const project = fakeProject({ name: "IPS项目空间", simpleName: "ips_project" });
    const { exec, calls } = fakeExec([project]);
    const first = await listProjects({ exec });
    expect(first.ok).toBe(true);
    expect(first.projects).toEqual([
      { name: "IPS项目空间", key: "proj_a", simpleName: "ips_project" },
    ]);

    const second = await listProjects({ exec });
    expect(second.projects).toEqual(first.projects);
    expect(calls.filter((args) => args[0] === "project")).toHaveLength(1);
  });

  it("失败回 ok:false + 原因码与提示，不返回空列表冒充成功", async () => {
    const exec: MeegleExec = async () => ({
      code: 127,
      stdout: "",
      stderr: "meegle: command not found",
      spawnError: null,
    });
    const result = await listProjects({ exec });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("meegle_cli_missing");
    expect(result.projects).toEqual([]);
    expect(result.hint).toContain("meegle");
  });

  it("MeegleError 的 code 可直接取用（不透出内部消息）", () => {
    expect(meegleErrorCode(new MeegleError("meegle_no_access"))).toBe("meegle_no_access");
    expect(meegleErrorCode(new Error("meegle_cli_failed: boom"))).toBe("meegle_cli_failed");
  });
});
