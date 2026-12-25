import { beforeEach, describe, expect, it } from "vitest";

import { invalidateMeegleProjectCache, MeegleError, meegleErrorCode } from "./meegle";
import type { MeegleExec, MeegleExecResult } from "./meegle";
import {
  buildProjectWorkItemMql,
  confirmedDefectStateLabelsOf,
  excludedStateLabelsOf,
  invalidateProjectMetaCache,
  isDefectConfirmedStateLabel,
  isExcludedStateLabel,
  isTerminalStateLabel,
  kindOfTypeName,
  listProjects,
  mergeProjectWorkItems,
  MEEGLE_TYPE_UNRESOLVED,
  pickTypes,
  projectFailureHint,
  projectWorkItemKey,
  readProjectWorkItems,
  readTrackedProjectStates,
  relationLabel,
  requirementStateLabelsOf,
  STATE_FILTER_UNVERIFIED,
} from "./project";
import type { ProjectWorkItem } from "./project";

/**
 * 这些用例全部用假 runner（不真调 CLI）：假实现按 meegle v1.0.28 的真实输出形状
 * 返回数据，并**按 MQL 里的条件过滤**，这样测的是我们拼出来的口径，而不是假数据本身。
 */

interface FakeType {
  name: string;
  typeKey: string;
  /** is_disable=1：空间里停用，字段接口报 WorkItemTypeNotFound */
  disabled?: boolean;
  /** 该类型流程里的节点名（`all_nodes_name()` 能匹配到的就是这些） */
  nodes?: string[];
}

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
  /** 已完成的节点（= get_node_attribute(x,'__节点时间_结束时间') 非空） */
  finishedNodes: string[];
  updatedAt: string;
  /** 版本字段值（用于验证版本字段发现与解析） */
  versionFields?: Array<{ key: string; label: string }>;
}

interface FakeProject {
  key: string;
  name: string;
  simpleName: string;
  types: FakeType[];
  /** 每种类型的 work_item_status 选项 */
  statuses: Record<string, Array<{ name: string; key: string }>>;
  /** 每种类型的额外字段配置（如版本关联字段） */
  versionFields?: Record<string, Array<{ field_key: string; field_name: string; field_type?: string }>>;
  items: FakeWorkItem[];
}

/**
 * 这些用例覆盖读取实现的完整口径（需求 + 缺陷）。
 * 生产收集流程默认只读需求（`DEFAULT_READ_KINDS`），所以这里显式声明要读两类。
 */
const BOTH_KINDS = ["requirement", "defect"] as const;

const REQUIREMENT_STATUSES = [
  { name: "未开始", key: "to_be_started" },
  { name: "进行中", key: "doing" },
  { name: "已结束", key: "finished" },
  { name: "已终止", key: "systemEnded" },
];

/** 缺陷流程：确认前后与暂停/终止态都覆盖到 */
const DEFECT_STATUSES = [
  { name: "待确认", key: "to_confirm" },
  { name: "已确认", key: "confirmed" },
  { name: "处理中", key: "in_progress" },
  { name: "待验证", key: "to_verify" },
  { name: "挂起", key: "on_hold" },
  { name: "已关闭", key: "closed" },
  { name: "已完成", key: "done" },
];

/** 需求流程含两个导入节点 */
const REQUIREMENT_NODES = ["开始", "需求导入", "进行中", "技术导入", "结束"];
/** 缺陷流程没有导入节点 */
const DEFECT_NODES = ["开始", "处理中", "结束"];

function fakeProject(patch: Partial<FakeProject> = {}): FakeProject {
  return {
    key: "proj_a",
    name: "A 空间",
    simpleName: "proj_a",
    types: [
      { name: "需求", typeKey: "story", nodes: REQUIREMENT_NODES },
      { name: "缺陷管理", typeKey: "issue", nodes: DEFECT_NODES },
      { name: "版本管理", typeKey: "version", nodes: ["开始", "结束"] },
    ],
    statuses: { story: REQUIREMENT_STATUSES, issue: DEFECT_STATUSES },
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
    statusLabel: "已确认",
    statusKey: "confirmed",
    owners: ["Reynold Zhou"],
    participants: ["Reynold Zhou"],
    finishedNodes: [],
    updatedAt: "2026-12-01",
    ...patch,
  };
}

/** 一张状态为「进行中」的需求（流程节点不再参与口径） */
function requirement(patch: Partial<FakeWorkItem> = {}): FakeWorkItem {
  return workItem({
    typeKey: "story",
    name: "支持批量导出",
    statusLabel: "进行中",
    statusKey: "doing",
    finishedNodes: [],
    ...patch,
  });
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
      ...(item.versionFields ?? []).map((field) => ({
        key: field.key,
        value: { key_label_value: { key: field.key, label: field.label } },
        value_type: "key_label_value",
      })),
    ],
  };
}

function ok(body: unknown): MeegleExecResult {
  return { code: 0, stdout: JSON.stringify(body), stderr: "", spawnError: null };
}

const SELF = "Reynold Zhou";
const PAGE_SIZE = 50;

/** 从 MQL 的 `IN (...)/NOT IN (...)` 里取出状态名 */
function stateLabelsIn(mql: string, operator: "IN" | "NOT IN"): string[] {
  const pattern = new RegExp(`\`work_item_status\` ${operator} \\(([^)]*)\\)`);
  const match = pattern.exec(mql);
  if (!match) {
    return [];
  }
  return [...match[1]!.matchAll(/'((?:[^']|'')*)'/g)].map((entry) =>
    entry[1]!.replace(/''/g, "'"),
  );
}

/** 从 MQL 的 `work_item_id` IN (11, 12) 里取出 ID（按工单 ID 复查时用） */
function workItemIdsIn(mql: string): string[] | null {
  const match = /`work_item_id` IN \(([^)]*)\)/.exec(mql);
  if (!match) {
    return null;
  }
  return [...match[1]!.matchAll(/\d+/g)].map((entry) => entry[0]);
}

/** MQL → 过滤条件（模拟服务端执行 WHERE） */
function filterByMql(mql: string, project: FakeProject, typeKey: string): FakeWorkItem[] {
  const hasRelation =
    mql.includes("current_status_operator") || mql.includes("all_participate_persons()");
  const relation = mql.includes("all_participate_persons()") ? "participant" : "owner";
  const include = stateLabelsIn(mql, "IN");
  const exclude = stateLabelsIn(mql, "NOT IN");
  // 按工单 ID 复查：只按 id 过滤，不带关系与状态条件
  const ids = workItemIdsIn(mql);
  return project.items.filter((item) => {
    if (item.projectKey !== project.key || item.typeKey !== typeKey) {
      return false;
    }
    if (ids && !ids.includes(String(item.id))) {
      return false;
    }
    if (hasRelation) {
      const people = relation === "owner" ? item.owners : item.participants;
      if (!people.includes(SELF)) {
        return false;
      }
    }
    if (include.length && !include.includes(item.statusLabel)) {
      return false;
    }
    if (exclude.includes(item.statusLabel)) {
      return false;
    }
    return true;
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
          ...(project.versionFields?.[typeKey] ?? []).map((field) => ({
            field_key: field.field_key,
            field_name: field.field_name,
            field_type: field.field_type ?? "workitem_related_select",
          })),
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
      const nodeName = /array_contains\(all_nodes_name\(\),\s*'((?:[^']|'')*)'\)/.exec(mql)?.[1];
      if (nodeName !== undefined) {
        // 节点存在性探针：类型流程里有这个节点才算匹配到（真实接口实测如此）
        const type = project.types.find((entry) => entry.typeKey === typeKey);
        const exists = (type?.nodes ?? []).includes(nodeName);
        return ok({
          data: exists
            ? { "1": [{ moql_field_list: [{ key: "work_item_id", value: { long_value: 1 } }] }] }
            : {},
          list: exists ? [{ count: 1, group_infos: [{ group_id: "1" }] }] : null,
          session_id: `probe_${calls.length}`,
        });
      }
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
    expect(kindOfTypeName("任务")).toBe("task");
    expect(kindOfTypeName("任务管理")).toBe("task");
    expect(kindOfTypeName("任务包管理")).toBeNull();
  });

  it("同类多个候选全部收集：按规范名优先级排序（需求 → 产品需求 → 功能需求）", () => {
    const picked = pickTypes([
      { name: "需求", typeKey: "story" },
      { name: "产品需求", typeKey: "prd" },
      { name: "功能需求", typeKey: "fr" },
      { name: "缺陷管理", typeKey: "issue" },
      { name: "任务", typeKey: "sub_task" },
    ]);
    expect(picked).toEqual([
      { typeKey: "story", kind: "requirement" },
      { typeKey: "prd", kind: "requirement" },
      { typeKey: "fr", kind: "requirement" },
      { typeKey: "issue", kind: "defect" },
      { typeKey: "sub_task", kind: "task" },
    ]);

    // 只有一个候选时直接用
    expect(pickTypes([{ name: "功能需求", typeKey: "fr" }])).toEqual([
      { typeKey: "fr", kind: "requirement" },
    ]);
    // 本机空间常见：产品需求与功能需求同时启用，两类都读
    expect(
      pickTypes([
        { name: "功能需求", typeKey: "fr" },
        { name: "产品需求", typeKey: "prd" },
      ]),
    ).toEqual([
      { typeKey: "prd", kind: "requirement" },
      { typeKey: "fr", kind: "requirement" },
    ]);
  });

  it("空间里停用的类型（is_disable=1）不参与匹配", async () => {
    const project = fakeProject({
      types: [
        // `需求` 在该空间被停用：字段接口会报 WorkItemTypeNotFound，不能选
        { name: "需求", typeKey: "story", disabled: true, nodes: REQUIREMENT_NODES },
        { name: "产品需求", typeKey: "prd", nodes: REQUIREMENT_NODES },
        { name: "缺陷管理", typeKey: "issue", nodes: DEFECT_NODES },
      ],
      statuses: { prd: REQUIREMENT_STATUSES, issue: DEFECT_STATUSES },
      items: [requirement({ id: 5, typeKey: "prd", name: "产品需求 5" })],
    });
    const { exec, calls } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } });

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

  it("挂起属于排除集（终止态之外单独列，避免把暂停的工单当待办）", () => {
    expect(isExcludedStateLabel("挂起")).toBe(true);
    expect(isExcludedStateLabel("已暂停")).toBe(true);
    expect(isExcludedStateLabel("已关闭")).toBe(true);
    // 挂起不是终止态：两者分开判断，界面提示才说得清
    expect(isTerminalStateLabel("挂起")).toBe(false);
    expect(isExcludedStateLabel("已确认")).toBe(false);
  });

  it("排除集/纳入集都只从该类型真实选项里认：认不出返回 null（不默认「全部」）", () => {
    expect(excludedStateLabelsOf([])).toBeNull();
    expect(excludedStateLabelsOf(["进行中", "待验证"])).toBeNull();
    expect(excludedStateLabelsOf(["进行中", "已关闭", "已终止", "挂起"])).toEqual([
      "已关闭",
      "已终止",
      "挂起",
    ]);

    // 缺陷：只认「已确认之后」的名字，「确认中/待确认」不算
    expect(isDefectConfirmedStateLabel("已确认")).toBe(true);
    expect(isDefectConfirmedStateLabel("确认中")).toBe(false);
    expect(isDefectConfirmedStateLabel("待确认")).toBe(false);
    expect(confirmedDefectStateLabelsOf(["待确认", "确认中", "未开始"])).toBeNull();
    expect(
      confirmedDefectStateLabelsOf(["待确认", "已确认", "处理中", "挂起", "已关闭", "已完成"]),
    ).toEqual(["已确认", "处理中"]);
  });

  it("需求 MQL：关系条件 + 状态白名单，不再拼流程节点", () => {
    const mql = buildProjectWorkItemMql({
      projectKey: "proj_a",
      typeKey: "story",
      relation: "owner",
      includeStateLabels: ["开始", "进行中"],
    });
    expect(mql).toContain("array_contains(`current_status_operator`, current_login_user())");
    expect(mql).toContain("`work_item_status` IN ('开始', '进行中')");
    expect(mql).not.toContain("NOT IN");
    expect(mql).not.toContain("get_node_attribute");
    expect(mql).toContain("FROM `proj_a`.`story`");
    expect(mql.startsWith("SELECT `work_item_id`, `name`")).toBe(true);
  });

  it("缺陷 MQL：关系条件 + 状态纳入（不用 NOT IN）", () => {
    const mql = buildProjectWorkItemMql({
      projectKey: "proj_a",
      typeKey: "issue",
      relation: "participant",
      includeStateLabels: ["已确认", "处理中"],
    });
    // participate_persons() 顶层使用会被服务端拒（语义错误），参与口径固定用 all_participate_persons()
    expect(mql).toContain("array_contains(all_participate_persons(), current_login_user())");
    expect(mql).toContain("`work_item_status` IN ('已确认', '处理中')");
    expect(mql).not.toContain("NOT IN");
    expect(mql).not.toContain("get_node_attribute");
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
      status: "已确认",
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

describe("飞书项目：需求状态口径（活跃状态）", () => {
  it("负责人包含我就收集全部状态；未开始 / 已结束 / 已终止 / 挂起 / 已完成仅不自动推进", async () => {
    const project = fakeProject({
      types: [{ name: "需求", typeKey: "story", nodes: REQUIREMENT_NODES }],
      statuses: {
        story: [
          ...REQUIREMENT_STATUSES,
          { name: "开始", key: "start" },
          { name: "挂起", key: "on_hold" },
          { name: "已完成", key: "done" },
        ],
      },
      items: [
        requirement({ id: 1, statusLabel: "开始", statusKey: "start" }),
        requirement({ id: 2, statusLabel: "进行中", statusKey: "doing" }),
        requirement({ id: 3, statusLabel: "未开始", statusKey: "to_be_started" }),
        requirement({ id: 4, statusLabel: "已结束", statusKey: "finished" }),
        requirement({ id: 5, statusLabel: "已终止", statusKey: "systemEnded" }),
        requirement({ id: 6, statusLabel: "挂起", statusKey: "on_hold" }),
        requirement({ id: 7, statusLabel: "已完成", statusKey: "done" }),
      ],
    });
    const { exec, calls } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } });

    expect(items.map((item) => item.id).sort()).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
    const activeIds = items.filter((item) => item.active).map((item) => item.id).sort();
    expect(activeIds).toEqual(["1", "2"]);
    // 收集查询不再写状态白名单，只按负责人过滤；流程节点条件也不存在
    const requirementMqls = calls
      .filter((args) => args[1] === "query" && args.includes("--mql"))
      .map((args) => args[args.indexOf("--mql") + 1]!)
      .filter((mql) => mql.includes("FROM `proj_a`.`story`"));
    expect(requirementMqls.length).toBe(1);
    for (const mql of requirementMqls) {
      expect(stateLabelsIn(mql, "IN")).toEqual([]);
      expect(mql).toContain("current_status_operator");
      expect(mql).toContain("current_login_user()");
      expect(mql).not.toContain("all_participate_persons");
      expect(mql).not.toContain("get_node_attribute");
    }
    const queries = calls.filter((args) => args[1] === "query" && args.includes("--mql"));
    expect(queries[0]).toEqual(expect.arrayContaining(["--features", JSON.stringify({ FindAborted: "true" })]));
  });

  it("状态选项里没有活跃状态时仍收集，但全部标记为不可自动推进", async () => {
    const project = fakeProject({
      types: [{ name: "需求", typeKey: "story", nodes: REQUIREMENT_NODES }],
      statuses: {
        story: [
          { name: "待办", key: "todo" },
          { name: "已完成", key: "done" },
        ],
      },
      items: [requirement({ id: 1, statusLabel: "待办", statusKey: "todo" })],
    });
    const { exec, calls } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } });
    expect(items.map((item) => item.id)).toEqual(["1"]);
    expect(items[0]!.active).toBe(false);
    expect(calls.filter((args) => args[1] === "query" && args.includes("--mql")).length).toBeGreaterThan(0);
  });

  it("活跃状态从本类型真实选项动态求交：去掉终止/暂停/未开始，不写不存在的状态名", () => {
    expect(requirementStateLabelsOf(["开始", "进行中", "已完成"])).toEqual(["开始", "进行中"]);
    // 功能需求流程里的开发/设计状态同样活跃
    expect(requirementStateLabelsOf(["开始", "需求导入", "已终止"])).toEqual(["开始", "需求导入"]);
    expect(requirementStateLabelsOf(["产品评审", "开发中", "已完成"])).toEqual([
      "产品评审",
      "开发中",
    ]);
    expect(requirementStateLabelsOf(["未开始", "已终止", "挂起"])).toBeNull();
  });
});

describe("飞书项目：默认读取需求 + 缺陷 + 任务", () => {
  it("不传 kinds 时三类都读：需求与缺陷状态符合口径都落库", async () => {
    const project = fakeProject({
      items: [
        requirement({ id: 1 }),
        workItem({ id: 2, name: "缺陷也要读吗", statusLabel: "已确认", statusKey: "confirmed" }),
      ],
    });
    const { exec, calls } = fakeExec([project]);

    const items = await readProjectWorkItems({ projectKey: "proj_a", deps: { exec } });

    expect(items.map((item) => item.kind).sort()).toEqual(["defect", "requirement"]);
    const mqls = calls
      .filter((args) => args[1] === "query" && args.includes("--mql"))
      .map((args) => args[args.indexOf("--mql") + 1]!);
    expect(mqls.some((mql) => mql.includes("FROM `proj_a`.`story`"))).toBe(true);
    expect(mqls.some((mql) => mql.includes("FROM `proj_a`.`issue`"))).toBe(true);
  });

  it("任务类型：未完成与已完成都收集，仅未完成标记活跃", async () => {
    const project = fakeProject({
      types: [{ name: "任务", typeKey: "sub_task", nodes: ["开始", "结束"] }],
      statuses: {
        sub_task: [
          { name: "未完成", key: "open" },
          { name: "已完成", key: "done" },
        ],
      },
      items: [
        workItem({ id: 1, typeKey: "sub_task", name: "补齐接口文档", statusLabel: "未完成", statusKey: "open" }),
        workItem({ id: 2, typeKey: "sub_task", name: "已交付的任务", statusLabel: "已完成", statusKey: "done" }),
      ],
    });
    const { exec } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", deps: { exec } });
    expect(items.map((item) => `${item.kind}:${item.id}`).sort()).toEqual(["task:1", "task:2"]);
    expect(items.filter((item) => item.active).map((item) => item.id)).toEqual(["1"]);
  });
});

describe("飞书项目：版本字段读取", () => {
  it("按字段名识别版本关联字段并读出计划版本/实际版本", async () => {
    const project = fakeProject({
      types: [{ name: "功能需求", typeKey: "gnxq", nodes: REQUIREMENT_NODES }],
      statuses: {
        gnxq: [...REQUIREMENT_STATUSES, { name: "需求开发", key: "dev" }],
      },
      versionFields: {
        gnxq: [
          { field_key: "field_79beb2", field_name: "计划版本", field_type: "workitem_related_select" },
          { field_key: "field_487ded", field_name: "实际版本", field_type: "workitem_related_select" },
          { field_key: "field_ignored", field_name: "流程版本", field_type: "number" },
        ],
      },
      items: [
        requirement({
          id: 9,
          typeKey: "gnxq",
          statusLabel: "需求开发",
          versionFields: [
            { key: "field_487ded", label: "S-XRobot-2.16.1" },
            { key: "field_79beb2", label: "S-XRobot-2.16.1" },
          ],
        }),
      ],
    });
    const { exec, calls } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", deps: { exec } });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "requirement",
      status: "需求开发",
      version: "S-XRobot-2.16.1",
    });
    // SELECT 只带识别出的版本字段，不把「流程版本」当版本
    const mql = calls
      .filter((args) => args[1] === "query" && args.includes("--mql"))
      .map((args) => args[args.indexOf("--mql") + 1]!)
      .find((text) => text.includes("FROM `proj_a`.`gnxq`"))!;
    expect(mql).toContain("`field_79beb2`");
    expect(mql).toContain("`field_487ded`");
    expect(mql).not.toContain("`field_ignored`");
  });
});

describe("飞书项目：缺陷口径（已确认且未完成）", () => {
  it("全部缺陷按负责人收集；已确认/处理中/待验证标记活跃，待确认/挂起/已关闭/已完成不自动推进", async () => {
    const project = fakeProject({
      types: [{ name: "缺陷管理", typeKey: "issue", nodes: DEFECT_NODES }],
      items: [
        workItem({ id: 1, statusLabel: "已确认", statusKey: "confirmed" }),
        workItem({ id: 2, statusLabel: "处理中", statusKey: "in_progress" }),
        workItem({ id: 3, statusLabel: "待验证", statusKey: "to_verify" }),
        workItem({ id: 4, statusLabel: "待确认", statusKey: "to_confirm" }),
        workItem({ id: 5, statusLabel: "挂起", statusKey: "on_hold" }),
        workItem({ id: 6, statusLabel: "已关闭", statusKey: "closed" }),
        workItem({ id: 7, statusLabel: "已完成", statusKey: "done" }),
      ],
    });
    const { exec, calls } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } });

    expect(items.map((item) => item.id).sort()).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
    const activeIds = items.filter((item) => item.active).map((item) => item.id).sort();
    expect(activeIds).toEqual(["1", "2", "3"]);
    const mqls = calls
      .filter((args) => args[1] === "query" && args.includes("--mql"))
      .map((args) => args[args.indexOf("--mql") + 1]!)
      .filter((mql) => mql.includes("FROM `proj_a`.`issue`"));
    for (const mql of mqls) {
      expect(stateLabelsIn(mql, "IN")).toEqual([]);
      expect(mql).toContain("array_contains(");
    }
  });

  it("缺陷流程里没有可识别的「已确认」状态：仍收集但全部标记为不可自动推进", async () => {
    const project = fakeProject({
      types: [{ name: "缺陷管理", typeKey: "issue", nodes: DEFECT_NODES }],
      statuses: {
        issue: [
          { name: "未开始", key: "to_be_started" },
          { name: "待排查", key: "triage" },
          { name: "已关闭", key: "closed" },
        ],
      },
      items: [workItem({ id: 1, statusLabel: "待排查", statusKey: "triage" })],
    });
    const { exec, calls } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } });
    expect(items.map((item) => item.id)).toEqual(["1"]);
    expect(items[0]!.active).toBe(false);
    expect(calls.some((args) => args[1] === "query")).toBe(true);
  });

  it("状态字段缺失：仍收集，但 active=false（未知状态不允许自动推进）", async () => {
    const project = fakeProject({
      types: [{ name: "缺陷管理", typeKey: "issue", nodes: DEFECT_NODES }],
      statuses: {},
      items: [workItem({ id: 1 })],
    });
    const { exec } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } });
    expect(items).toHaveLength(1);
    expect(items[0]!.active).toBe(false);
  });
});

describe("飞书项目：读取（假 runner）", () => {
  it("只查负责人包含我的工单；仅参与的不收集，并保存完整负责人数组", async () => {
    const project = fakeProject({
      types: [{ name: "缺陷管理", typeKey: "issue", nodes: DEFECT_NODES }],
      items: [
        workItem({ id: 1, owners: [SELF], participants: [SELF], name: "负责又参与" }),
        workItem({ id: 2, owners: [SELF], participants: [], name: "只负责" }),
        workItem({ id: 3, owners: [], participants: [SELF], name: "只参与" }),
        workItem({ id: 4, owners: ["别人"], participants: ["别人"], name: "与我无关" }),
      ],
    });
    const { exec, calls } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } });

    expect(items).toHaveLength(2);
    const byId = new Map(items.map((item) => [item.id, item]));
    expect(byId.get("1")!.relations).toEqual(["owner"]);
    expect(relationLabel(byId.get("1")!.relations)).toBe("负责");
    expect(byId.get("2")!.relations).toEqual(["owner"]);
    expect(byId.get("3")).toBeUndefined();
    expect(byId.get("1")!.owners?.map((owner) => owner.name)).toEqual(["Reynold Zhou"]);
    // 项目工单链接可直接打开
    expect(byId.get("1")!.url).toBe("https://project.feishu.cn/proj_a/issue/detail/1");

    // 只按负责人查询一次（不再查参与）
    const queries = calls.filter(
      (args) => args[1] === "query" && args.includes("--mql") && args.includes("--features"),
    );
    expect(queries).toHaveLength(1);
    expect(queries[0]![queries[0]!.indexOf("--mql") + 1]).toContain("current_status_operator");
  });

  it("同 ID 在两个类型里是两条（类型不同不合并）", async () => {
    const project = fakeProject({
      items: [
        workItem({ id: 42, typeKey: "issue", name: "缺陷 42" }),
        requirement({ id: 42, typeKey: "story", name: "需求 42" }),
      ],
    });
    const { exec } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } });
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
    const itemsA = await readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec: execA } });
    const itemsB = await readProjectWorkItems({ projectKey: "proj_b", kinds: BOTH_KINDS, deps: { exec: execB } });
    expect(itemsA[0]!.projectKey).toBe("proj_a");
    expect(itemsB[0]!.projectKey).toBe("proj_b");
    expect(projectWorkItemKey(itemsA[0]!)).not.toBe(projectWorkItemKey(itemsB[0]!));
  });

  it("超过 50 条时按 session 翻页，不重复不遗漏", async () => {
    const items = Array.from({ length: 123 }, (_, index) =>
      workItem({ id: index + 1, name: `工单 ${index + 1}` }),
    );
    const project = fakeProject({
      types: [{ name: "缺陷管理", typeKey: "issue", nodes: DEFECT_NODES }],
      items,
    });
    const { exec, calls } = fakeExec([project]);
    const read = await readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } });

    // 缺陷 123 条（需求类型不在空间里）：负责、参与各翻 3 页，ID 唯一（合并后仍是 123）
    expect(read).toHaveLength(123);
    expect(new Set(read.map((item) => item.id)).size).toBe(123);
    const pageCalls = calls.filter((args) => args.includes("--session-id"));
    expect(pageCalls.length).toBe(2); // 只查负责人一条查询 3 页 → 首页之外再翻 2 页
    for (const args of pageCalls) {
      // 翻页只带 project-key + session-id + 分页参数，不带 MQL（否则会重跑首页）
      expect(args).not.toContain("--mql");
    }
  });
});

describe("飞书项目：多负责人与元数据分页", () => {
  it("本人位于第六个负责人位置仍被收集，完整负责人数组不截断", async () => {
    const project = fakeProject({
      types: [{ name: "需求", typeKey: "story", nodes: REQUIREMENT_NODES }],
      statuses: { story: REQUIREMENT_STATUSES },
      items: [
        requirement({
          id: 61,
          owners: ["甲", "乙", "丙", "丁", "戊", SELF],
        }),
      ],
    });
    const { exec } = fakeExec([project]);
    const items = await readProjectWorkItems({ projectKey: "proj_a", kinds: ["requirement"], deps: { exec } });
    expect(items.map((item) => item.id)).toEqual(["61"]);
    expect(items[0]!.owners).toHaveLength(6);
    expect(items[0]!.owners?.[5]?.name).toBe(SELF);
  });

  it("字段元数据超过一页时继续读取，排期字段选中开始/结束列", async () => {
    const project = fakeProject({
      types: [{ name: "需求", typeKey: "story", nodes: REQUIREMENT_NODES }],
      statuses: { story: REQUIREMENT_STATUSES },
      items: [requirement({ id: 31 })],
    });
    const base = fakeExec([project]);
    const exec: MeegleExec = async (args) => {
      if (args[0] === "workitem" && args[1] === "meta-fields") {
        const page = args[args.indexOf("--page-num") + 1];
        if (page === "1") {
          return ok({
            list: Array.from({ length: 50 }, (_, index) => ({
              field_key: `dummy_${index}`,
              field_name: `无关字段${index}`,
              field_type: "text",
            })),
          });
        }
        const result = await base.exec(args);
        const body = JSON.parse(result.stdout) as { list: unknown[] };
        body.list = [
          ...body.list,
          { field_key: "plan_start", field_name: "计划开始时间", field_type: "date" },
          { field_key: "plan_sched", field_name: "计划排期", field_type: "schedule" },
        ];
        return { ...result, stdout: JSON.stringify(body) };
      }
      return base.exec(args);
    };
    const items = await readProjectWorkItems({ projectKey: "proj_a", kinds: ["requirement"], deps: { exec } });
    expect(items.map((item) => item.id)).toEqual(["31"]);
    const metaCalls = base.calls.filter((args) => args[1] === "meta-fields");
    expect(metaCalls.some((args) => args[args.indexOf("--page-num") + 1] === "2")).toBe(true);
    const mql = base.calls
      .filter((args) => args[1] === "query" && args.includes("--mql"))
      .map((args) => args[args.indexOf("--mql") + 1]!)
      .find((text) => text.includes("`story`"))!;
    expect(mql).toContain("`plan_start`");
    expect(mql).toContain("`__plan_sched_开始时间`");
    expect(mql).toContain("`__plan_sched_结束时间`");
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
    expect(await codeOf(readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } }))).toBe(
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
    expect(await codeOf(readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } }))).toBe(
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
    expect(await codeOf(readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } }))).toBe(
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
    expect(await codeOf(readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } }))).toBe(
      "meegle_cli_failed",
    );
  });

  it("空间里没有需求/缺陷类型 → meegle_type_unresolved", async () => {
    const project = fakeProject({
      types: [
        { name: "版本管理", typeKey: "version", nodes: ["开始"] },
        { name: "任务", typeKey: "sub_task", nodes: ["开始"] },
      ],
    });
    const { exec } = fakeExec([project]);
    expect(await codeOf(readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec } }))).toBe(
      MEEGLE_TYPE_UNRESOLVED,
    );
  });

  it("分页不完整 → meegle_query_incomplete（宁可失败也不落半截）", async () => {
    const project = fakeProject({
      types: [{ name: "缺陷管理", typeKey: "issue", nodes: DEFECT_NODES }],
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
    expect(await codeOf(readProjectWorkItems({ projectKey: "proj_a", kinds: BOTH_KINDS, deps: { exec: broken } }))).toBe(
      "meegle_query_incomplete",
    );
  });

  it("口径未核实与查询失败用不同原因码，不能都落成一个", () => {
    expect(STATE_FILTER_UNVERIFIED).toBe("state_filter_unverified");
    expect(STATE_FILTER_UNVERIFIED).not.toBe("meegle_query_incomplete");
    expect(STATE_FILTER_UNVERIFIED).not.toBe("meegle_type_unresolved");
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

describe("飞书项目：按工单 ID 复查上游状态", () => {
  it("只按 work_item_id 读（不带关系/状态条件）：离开允许状态 → active=false", async () => {
    const project = fakeProject({
      types: [
        { name: "需求", typeKey: "story", nodes: REQUIREMENT_NODES },
        { name: "缺陷管理", typeKey: "issue", nodes: DEFECT_NODES },
      ],
      items: [
        requirement({ id: 11, statusLabel: "进行中", statusKey: "doing" }),
        requirement({ id: 12, statusLabel: "已结束", statusKey: "finished" }),
        workItem({ id: 21, statusLabel: "已关闭", statusKey: "closed" }),
      ],
    });
    const { exec, calls } = fakeExec([project]);
    const states = await readTrackedProjectStates({
      projectKey: "proj_a",
      targets: [
        { typeKey: "story", id: "11" },
        { typeKey: "story", id: "12" },
        { typeKey: "issue", id: "21" },
      ],
      kinds: BOTH_KINDS,
      deps: { exec },
    });

    const byId = new Map(states.map((state) => [state.id, state]));
    expect(byId.get("11")).toMatchObject({ status: "进行中", active: true });
    expect(byId.get("12")).toMatchObject({ status: "已结束", active: false });
    // 缺陷：允许集合是「已确认之后」，已关闭不在里面
    expect(byId.get("21")).toMatchObject({ status: "已关闭", active: false });

    const mqls = calls
      .filter((args) => args[1] === "query" && args.includes("--mql"))
      .map((args) => args[args.indexOf("--mql") + 1]!);
    for (const mql of mqls) {
      expect(mql).toContain("`work_item_id` IN (");
      expect(mql).not.toContain("current_login_user()");
      expect(mql).not.toContain("`work_item_status` IN");
    }
  });

  it("查不到行（权限变化 / 被删）不返回结果，由调用方按「不判完成」处理", async () => {
    const project = fakeProject({
      types: [{ name: "需求", typeKey: "story", nodes: REQUIREMENT_NODES }],
      items: [requirement({ id: 11 })],
    });
    const { exec } = fakeExec([project]);
    const states = await readTrackedProjectStates({
      projectKey: "proj_a",
      targets: [
        { typeKey: "story", id: "11" },
        { typeKey: "story", id: "999" },
      ],
      deps: { exec },
    });
    expect(states.map((state) => state.id)).toEqual(["11"]);
  });

  it("状态下读不到时不判「已离开」（缺失不等于已结束）", async () => {
    const project = fakeProject({
      types: [{ name: "需求", typeKey: "story", nodes: REQUIREMENT_NODES }],
      items: [requirement({ id: 11 })],
    });
    const { exec } = fakeExec([project]);
    const stripped: MeegleExec = async (args) => {
      const result = await exec(args);
      const mql = args.includes("--mql") ? (args[args.indexOf("--mql") + 1] ?? "") : "";
      if (!mql.includes("`work_item_id` IN (")) {
        return result;
      }
      const body = JSON.parse(result.stdout) as { data?: Record<string, unknown[]> };
      for (const rows of Object.values(body.data ?? {})) {
        for (const row of rows as Array<{ moql_field_list: Array<{ key: string }> }>) {
          row.moql_field_list = row.moql_field_list.filter(
            (field) => field.key !== "work_item_status",
          );
        }
      }
      return { ...result, stdout: JSON.stringify(body) };
    };
    const states = await readTrackedProjectStates({
      projectKey: "proj_a",
      targets: [{ typeKey: "story", id: "11" }],
      deps: { exec: stripped },
    });
    expect(states[0]).toMatchObject({ status: null, active: false });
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
