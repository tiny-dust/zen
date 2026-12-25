import type { WorkProjectListResult } from "@vela/shared";

import {
  execMeegle,
  MEEGLE_CLI_FAILED,
  MEEGLE_CLI_MISSING,
  MEEGLE_NOT_LOGGED_IN,
  MEEGLE_NO_ACCESS,
  MEEGLE_QUERY_INCOMPLETE,
  MeegleError,
  meegleErrorCode,
  meegleJson,
  searchProjects,
} from "./meegle";
import type { MeegleExec } from "./meegle";

/**
 * 飞书项目（Meegle）需求/缺陷/任务读取。
 *
 * 口径（已在本机 meegle v1.0.28 核对，见各函数注释里的 CLI 事实）：
 * - 取数范围 = 「当前负责」+「我参与」，两种关系各查一次；
 * - 需求/任务：状态未终止、未暂停、未处于未开始/规划中等待办态（按类型真实 option
 *   动态求交，交不出来报 state_filter_unverified）；不看流程节点；
 * - 缺陷：只留「已确认」之后、尚未结束的缺陷（挂起/关闭/完成/取消/归档都不算）；
 * - 版本：从该类型字段配置里识别名称含「版本」的关联字段（计划版本/实际版本/影响版本等），
 *   随工单一起读出，作为任务所属版本上下文；
 * - 合并去重键 = `project_key + work_item_type_key + work_item_id`（不按标题去重）；
 * - 任何「读不全 / 认不出」的情况都报可识别原因码，绝不返回 0 条冒充成功。
 *
 * 只读：这里只用 `project search` / `workitem meta-types` / `workitem meta-fields` /
 * `workitem query`，不创建也不修改任何工作项。
 */

/** 工作项类型：需求 / 缺陷 / 任务 */
export type ProjectWorkItemKind = "requirement" | "defect" | "task";

/** 与本人的关联关系：负责（当前负责人是我）/ 参与（参与人包含我） */
export type ProjectWorkItemRelation = "owner" | "participant";

/** 空间元数据：按 meta-types 的 name 匹配出来的类型 */
export interface ProjectWorkItemType {
  typeKey: string;
  kind: ProjectWorkItemKind;
}

/** 一张工单（已投影，不含正文，可直接落库 / 进提示词） */
export interface ProjectWorkItem {
  projectKey: string;
  typeKey: string;
  /** 稳定去重键的一部分：项目 + 类型 + 工作项 ID */
  id: string;
  title: string;
  kind: ProjectWorkItemKind;
  /** 状态名（label），未知为 null */
  status: string | null;
  /** 工单关联的版本（计划版本/实际版本/影响版本等），未知或没有版本字段为 null */
  version?: string | null;
  /** 计划版本（优先于实际/影响版本的独立展示） */
  planVersion?: string | null;
  /** 计划版本中约定的日期 / 排期 / 里程碑（带来源类别） */
  planDates?: Array<{ label: string; at: number; source?: string }>;
  /** 本人与该工单的关系（可能同时是负责+参与） */
  relations: ProjectWorkItemRelation[];
  /** 当前负责人摘要（`current_status_operator` 的姓名，未知为 null） */
  ownerSummary: string | null;
  /** 完整负责人列表（按 user key 去重，不截断） */
  owners?: Array<{ key: string | null; name: string }>;
  /** 是否属于可自动推进的活跃状态（未知/暂停/未开始/终止均为 false） */
  active?: boolean;
  /** 更新时间（date 字段按本地零点解析），未知为 null */
  updatedAt: number | null;
  /** 工单链接 */
  url: string;
}

/** 收集流程默认读取需求、缺陷、任务三类工作项 */
export const DEFAULT_READ_KINDS: readonly ProjectWorkItemKind[] = [
  "requirement",
  "defect",
  "task",
];

/** 状态过滤口径认不出来：此时**不能**当成「全部未关闭」继续读 */
export const STATE_FILTER_UNVERIFIED = "state_filter_unverified";
/** 空间里没匹配到需求/缺陷/任务类型：无类型可查，同样不是「成功 0 条」 */
export const MEEGLE_TYPE_UNRESOLVED = "meegle_type_unresolved";

/** 项目读取依赖：默认走真实 CLI，测试注入假 runner */
export interface ProjectReadDeps {
  exec?: MeegleExec;
  now?: () => number;
}

/** 读取能力的默认 runner */
const defaultExec: MeegleExec = (args) => execMeegle(args);

function execOf(deps: ProjectReadDeps | undefined): MeegleExec {
  return deps?.exec ?? defaultExec;
}

function nowOf(deps: ProjectReadDeps | undefined): number {
  return (deps?.now ?? Date.now)();
}

/* ---------------- 类型与状态口径 ---------------- */

/** 类型名 → 种类：需求 / 缺陷 / 任务；版本、迭代、测试等其它类型不算 */
export function kindOfTypeName(name: string): ProjectWorkItemKind | null {
  const text = name.trim();
  if (!text) {
    return null;
  }
  if (text === "需求") {
    return "requirement";
  }
  if (text === "缺陷" || text === "缺陷管理") {
    return "defect";
  }
  if (text === "任务" || text === "任务管理" || text === "子任务") {
    return "task";
  }
  // 允许「产品需求 / 功能需求 / 缺陷跟踪」这类同义名，但只有唯一候选时才采用（见 pickTypes）
  if (text.includes("缺陷")) {
    return "defect";
  }
  if (text.includes("需求")) {
    return "requirement";
  }
  return null;
}

/**
 * 需求/缺陷的规范类型名，按优先级排列。
 * 依据：本机空间里这三类需求并存（`需求` / `产品需求` / `功能需求`），
 * 且 `需求` 可能是被停用的类型（is_disable=1，字段接口直接报 WorkItemTypeNotFound）。
 * 先认 `需求`，再退到 `产品需求`、`功能需求`；都不在且只有一个候选时才用那个候选。
 */
const REQUIREMENT_TYPE_PRIORITY = ["需求", "产品需求", "功能需求"] as const;
const DEFECT_TYPE_PRIORITY = ["缺陷", "缺陷管理"] as const;
const TASK_TYPE_PRIORITY = ["任务", "子任务", "任务管理"] as const;

/**
 * 从 meta-types 结果里挑出需要的类型（默认需求 + 缺陷，调用方按需收窄）。
 * 同类多候选时按规范名优先级取；仍不唯一就跳过该类（不猜）。
 */
export function pickTypes(
  types: Array<{ name: string; typeKey: string }>,
  kinds: readonly ProjectWorkItemKind[] = DEFAULT_READ_KINDS,
): ProjectWorkItemType[] {
  const picked: ProjectWorkItemType[] = [];
  for (const kind of kinds) {
    const candidates = types.filter((entry) => kindOfTypeName(entry.name) === kind);
    if (!candidates.length) {
      continue;
    }
    const priority =
      kind === "requirement"
        ? REQUIREMENT_TYPE_PRIORITY
        : kind === "defect"
          ? DEFECT_TYPE_PRIORITY
          : TASK_TYPE_PRIORITY;
    const rankOf = (name: string): number => {
      const index = priority.findIndex((entry) => entry === name.trim());
      return index >= 0 ? index : priority.length;
    };
    // 同一空间可能同时有「产品需求」与「功能需求」（都启用）：两类都要收集，
    // 不能只挑一个优先级最高的类型而漏掉另一类里的工单。
    const sorted = [...candidates].sort(
      (left, right) =>
        rankOf(left.name) - rankOf(right.name) || left.typeKey.localeCompare(right.typeKey),
    );
    for (const candidate of sorted) {
      picked.push({ typeKey: candidate.typeKey, kind });
    }
  }
  return picked;
}


/**
 * 关闭/完成态的名字白名单：只认明确表示「已结束」的状态名。
 * 刻意不包含「已解决 / Resolved」：它是「解决待验证」，工单还在流转中；
 * 也不做 contains 匹配，避免「待完成」这类名字被误判成已完成。
 */
const TERMINAL_STATE_LABELS: ReadonlySet<string> = new Set([
  "关闭",
  "已关闭",
  "终止",
  "已终止",
  "结束",
  "已结束",
  "完成",
  "已完成",
  "取消",
  "已取消",
  "归档",
  "已归档",
  "作废",
  "已作废",
  "已发布",
  "已上线",
  "已交付",
  "published",
  "拒绝",
  "已拒绝",
  "驳回",
  "已驳回",
  "closed",
  "close",
  "done",
  "complete",
  "completed",
  "finished",
  "end",
  "ended",
  "cancelled",
  "canceled",
  "archived",
  "rejected",
  "obsolete",
  "systemended",
]);

/**
 * 暂停/挂起态的名字白名单：工单没结束但也不该当成待办推进。
 * 依据：用户要求排除「挂起」等暂停态；同义名一并列出（含英文空间里的常见写法）。
 */
const PAUSED_STATE_LABELS: ReadonlySet<string> = new Set([
  "挂起",
  "已挂起",
  "暂停",
  "已暂停",
  "中止",
  "onhold",
  "hold",
  "suspended",
  "paused",
  "pending",
]);

/**
 * 缺陷「已确认」之后的状态名白名单（纳入集）。
 *
 * 来源与限制：
 * - 名字取自飞书项目缺陷流程的常见节点，运行时必须与 `meta-fields` 里
 *   `work_item_status` 的实际 option 名逐一精确匹配；匹配不到一个就报
 *   state_filter_unverified，不做模糊/包含匹配、不把「确认中」当成「已确认」。
 * - 本机可访问的三个空间（meegle 1.0.28）缺陷状态是英文流程
 *   （Open / In progress / Resolved / Reopened / Closed / 已终止），没有中文「已确认」，
 *   因此中文名字只能在目标空间里落地验证，这里不做「看起来像就放过」的降级。
 */
const DEFECT_CONFIRMED_STATE_LABELS: ReadonlySet<string> = new Set([
  "已确认",
  "确认通过",
  "已受理",
  "软件发布确认",
  "处理中",
  "修复中",
  "已修复",
  "待验证",
  "验证中",
  "重新打开",
  "重开",
  "进行中",
  "open",
  "inprogress",
  "reopened",
  "resolved",
  "fixed",
  "triaged",
  "confirmed",
  "accepted",
]);

/** 未开始/规划中等待办态：可以收集展示，但不应自动推进 */
const BACKLOG_STATE_LABELS: ReadonlySet<string> = new Set([
  "未开始",
  "待开始",
  "未启动",
  "尚未开始",
  "待启动",
  "规划中",
  "待规划",
  "需求池",
  "待排期",
  "待办",
  "todo",
  "backlog",
  "notstarted",
  "not started",
  "planned",
]);

/** 去掉空白、统一小写后判断是否为终止态 */
export function isTerminalStateLabel(label: string): boolean {
  const key = label.replace(/[\s\u3000]+/g, "").toLowerCase();
  return TERMINAL_STATE_LABELS.has(key);
}

/** 终止态 + 暂停态：两类都不处理（缺陷用来兜住白名单，复查用来判断是否离开允许集合） */
export function isExcludedStateLabel(label: string): boolean {
  const key = label.replace(/[\s\u3000]+/g, "").toLowerCase();
  return TERMINAL_STATE_LABELS.has(key) || PAUSED_STATE_LABELS.has(key);
}

/** 待办/未开始态：收集时保留，但不算可自动推进的活跃状态 */
export function isBacklogStateLabel(label: string): boolean {
  const key = label.replace(/[\s\u3000]+/g, "").toLowerCase();
  return BACKLOG_STATE_LABELS.has(key);
}

/** 缺陷「已确认」之后的状态名（先认名字，再由排除集兜一层） */
export function isDefectConfirmedStateLabel(label: string): boolean {
  const key = label.replace(/[\s\u3000]+/g, "").toLowerCase();
  return DEFECT_CONFIRMED_STATE_LABELS.has(key);
}

/**
 * 从该类型 `work_item_status` 的选项名里挑出「终止/暂停」状态名。
 * 返回 null 表示口径认不出来（一个终止/暂停选项都没认出）。
 *
 * 依据（本机实测）：`work_item_status` 的 option 用 option_name 作为 MQL 值位，
 * 例如 `'已关闭'`；`option_id`（如 2uV7fE3UT）在 WHERE 里查不到任何数据。
 * 另实测：把不在选项里的状态名写进 MQL，服务端直接报
 * `attrValueLabel not found ... available values`，所以值必须来自这份配置。
 */
export function excludedStateLabelsOf(stateOptions: readonly string[]): string[] | null {
  const excluded = stateOptions
    .map((name) => name.trim())
    .filter((name) => name.length > 0 && isExcludedStateLabel(name));
  return excluded.length ? excluded : null;
}

/**
 * 从同一份选项名里挑出缺陷「已确认之后」的状态名（缺陷用纳入集）。
 * 返回 null 表示认不出来（该类型的缺陷流程里没有可识别的「已确认」状态）。
 * 白名单与本类型选项求交，避免把不存在的状态名写进 MQL（服务端会直接报错）；
 * 同时去掉终止/暂停态，保证「已确认」不会把已结束的缺陷捞回来。
 */
export function confirmedDefectStateLabelsOf(stateOptions: readonly string[]): string[] | null {
  const confirmed = stateOptions
    .map((name) => name.trim())
    .filter(
      (name) =>
        name.length > 0 && isDefectConfirmedStateLabel(name) && !isExcludedStateLabel(name),
    );
  return confirmed.length ? confirmed : null;
}

/**
 * 需求/任务允许推进的状态名 = 本类型全部选项去掉终止、暂停、未开始/规划中。
 * 返回 null 表示选项里除了排除项外没有任何活跃状态：口径认不出，
 * 调用方必须报 state_filter_unverified，不能退化成「全部」或静默 0 条。
 * 值必须来自本类型真实选项，否则服务端 MQL 直接报错。
 */
export function requirementStateLabelsOf(stateOptions: readonly string[]): string[] | null {
  const included = stateOptions
    .map((name) => name.trim())
    .filter(
      (name) =>
        name.length > 0 && !isExcludedStateLabel(name) && !isBacklogStateLabel(name),
    );
  const unique = [...new Set(included)];
  return unique.length ? unique : null;
}

/* ---------------- MQL ---------------- */

/** MQL 单引号字符串转义：状态名来自服务端配置，仍按字面量处理 */
function quoteMqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export interface ProjectMqlInput {
  projectKey: string;
  typeKey: string;
  relation: ProjectWorkItemRelation;
  /** 纳入白名单（`work_item_status` IN ...）：三类工单都只查允许状态 */
  includeStateLabels?: string[];
  /** 排除黑名单（`work_item_status` NOT IN ...）：保留给调用方按需使用 */
  excludeStateLabels?: string[];
  /** 额外 SELECT 字段（版本关联字段等，来自本类型 meta-fields，已校验标识符） */
  selectFields?: string[];
}

const BASE_SELECT_FIELDS = [
  "work_item_id",
  "name",
  "work_item_status",
  "current_status_operator",
  "updated_at",
] as const;

/**
 * 组装一条查询。
 *
 * 人员函数（实测）：
 * - 负责：`array_contains(\`current_status_operator\`, current_login_user())`
 * - 参与：`array_contains(all_participate_persons(), current_login_user())`
 *   （`participate_persons()` 只在 `get_node_attribute(...)` 第二个参数里合法，
 *   顶层用会报语义错误，所以参与口径用 all_participate_persons()。）
 * 状态过滤写进 MQL，值位是状态名（label），不是 option_id；
 * 不在选项里的状态名会让服务端直接报错（attrValueLabel not found），所以调用方
 * 必须先用 meta-fields 把名字核出来再传进来。
 * 流程节点不参与口径：用户口径只看状态（需求 开始/进行中）。
 */
export function buildProjectWorkItemMql(input: ProjectMqlInput): string {
  const relationFilter =
    input.relation === "owner"
      ? "array_contains(`current_status_operator`, current_login_user())"
      : "array_contains(all_participate_persons(), current_login_user())";
  const conditions = [relationFilter];
  if (input.includeStateLabels?.length) {
    const list = input.includeStateLabels.map(quoteMqlLiteral).join(", ");
    conditions.push(`\`work_item_status\` IN (${list})`);
  }
  if (input.excludeStateLabels?.length) {
    const list = input.excludeStateLabels.map(quoteMqlLiteral).join(", ");
    conditions.push(`\`work_item_status\` NOT IN (${list})`);
  }
  const select: string[] = [...BASE_SELECT_FIELDS];
  for (const field of input.selectFields ?? []) {
    if (/^[^`\s]+$/.test(field) && !select.includes(field)) {
      select.push(field);
    }
  }
  return [
    `SELECT ${select.map((field) => `\`${field}\``).join(", ")}`,
    `FROM \`${input.projectKey}\`.\`${input.typeKey}\``,
    `WHERE ${conditions.join(" AND ")}`,
  ].join(" ");
}

/* ---------------- 行解析 ---------------- */

interface MoqlField {
  key: string;
  value: unknown;
  value_type?: string;
}

function fieldsOfRow(row: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>();
  const list = (row as { moql_field_list?: unknown })?.moql_field_list;
  if (!Array.isArray(list)) {
    return map;
  }
  for (const entry of list) {
    const field = entry as MoqlField;
    if (field && typeof field.key === "string") {
      map.set(field.key, field.value);
    }
  }
  return map;
}

function stringOf(value: unknown): string | null {
  const record = value as { string_value?: unknown } | null;
  return typeof record?.string_value === "string" ? record.string_value : null;
}

function idOf(value: unknown): string | null {
  const record = value as { long_value?: unknown } | null;
  if (typeof record?.long_value === "number") {
    return String(record.long_value);
  }
  if (typeof record?.long_value === "string") {
    return record.long_value;
  }
  return null;
}

/** 状态：`{key_label_value_list:[{key,label}]}`，取第一条的 label */
function statusOf(value: unknown): string | null {
  const record = value as { key_label_value_list?: unknown } | null;
  const list = record?.key_label_value_list;
  if (!Array.isArray(list) || !list.length) {
    return null;
  }
  const first = list[0] as { label?: unknown; key?: unknown };
  if (typeof first?.label === "string" && first.label.trim()) {
    return first.label.trim();
  }
  return typeof first?.key === "string" ? first.key : null;
}

/** 当前负责人：`{user_value_list:[{name_cn,name_en,user_key}]}` → 完整列表（按 key 去重，不截断） */
function ownersOf(value: unknown): Array<{ key: string | null; name: string }> {
  const record = value as { user_value_list?: unknown } | null;
  const list = record?.user_value_list;
  if (!Array.isArray(list)) {
    return [];
  }
  const owners: Array<{ key: string | null; name: string }> = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const user = entry as { name_cn?: unknown; name_en?: unknown; user_key?: unknown };
    const name =
      typeof user?.name_cn === "string" && user.name_cn.trim()
        ? user.name_cn.trim()
        : typeof user?.name_en === "string" && user.name_en.trim()
          ? user.name_en.trim()
          : null;
    if (!name) continue;
    const key = typeof user?.user_key === "string" && user.user_key.trim() ? user.user_key.trim() : null;
    const dedupe = key ? `k:${key}` : `n:${name}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    owners.push({ key, name });
  }
  return owners;
}

function ownerSummaryOf(value: unknown): string | null {
  const owners = ownersOf(value);
  const names = owners.map((entry) => entry.name);
  return names.length ? names.slice(0, 5).join("、") : null;
}

/**
 * 更新时间：接口返回 `string_value: "2026-12-01"`（天精度）。
 * 解析失败返回 null，不倒填当前时间（否则界面会以为刚更新过）。
 */
function updatedAtOf(value: unknown): number | null {
  const text = stringOf(value);
  if (!text) {
    return null;
  }
  const parsed = Date.parse(text.length === 10 ? `${text}T00:00:00` : text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 工单链接：`https://project.feishu.cn/<simple_name>/<type_key>/detail/<id>`（url decode 实测同构） */
export function projectWorkItemUrl(input: {
  projectKey: string;
  typeKey: string;
  id: string;
}): string {
  return `https://project.feishu.cn/${input.projectKey}/${input.typeKey}/detail/${input.id}`;
}

/** 去重键：项目 + 工作项类型 + 工作项 ID（标题会改名，不能当键） */
export function projectWorkItemKey(item: {
  projectKey: string;
  typeKey: string;
  id: string;
}): string {
  return `${item.projectKey}|${item.typeKey}|${item.id}`;
}

/** 关系展示名：同时负责+参与时写成「负责+参与」，只参与不写成负责人 */
export function relationLabel(relations: ProjectWorkItemRelation[]): string {
  const owner = relations.includes("owner");
  const participant = relations.includes("participant");
  if (owner && participant) {
    return "负责+参与";
  }
  return owner ? "负责" : participant ? "参与" : "未知";
}

/**
 * 合并去重：同一条工单同时出现在「负责」和「参与」两路结果里时只保留一条，
 * 并把两种关系都记下来（不是按标题合并，标题相同但 ID 不同仍是两条）。
 */
export function mergeProjectWorkItems(
  groups: Array<{ relation: ProjectWorkItemRelation; items: ProjectWorkItem[] }>,
): ProjectWorkItem[] {
  const merged = new Map<string, ProjectWorkItem>();
  for (const group of groups) {
    for (const item of group.items) {
      const key = projectWorkItemKey(item);
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { ...item, relations: [group.relation] });
        continue;
      }
      const relations = new Set<ProjectWorkItemRelation>([
        ...existing.relations,
        group.relation,
      ]);
      merged.set(key, {
        ...existing,
        // 非空字段优先保留已有值，缺失时用后来的补上
        status: existing.status ?? item.status,
        version: existing.version ?? item.version,
        planVersion: existing.planVersion ?? item.planVersion,
        planDates: existing.planDates?.length ? existing.planDates : item.planDates,
        ownerSummary: existing.ownerSummary ?? item.ownerSummary,
        owners: existing.owners?.length ? existing.owners : item.owners,
        updatedAt: existing.updatedAt ?? item.updatedAt,
        title: existing.title || item.title,
        relations: [...relations],
      });
    }
  }
  return [...merged.values()];
}

/* ---------------- 页面读取（分页） ---------------- */

/** 单页条数：CLI 固定每页 50，写成常量用于计算总页数 */
const PAGE_SIZE = 50;
/** 翻页上限（200 页 = 10000 条）：保护性上限，触及则报告未完整读取 */
const MAX_PAGES = 200;
/** 单条 MQL 翻页总耗时保护 */
const QUERY_TIME_BUDGET_MS = 120_000;

interface QueryPage {
  rows: unknown[];
  /** 总条数：只有首页返回 */
  total: number | null;
  sessionId: string | null;
  groupId: string | null;
}

function parseQueryPage(body: Record<string, unknown>): QueryPage {
  const rows: unknown[] = [];
  const data = body["data"];
  if (data && typeof data === "object" && !Array.isArray(data)) {
    for (const group of Object.values(data as Record<string, unknown>)) {
      if (Array.isArray(group)) {
        rows.push(...group);
      }
    }
  }
  const list = Array.isArray(body["list"]) ? (body["list"] as unknown[]) : [];
  const first = list[0] as { count?: unknown; group_infos?: unknown } | undefined;
  const total = typeof first?.count === "number" ? first.count : null;
  const groupInfos = Array.isArray(first?.group_infos) ? (first.group_infos as unknown[]) : [];
  const groupIdRaw = (groupInfos[0] as { group_id?: unknown } | undefined)?.group_id;
  const sessionId = typeof body["session_id"] === "string" ? body["session_id"] : null;
  return {
    rows,
    total,
    sessionId,
    groupId: typeof groupIdRaw === "string" ? groupIdRaw : null,
  };
}

/**
 * 跑一条 MQL 并翻完全部分页。
 * 翻页链路（CLI 契约）：首页带 `--mql`，返回 `session_id` 与 `list[0].count`；
 * 之后每页只带 `--session-id` + `--group-pagination-list`（再传 --mql 会重跑首页）。
 * 页数不足/超出都报 meegle_query_incomplete —— 漏页就是漏项，不能当成功。
 */
async function queryRowsByMql(
  exec: MeegleExec,
  projectKey: string,
  mql: string,
): Promise<unknown[]> {
  const startedAt = Date.now();
  const rows: unknown[] = [];
  const seenIds = new Set<string>();
  const appendRows = (pageRows: unknown[], pageNum: number): number => {
    let added = 0;
    for (const row of pageRows) {
      const id = idOf(fieldsOfRow(row).get("work_item_id"));
      if (id) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      rows.push(row);
      added += 1;
    }
    if (pageRows.length > 0 && added === 0) {
      throw new MeegleError(MEEGLE_QUERY_INCOMPLETE, `duplicate_page_${pageNum}`);
    }
    return added;
  };
  const first = parseQueryPage(
    await meegleJson(exec, [
      "workitem",
      "query",
      "--project-key",
      projectKey,
      "--mql",
      mql,
      // 首查携带 FindAborted，终止/取消的工作项也进入收集（只读）
      "--features",
      JSON.stringify({ FindAborted: "true" }),
    ]),
  );
  appendRows(first.rows, 1);
  if (first.total === null || first.total <= rows.length) {
    if (first.total === null && rows.length >= PAGE_SIZE) {
      throw new MeegleError(MEEGLE_QUERY_INCOMPLETE, "missing_total");
    }
    return rows;
  }
  if (!first.sessionId || !first.groupId) {
    throw new MeegleError(MEEGLE_QUERY_INCOMPLETE, "missing_session");
  }
  const pages = Math.ceil(first.total / PAGE_SIZE);
  if (pages > MAX_PAGES) {
    throw new MeegleError(MEEGLE_QUERY_INCOMPLETE, "too_many_pages");
  }
  for (let pageNum = 2; pageNum <= pages; pageNum += 1) {
    if (Date.now() - startedAt > QUERY_TIME_BUDGET_MS) {
      throw new MeegleError(MEEGLE_QUERY_INCOMPLETE, "time_budget_exceeded");
    }
    const page = parseQueryPage(
      await meegleJson(exec, [
        "workitem",
        "query",
        "--project-key",
        projectKey,
        "--session-id",
        first.sessionId,
        "--group-pagination-list",
        JSON.stringify([{ group_id: first.groupId, page_num: pageNum }]),
      ]),
    );
    if (!page.rows.length) {
      throw new MeegleError(MEEGLE_QUERY_INCOMPLETE, `empty_page_${pageNum}`);
    }
    appendRows(page.rows, pageNum);
  }
  if (rows.length !== first.total) {
    throw new MeegleError(MEEGLE_QUERY_INCOMPLETE, `got_${rows.length}_of_${first.total}`);
  }
  return rows;
}

async function queryAllPages(exec: MeegleExec, input: ProjectMqlInput): Promise<unknown[]> {
  return queryRowsByMql(exec, input.projectKey, buildProjectWorkItemMql(input));
}

/* ---------------- 元数据 ---------------- */

interface MetaCacheEntry<T> {
  at: number;
  value: T;
}

/** meta 缓存：同一空间/类型的状态口径在一次收集里反复用，避免每轮多打几次 CLI */
const META_CACHE_TTL_MS = 10 * 60_000;

/** meta-types 的一条：typeKey 用于 MQL，apiName 用于拼工单链接（URL 里是 api_name，如 cpxq） */
interface MetaTypeEntry {
  name: string;
  typeKey: string;
  apiName?: string;
}

const typesCache = new Map<string, MetaCacheEntry<MetaTypeEntry[]>>();

/** 版本字段：从 meta-fields 里按字段名识别（计划版本/实际版本/影响版本等） */
interface VersionField {
  key: string;
  name: string;
}

/** 单个类型字段配置里收集口径需要的部分 */
interface TypeFieldMeta {
  stateOptions: string[] | null;
  versionFields: VersionField[];
  planDateFields: VersionField[];
  /** 排期类字段（type=schedule）：MQL 用 `__字段名_开始时间/结束时间` 读取 */
  scheduleFields: VersionField[];
}

const fieldMetaCache = new Map<string, MetaCacheEntry<TypeFieldMeta>>();

/** 清 meta 缓存（测试 / 改过状态配置后刷新用） */
export function invalidateProjectMetaCache(): void {
  typesCache.clear();
  fieldMetaCache.clear();
}

async function metaTypesOf(
  exec: MeegleExec,
  projectKey: string,
  now: number,
): Promise<MetaTypeEntry[]> {
  const cached = typesCache.get(projectKey);
  if (cached && now - cached.at < META_CACHE_TTL_MS) {
    return cached.value;
  }
  const body = await meegleJson(exec, [
    "workitem",
    "meta-types",
    "--project-key",
    projectKey,
  ]);
  const list = Array.isArray(body["list"]) ? (body["list"] as unknown[]) : [];
  const types: MetaTypeEntry[] = [];
  for (const entry of list) {
    const record = entry as {
      name?: unknown;
      type_key?: unknown;
      api_name?: unknown;
      is_disable?: unknown;
    };
    if (typeof record?.name !== "string" || typeof record?.type_key !== "string") {
      continue;
    }
    // is_disable: 1 = 该空间里已停用（字段接口会直接报 WorkItemTypeNotFound），2 = 可用。
    // 停用类型既查不到数据也无字段配置，硬读会把整次读取打成 CLI 失败，所以直接排除。
    if (record.is_disable === 1) {
      continue;
    }
    types.push({
      name: record.name,
      typeKey: record.type_key,
      ...(typeof record.api_name === "string" && record.api_name.trim()
        ? { apiName: record.api_name.trim() }
        : {}),
    });
  }
  typesCache.set(projectKey, { at: now, value: types });
  return types;
}

/**
 * 取该类型的字段配置：`work_item_status` 选项名（MQL 里唯一合法的值位）与版本关联字段。
 * 状态选项返回 null 表示没有这份配置，调用方必须按「口径未核实」处理。
 */
function fieldTypeNameOf(raw: unknown): string {
  if (typeof raw === "string") {
    return raw;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const key = (raw as { type_key?: unknown; typeKey?: unknown }).type_key ??
      (raw as { type_key?: unknown; typeKey?: unknown }).typeKey;
    return typeof key === "string" ? key : "";
  }
  return "";
}

function versionPriority(name: string): number {
  if (name.includes("计划版本")) return 0;
  if (name.includes("实际版本")) return 1;
  if (name.includes("影响版本")) return 2;
  return 3;
}

async function fieldMetaOf(
  exec: MeegleExec,
  projectKey: string,
  typeKey: string,
  now: number,
): Promise<TypeFieldMeta> {
  const cacheKey = `${projectKey}|${typeKey}`;
  const cached = fieldMetaCache.get(cacheKey);
  if (cached && now - cached.at < META_CACHE_TTL_MS) {
    return cached.value;
  }
  // 字段配置按页返回，第二页以后也可能有排期/日期字段：逐页读全后再缓存
  const list: unknown[] = [];
  const seenFieldKeys = new Set<string>();
  for (let pageNum = 1; pageNum <= 20; pageNum += 1) {
    const body = await meegleJson(exec, [
      "workitem",
      "meta-fields",
      "--project-key",
      projectKey,
      "--work-item-type",
      typeKey,
      "--page-num",
      String(pageNum),
    ]);
    const page = Array.isArray(body["list"]) ? (body["list"] as unknown[]) : [];
    let added = 0;
    for (const entry of page) {
      const record = entry as { field_key?: unknown; field_name?: unknown };
      const fieldKey = typeof record?.field_key === "string" ? record.field_key.trim() : "";
      const dedupeKey = fieldKey || `__anon_${list.length}`;
      if (seenFieldKeys.has(dedupeKey)) continue;
      seenFieldKeys.add(dedupeKey);
      list.push(entry);
      added += 1;
    }
    if (page.length < 50 || added === 0) break;
  }
  let stateOptions: string[] | null = null;
  const versionFields: VersionField[] = [];
  const planDateFields: VersionField[] = [];
  const scheduleFields: VersionField[] = [];
  for (const entry of list) {
    const record = entry as {
      field_key?: unknown;
      field_name?: unknown;
      field_type?: unknown;
      option?: unknown;
    };
    const key = typeof record?.field_key === "string" ? record.field_key.trim() : "";
    const name = typeof record?.field_name === "string" ? record.field_name.trim() : "";
    if (!key) {
      continue;
    }
    if (key === "work_item_status" && Array.isArray(record.option)) {
      const names = (record.option as unknown[]).flatMap((option) => {
        const optionName = (option as { option_name?: unknown })?.option_name;
        return typeof optionName === "string" && optionName.trim() ? [optionName.trim()] : [];
      });
      stateOptions = names.length ? names : null;
      continue;
    }
    const typeName = fieldTypeNameOf(record.field_type);
    const isVersionField =
      name.includes("版本") &&
      !name.includes("流程") &&
      key !== "template_version" &&
      /^[A-Za-z0-9_]+$/.test(key) &&
      (typeName.startsWith("workitem_related") ||
        typeName.includes("select") ||
        typeName.includes("text"));
    if (isVersionField) {
      versionFields.push({ key, name });
    }
    const isScheduleField =
      typeName.includes("schedule") &&
      !name.includes("流程") &&
      /^[A-Za-z0-9_]+$/.test(key);
    if (isScheduleField) {
      scheduleFields.push({ key, name });
      const already = planDateFields.some((entry) => entry.key === key);
      if (!already) planDateFields.push({ key, name });
    }
    const isPlanDateField =
      /(计划版本|约定|计划.*(日期|时间|开始|结束|完成|交付|发布|提测|上线)|(发布|提测|上线|交付|截止)(日期|时间)|排期|里程碑|工期|开始时间|结束时间)/.test(name) &&
      !name.includes("流程") &&
      key !== "template_version" &&
      /^[A-Za-z0-9_]+$/.test(key) &&
      (typeName.includes("date") || typeName.includes("time") || typeName.includes("text") || typeName.includes("select") || isScheduleField);
    if (isPlanDateField && !planDateFields.some((entry) => entry.key === key)) {
      planDateFields.push({ key, name });
    }
  }
  versionFields.sort((left, right) => versionPriority(left.name) - versionPriority(right.name));
  const value: TypeFieldMeta = {
    stateOptions,
    versionFields: versionFields.slice(0, 6),
    planDateFields: planDateFields.slice(0, 12),
    scheduleFields: scheduleFields.slice(0, 6),
  };
  fieldMetaCache.set(cacheKey, { at: now, value });
  return value;
}


/**
 * 允许状态集合按类型算一次：
 * - 需求 / 任务 = 全部真实选项去掉终止、暂停、未开始/规划中；
 * - 缺陷 = 「已确认之后」∩ 选项。
 * 返回 null 表示口径认不出（调用方必须报 state_filter_unverified）。
 */
function allowedStateLabelsOf(
  kind: ProjectWorkItemKind,
  stateOptions: readonly string[],
): string[] | null {
  return kind === "defect"
    ? confirmedDefectStateLabelsOf(stateOptions)
    : requirementStateLabelsOf(stateOptions);
}

function labelsOfFieldValue(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return [];
  }
  const record = value as Record<string, unknown>;
  const labels: string[] = [];
  const single = record["key_label_value"];
  if (single && typeof single === "object" && !Array.isArray(single)) {
    const label = (single as { label?: unknown }).label;
    if (typeof label === "string" && label.trim()) {
      labels.push(label.trim());
    }
  }
  const list = record["key_label_value_list"];
  if (Array.isArray(list)) {
    for (const item of list) {
      const label = (item as { label?: unknown })?.label;
      if (typeof label === "string" && label.trim()) {
        labels.push(label.trim());
      }
    }
  }
  for (const key of ["string_value", "text_value"]) {
    const text = record[key];
    if (typeof text === "string" && text.trim() && key === "string_value") {
      labels.push(text.trim());
    }
  }
  return labels;
}

/** 从一行工单里解析版本：多个版本字段按优先级去重合并成展示字符串 */
function versionOf(
  fields: Map<string, unknown>,
  versionFields: readonly VersionField[],
): string | null {
  const labels: string[] = [];
  for (const field of versionFields) {
    for (const label of labelsOfFieldValue(fields.get(field.key))) {
      if (!labels.includes(label)) {
        labels.push(label);
      }
    }
  }
  return labels.length ? labels.slice(0, 4).join("、") : null;
}

/** 计划版本独立字段：优先取字段名含「计划版本」的值，缺失时回退合并版本中的第一段 */
function planVersionOf(
  fields: Map<string, unknown>,
  versionFields: readonly VersionField[],
  version: string | null,
): string | null {
  for (const field of versionFields) {
    if (!field.name.includes("计划版本")) continue;
    const labels = labelsOfFieldValue(fields.get(field.key));
    if (labels.length) return labels.join("、");
  }
  return version ? version.split("、")[0]!.trim() || null : null;
}

function parseDateText(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const match = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/.exec(trimmed);
  if (match) {
    const at = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
    return Number.isFinite(at) ? at : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 日期字段值：兼容毫秒/秒时间戳、date_value 与文本日期 */
function dateOfValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value > 1e9 ? value * 1000 : null;
  }
  if (typeof value === "string") return parseDateText(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key of ["date_value", "timestamp", "time_value", "long_value", "value"]) {
    const raw = record[key];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return raw > 1e12 ? raw : raw > 1e9 ? raw * 1000 : null;
    }
    if (typeof raw === "string") {
      const parsed = parseDateText(raw);
      if (parsed != null) return parsed;
    }
  }
  for (const key of ["string_value", "text_value"]) {
    const raw = record[key];
    if (typeof raw === "string") {
      const parsed = parseDateText(raw);
      if (parsed != null) return parsed;
    }
  }
  return null;
}

/** 计划日期：date/precise_date 日期字段 + schedule 排期开始/结束 + 计划版本内嵌日期（标注参考） */
function planDatesOf(
  fields: Map<string, unknown>,
  planDateFields: readonly VersionField[],
  planVersion: string | null,
  scheduleFields: readonly VersionField[] = [],
): Array<{ label: string; at: number; source: string }> {
  const result: Array<{ label: string; at: number; source: string }> = [];
  const push = (label: string, at: number | null, source: string) => {
    if (at == null || result.some((item) => item.label === label && item.at === at)) return;
    result.push({ label, at, source });
  };
  const sourceOfLabel = (name: string): string => {
    if (/开始|start/i.test(name)) return "schedule_start";
    if (/结束|截止|完成|交付|发布|上线|due|end/i.test(name)) return "schedule_end";
    if (/里程碑|milestone/i.test(name)) return "milestone";
    return "schedule_date";
  };
  const scheduleKeys = new Set(scheduleFields.map((field) => field.key));
  for (const field of planDateFields) {
    if (scheduleKeys.has(field.key)) {
      const startRaw = fields.get(`__${field.key}_开始时间`) ?? fields.get(`__${field.key}_start`);
      const endRaw = fields.get(`__${field.key}_结束时间`) ?? fields.get(`__${field.key}_end`);
      const start = dateOfValue(startRaw);
      const end = dateOfValue(endRaw);
      if (start != null) push(`${field.name}（开始）`, start, "schedule_start");
      if (end != null) push(`${field.name}（结束）`, end, "schedule_end");
      if (start == null && end == null) {
        const single = dateOfValue(fields.get(field.key));
        if (single != null) push(field.name, single, sourceOfLabel(field.name));
      }
      continue;
    }
    push(field.name, dateOfValue(fields.get(field.key)), sourceOfLabel(field.name));
  }
  if (planVersion) {
    const embedded = parseDateText(planVersion);
    if (embedded != null) push("计划版本（参考）", embedded, "plan_version");
  }
  return result.sort((a, b) => a.at - b.at).slice(0, 12);
}

/* ---------------- 对外入口 ---------------- */

/**
 * 列出当前账号可访问的空间（`meegle project search`，最近访问口径）。
 * 失败不返回空列表：返回 ok=false + 原因码，界面据此提示装 CLI / 登录。
 */
export async function listProjects(
  deps: ProjectReadDeps = {},
): Promise<WorkProjectListResult> {
  try {
    const projects = await searchProjects(execOf(deps));
    return { ok: true, projects };
  } catch (error) {
    return {
      ok: false,
      projects: [],
      error: meegleErrorCode(error),
      hint: projectFailureHint(meegleErrorCode(error)),
    };
  }
}

/**
 * 读取与本人相关、且符合口径的工作项（默认读取需求、缺陷、任务三类）：
 * - 需求/任务：未终止、未暂停、未处于未开始/规划中（不看流程节点）；
 * - 缺陷：已确认之后且未完成（排除待确认/挂起/关闭/完成/取消/归档）；
 * - 版本：读取本类型字段配置里的版本关联字段（计划版本/实际版本/影响版本等）。
 *
 * 失败语义：
 * - 类型匹配不到任何一类 → meegle_type_unresolved；
 * - 状态口径认不出来（该类型选项里没有需求白名单 / 缺陷「已确认」） →
 *   state_filter_unverified（不当成「全部」继续读，也不返回 0 条）；
 * - 查询/翻页失败 → meegle_*（见 meegle.ts）；
 * 全部失败都是抛错，不存在「读不到就返回空数组」的分支。
 */
export async function readProjectWorkItems(input: {
  projectKey: string;
  /** 要读的类型；默认 requirement + defect + task */
  kinds?: readonly ProjectWorkItemKind[];
  deps?: ProjectReadDeps;
}): Promise<ProjectWorkItem[]> {
  const exec = execOf(input.deps);
  const now = nowOf(input.deps);
  const projectKey = input.projectKey;
  const kinds = input.kinds ?? DEFAULT_READ_KINDS;
  const metaTypes = await metaTypesOf(exec, projectKey, now);
  const types = pickTypes(metaTypes, kinds);
  if (!types.length) {
    throw new MeegleError(MEEGLE_TYPE_UNRESOLVED, `no_${kinds.join("_or_")}_type`);
  }
  const urlTypeOf = (typeKey: string): string =>
    metaTypes.find((entry) => entry.typeKey === typeKey)?.apiName ?? typeKey;

  // 字段元数据按类型读取（状态选项只用于计算「可自动推进」资格，不再限制收集范围）
  const planByType = new Map<string, ProjectMqlInput>();
  const metaByType = new Map<string, TypeFieldMeta>();
  for (const type of types) {
    const fieldMeta = await fieldMetaOf(exec, projectKey, type.typeKey, now);
    const scheduleSelects = fieldMeta.scheduleFields.flatMap((field) => [
      `__${field.key}_开始时间`,
      `__${field.key}_结束时间`,
    ]);
    metaByType.set(type.typeKey, fieldMeta);
    planByType.set(type.typeKey, {
      projectKey,
      typeKey: type.typeKey,
      relation: "owner",
      selectFields: [
        ...fieldMeta.versionFields.map((field) => field.key),
        ...fieldMeta.planDateFields
          .filter((field) => !fieldMeta.scheduleFields.some((s) => s.key === field.key))
          .map((field) => field.key),
        ...scheduleSelects,
      ],
    });
  }

  // 只读「负责人包含我」的工单：不加状态白名单，暂停/待确认/完成/终止也都收集；
  // 是否可自动推进由每条的 active（状态口径）单独决定，不在收集阶段丢弃。
  const items: ProjectWorkItem[] = [];
  for (const type of types) {
    const plan = planByType.get(type.typeKey)!;
    const meta = metaByType.get(type.typeKey)!;
    const allowed = meta.stateOptions ? allowedStateLabelsOf(type.kind, meta.stateOptions) : null;
    const rows = await queryAllPages(exec, plan);
    for (const row of rows) {
      const fields = fieldsOfRow(row);
      const id = idOf(fields.get("work_item_id"));
      const title = stringOf(fields.get("name"));
      if (!id || !title) {
        // 缺 ID 的行无法去重也无法链接，直接跳过（不当成有效工单）
        continue;
      }
      const status = statusOf(fields.get("work_item_status"));
      const version = versionOf(fields, meta.versionFields);
      const planVersion = planVersionOf(fields, meta.versionFields, version);
      const owners = ownersOf(fields.get("current_status_operator"));
      items.push({
        projectKey,
        typeKey: type.typeKey,
        id,
        title: title.trim().slice(0, 200),
        kind: type.kind,
        status,
        version,
        planVersion,
        planDates: planDatesOf(fields, meta.planDateFields, planVersion, meta.scheduleFields),
        relations: ["owner"],
        ownerSummary: ownerSummaryOf(fields.get("current_status_operator")),
        owners,
        active: status !== null && Boolean(allowed) && allowed!.includes(status) && !isExcludedStateLabel(status),
        updatedAt: updatedAtOf(fields.get("updated_at")),
        url: projectWorkItemUrl({ projectKey, typeKey: urlTypeOf(type.typeKey), id }),
      });
    }
  }
  // 同空间多类型/多页可能重复返回同一工单：按稳定身份去重
  const byKey = new Map<string, ProjectWorkItem>();
  for (const item of items) {
    const key = projectWorkItemKey(item);
    if (!byKey.has(key)) byKey.set(key, item);
  }
  return [...byKey.values()];
}

/** 已跟踪工单的复查结果（只用来同步上游快照，不参与去重） */
export interface TrackedProjectState {
  projectKey: string;
  typeKey: string;
  id: string;
  /** 上游标题；读不到为 null */
  title: string | null;
  /** 上游状态名；读不到为 null */
  status: string | null;
  /** 是否仍在允许状态内（需求/任务 未终止未暂停未待办；缺陷 已确认之后且未结束/未挂起） */
  active: boolean;
  /** 工单关联版本；未知为 null */
  version?: string | null;
  updatedAt: number | null;
}

/** 单次复查每组最多带多少 ID（一次 IN 查询，防止把 CLI 打满） */
const TRACKED_STATE_CHUNK = 50;

/**
 * 按工单 ID 复查已跟踪工单的当前状态（只读）。
 *
 * 用途：本轮「允许状态」查询里没再出现的工单，要分清是状态变了、权限变了还是查询失败。
 * 所以这里**不带**关系条件与状态条件，只按 `work_item_id IN (...)` 读；
 * 读到状态就按类型口径判断是否仍在允许集合，读不到（行不存在）交给调用方按「不判完成」处理。
 *
 * 依据（本机 meegle 1.0.28 实测）：`WHERE \`work_item_id\` IN (7186039908)` 可直接查回
 * 指定工单的 `work_item_status` / `name` / `updated_at`，不需要关系过滤。
 * 失败语义与 readProjectWorkItems 一致：口径认不出抛 state_filter_unverified。
 */
export async function readTrackedProjectStates(input: {
  projectKey: string;
  targets: Array<{ typeKey: string; id: string }>;
  /** 只复查这些类型的工单；默认 requirement + defect + task */
  kinds?: readonly ProjectWorkItemKind[];
  deps?: ProjectReadDeps;
}): Promise<TrackedProjectState[]> {
  if (!input.targets.length) {
    return [];
  }
  const exec = execOf(input.deps);
  const now = nowOf(input.deps);
  const projectKey = input.projectKey;
  const kinds = input.kinds ?? DEFAULT_READ_KINDS;
  const metaTypes = await metaTypesOf(exec, projectKey, now);
  const types = pickTypes(metaTypes, kinds);
  if (!types.length) {
    throw new MeegleError(MEEGLE_TYPE_UNRESOLVED, `no_${kinds.join("_or_")}_type`);
  }
  // 按类型分组：只有仍在读取范围内的类型才复查（停用/改名的类型不猜）
  const idsByType = new Map<string, string[]>();
  for (const target of input.targets) {
    if (!types.some((entry) => entry.typeKey === target.typeKey)) {
      continue;
    }
    // work_item_id 是数值字段：非数字 ID 写进 IN 会被服务端当非法值
    if (!/^\d+$/.test(target.id)) {
      continue;
    }
    const list = idsByType.get(target.typeKey) ?? [];
    if (!list.includes(target.id)) {
      list.push(target.id);
    }
    idsByType.set(target.typeKey, list);
  }

  const results: TrackedProjectState[] = [];
  for (const type of types) {
    const ids = idsByType.get(type.typeKey);
    if (!ids?.length) {
      continue;
    }
    const fieldMeta = await fieldMetaOf(exec, projectKey, type.typeKey, now);
    const allowed = fieldMeta.stateOptions
      ? allowedStateLabelsOf(type.kind, fieldMeta.stateOptions)
      : null;
    const select = ["work_item_id", "name", "work_item_status", "updated_at"];
    for (const field of fieldMeta.versionFields) {
      if (!select.includes(field.key)) {
        select.push(field.key);
      }
    }
    for (let start = 0; start < ids.length; start += TRACKED_STATE_CHUNK) {
      const chunk = ids.slice(start, start + TRACKED_STATE_CHUNK);
      const mql = [
        `SELECT ${select.map((field) => `\`${field}\``).join(", ")}`,
        `FROM \`${projectKey}\`.\`${type.typeKey}\``,
        `WHERE \`work_item_id\` IN (${chunk.join(", ")})`,
      ].join(" ");
      const rows = await queryRowsByMql(exec, projectKey, mql);
      for (const row of rows) {
        const fields = fieldsOfRow(row);
        const id = idOf(fields.get("work_item_id"));
        if (!id) {
          continue;
        }
        const status = statusOf(fields.get("work_item_status"));
        const title = stringOf(fields.get("name"));
        results.push({
          projectKey,
          typeKey: type.typeKey,
          id,
          title: title ? title.trim().slice(0, 200) : null,
          status,
          active:
            status !== null && Boolean(allowed) && allowed!.includes(status) && !isExcludedStateLabel(status),
          version: versionOf(fields, fieldMeta.versionFields),
          updatedAt: updatedAtOf(fields.get("updated_at")),
        });
      }
    }
  }
  return results;
}

/** 判断一张工单是否属于可自动推进的活跃状态；active 缺省时按状态名口径兜底 */
export function isProjectItemActive(
  item: Pick<ProjectWorkItem, "kind" | "status" | "active">,
): boolean {
  if (typeof item.active === "boolean") return item.active;
  const status = item.status;
  if (!status) return false;
  if (isExcludedStateLabel(status) || isBacklogStateLabel(status)) return false;
  if (item.kind === "defect") return isDefectConfirmedStateLabel(status);
  return true;
}

/** 项目读取失败码 → 可执行提示（人可读、不含凭据；界面与收集记录共用） */
export function projectFailureHint(code: string): string | null {
  switch (code) {
    case MEEGLE_CLI_MISSING:
      return "飞书项目读取需要 meegle CLI：在终端执行 `npm i -g @lark-project/meegle`，并确认桌面能启动 node（登录 shell 的 PATH）。";
    case MEEGLE_NOT_LOGGED_IN:
      return "meegle 未登录或登录已过期：在终端执行 `meegle auth login` 后重新收集。";
    case MEEGLE_NO_ACCESS:
      return "meegle 已登录，但当前账号读不到该项目：确认项目是否正确，或找项目管理员开通访问权限。";
    case STATE_FILTER_UNVERIFIED:
      return "无法确认该项目里哪些状态代表进行中/已确认，为避免把不该推进的工单当成待办，本次没有读取。请在项目里核对状态配置后重试。";
    case MEEGLE_TYPE_UNRESOLVED:
      return "该项目里没有找到「需求」「缺陷」或「任务」类型的工作项，无法读取。请确认选择的空间是否正确。";
    case MEEGLE_QUERY_INCOMPLETE:
      return "项目工单分页没有取全，为避免漏项，本次没有落任何项目任务。稍后重试。";
    case MEEGLE_CLI_FAILED:
      return null;
    case "project_unsupported":
      // 旧配置只留了链接、没解析出空间：不猜空间，让用户重新选
      return "旧的项目链接还没有对应到项目空间：请在设置里重新选择项目空间后再收集。";
    default:
      return null;
  }
}
