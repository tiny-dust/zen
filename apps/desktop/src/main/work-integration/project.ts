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
 * 飞书项目（Meegle）需求/缺陷读取。
 *
 * 口径（已在本机 meegle v1.0.28 核对，见各函数注释里的 CLI 事实）：
 * - 取数范围 = 「当前负责」+「我参与」，两种关系各查一次；
 * - 需求：只留状态为「开始」「进行中」的需求（白名单与本类型 `meta-fields` 的真实
 *   option 名求交，交不出来报 state_filter_unverified）；不看流程节点；
 * - 缺陷：只留「已确认」之后、尚未结束的缺陷（挂起/关闭/完成/取消/归档都不算）；
 * - 合并去重键 = `project_key + work_item_type_key + work_item_id`（不按标题去重）；
 * - 任何「读不全 / 认不出」的情况都报可识别原因码，绝不返回 0 条冒充成功。
 *
 * 只读：这里只用 `project search` / `workitem meta-types` / `workitem meta-fields` /
 * `workitem query`，不创建也不修改任何工作项。
 */

/** 工作项类型（只关心这两类） */
export type ProjectWorkItemKind = "requirement" | "defect";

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
  /** 本人与该工单的关系（可能同时是负责+参与） */
  relations: ProjectWorkItemRelation[];
  /** 当前负责人摘要（`current_status_operator` 的姓名，未知为 null） */
  ownerSummary: string | null;
  /** 更新时间（date 字段按本地零点解析），未知为 null */
  updatedAt: number | null;
  /** 工单链接 */
  url: string;
}

/**
 * 收集流程默认只读需求：群消息/私聊/纪要/文档/缺陷都不再作为任务来源。
 * 缺陷读取实现保留（kinds 可显式传 ["defect"]），但没有任何生产调用点。
 */
export const DEFAULT_READ_KINDS: readonly ProjectWorkItemKind[] = ["requirement"];

/** 状态过滤口径认不出来：此时**不能**当成「全部未关闭」继续读 */
export const STATE_FILTER_UNVERIFIED = "state_filter_unverified";
/** 空间里没匹配到需求/缺陷类型：无类型可查，同样不是「成功 0 条」 */
export const MEEGLE_TYPE_UNRESOLVED = "meegle_type_unresolved";

/**
 * 需求纳入的状态白名单：只要「开始」「进行中」，不看流程节点。
 * 口径来源：用户明确要求「需求只统计开始、进行中两种状态」。
 * 运行时必须与该类型 `meta-fields` 的真实 option 名求交（见 requirementStateLabelsOf），
 * 交不出一个就报 state_filter_unverified，不静默返回 0 条。
 */
export const REQUIREMENT_ACTIVE_STATE_LABELS = ["开始", "进行中"] as const;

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

/** 类型名 → 种类：`需求` 是需求，`缺陷` / `缺陷管理` 是缺陷；其余一律不算 */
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

/**
 * 从 meta-types 结果里挑出需要的类型（默认需求 + 缺陷，调用方按需收窄）。
 * 同类多候选时按规范名优先级取；仍不唯一就跳过该类（不猜）。
 */
export function pickTypes(
  types: Array<{ name: string; typeKey: string }>,
  kinds: readonly ProjectWorkItemKind[] = ["requirement", "defect"],
): ProjectWorkItemType[] {
  const picked: ProjectWorkItemType[] = [];
  for (const kind of kinds) {
    const candidates = types.filter((entry) => kindOfTypeName(entry.name) === kind);
    if (!candidates.length) {
      continue;
    }
    const priority = kind === "requirement" ? REQUIREMENT_TYPE_PRIORITY : DEFECT_TYPE_PRIORITY;
    const chosen = pickByPriority(candidates, priority);
    if (chosen) {
      picked.push({ typeKey: chosen.typeKey, kind });
    }
  }
  return picked;
}

function pickByPriority(
  candidates: Array<{ name: string; typeKey: string }>,
  priority: readonly string[],
): { name: string; typeKey: string } | null {
  for (const name of priority) {
    const hits = candidates.filter((entry) => entry.name.trim() === name);
    if (hits.length === 1) {
      return hits[0]!;
    }
    // 同优先级有多个同名类型：名字重复，认不准
    if (hits.length > 1) {
      return null;
    }
  }
  return candidates.length === 1 ? candidates[0]! : null;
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
 * 需求纳入的状态名 = `REQUIREMENT_ACTIVE_STATE_LABELS` 与本类型选项求交。
 * 返回 null 表示该类型的选项里一个「开始/进行中」都没有：口径认不出，
 * 调用方必须报 state_filter_unverified，不能退化成「全部未关闭」或静默 0 条。
 * 只认精确名字（不做包含匹配），并再排除终止/暂停态兜一层。
 */
export function requirementStateLabelsOf(stateOptions: readonly string[]): string[] | null {
  const options = new Set(stateOptions.map((name) => name.trim()));
  const included = REQUIREMENT_ACTIVE_STATE_LABELS.filter(
    (name) => options.has(name) && !isExcludedStateLabel(name),
  );
  return included.length ? [...included] : null;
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
  /** 纳入白名单（`work_item_status` IN ...）：需求与缺陷都只查允许状态 */
  includeStateLabels?: string[];
  /** 排除黑名单（`work_item_status` NOT IN ...）：一般不用，需求已改走白名单 */
  excludeStateLabels?: string[];
}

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
  return [
    "SELECT `work_item_id`, `name`, `work_item_status`, `current_status_operator`, `updated_at`",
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

/** 当前负责人：`{user_value_list:[{name_cn,name_en,user_key}]}` → 「张三、李四」 */
function ownerSummaryOf(value: unknown): string | null {
  const record = value as { user_value_list?: unknown } | null;
  const list = record?.user_value_list;
  if (!Array.isArray(list)) {
    return null;
  }
  const names: string[] = [];
  for (const entry of list) {
    const user = entry as { name_cn?: unknown; name_en?: unknown };
    const name =
      typeof user?.name_cn === "string" && user.name_cn.trim()
        ? user.name_cn.trim()
        : typeof user?.name_en === "string" && user.name_en.trim()
          ? user.name_en.trim()
          : null;
    if (name && !names.includes(name)) {
      names.push(name);
    }
  }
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
        ownerSummary: existing.ownerSummary ?? item.ownerSummary,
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
/** 翻页上限（40 页 = 2000 条）：超过说明过滤条件失效，宁可报失败也不打满接口 */
const MAX_PAGES = 40;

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
  const first = parseQueryPage(
    await meegleJson(exec, ["workitem", "query", "--project-key", projectKey, "--mql", mql]),
  );
  const rows = [...first.rows];
  if (first.total === null || first.total <= rows.length) {
    // 首页就已经拿全（或服务端没给总数但首页不足一页）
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
    rows.push(...page.rows);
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
const stateCache = new Map<string, MetaCacheEntry<string[] | null>>();

/** 清 meta 缓存（测试 / 改过状态配置后刷新用） */
export function invalidateProjectMetaCache(): void {
  typesCache.clear();
  stateCache.clear();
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
 * 取该类型的 `work_item_status` 选项名（MQL 里唯一合法的值位）。
 * 返回 null 表示没有这份配置（字段缺失 / 没有选项），调用方必须按「口径未核实」处理。
 */
async function stateOptionsOf(
  exec: MeegleExec,
  projectKey: string,
  typeKey: string,
  now: number,
): Promise<string[] | null> {
  const cacheKey = `${projectKey}|${typeKey}`;
  const cached = stateCache.get(cacheKey);
  if (cached && now - cached.at < META_CACHE_TTL_MS) {
    return cached.value;
  }
  const body = await meegleJson(exec, [
    "workitem",
    "meta-fields",
    "--project-key",
    projectKey,
    "--work-item-type",
    typeKey,
  ]);
  const list = Array.isArray(body["list"]) ? (body["list"] as unknown[]) : [];
  let options: string[] | null = null;
  for (const entry of list) {
    const record = entry as { field_key?: unknown; option?: unknown };
    if (record?.field_key !== "work_item_status" || !Array.isArray(record.option)) {
      continue;
    }
    const names = (record.option as unknown[]).flatMap((option) => {
      const name = (option as { option_name?: unknown })?.option_name;
      return typeof name === "string" && name.trim() ? [name.trim()] : [];
    });
    options = names.length ? names : null;
    break;
  }
  stateCache.set(cacheKey, { at: now, value: options });
  return options;
}

/**
 * 允许状态集合按类型算一次：需求 = 「开始/进行中」∩ 选项；缺陷 = 「已确认之后」∩ 选项。
 * 返回 null 表示口径认不出（调用方必须报 state_filter_unverified）。
 */
function allowedStateLabelsOf(
  kind: ProjectWorkItemKind,
  stateOptions: readonly string[],
): string[] | null {
  return kind === "requirement"
    ? requirementStateLabelsOf(stateOptions)
    : confirmedDefectStateLabelsOf(stateOptions);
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
 * 读取与本人相关、且符合口径的工作项（默认只读**需求**，缺陷读取已停用）：
 * - 需求：状态为「开始」或「进行中」（不看流程节点）；
 * - 缺陷：已确认之后且未完成（排除待确认/挂起/关闭/完成/取消/归档）。
 *   实现保留，但收集入口不再要求读缺陷（`kinds` 默认只有 requirement）。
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
  /** 要读的类型；默认只有 requirement（缺陷不再收集） */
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
  // 链接里的类型段优先用 api_name：真实链接是 /ips_project/cpxq/detail/...，
  // 十六进制 type_key 只在 api_name 缺失时兜底（url decode 对两种写法都能解析）
  const urlTypeOf = (typeKey: string): string =>
    metaTypes.find((entry) => entry.typeKey === typeKey)?.apiName ?? typeKey;

  // 口径逐个类型确认；任一类认不出就整体失败（不能对某一类「全量」读取）
  const planByType = new Map<string, ProjectMqlInput>();
  for (const type of types) {
    const stateOptions = await stateOptionsOf(exec, projectKey, type.typeKey, now);
    if (!stateOptions) {
      throw new MeegleError(STATE_FILTER_UNVERIFIED, `${type.typeKey}:no_state_field`);
    }
    const includeStateLabels = allowedStateLabelsOf(type.kind, stateOptions);
    if (!includeStateLabels) {
      throw new MeegleError(
        STATE_FILTER_UNVERIFIED,
        type.kind === "requirement"
          ? `${type.typeKey}:no_active_state`
          : `${type.typeKey}:no_confirmed_state`,
      );
    }
    planByType.set(type.typeKey, {
      projectKey,
      typeKey: type.typeKey,
      relation: "owner",
      includeStateLabels,
    });
  }

  const groups: Array<{ relation: ProjectWorkItemRelation; items: ProjectWorkItem[] }> = [];
  for (const type of types) {
    const plan = planByType.get(type.typeKey)!;
    for (const relation of ["owner", "participant"] as const) {
      const rows = await queryAllPages(exec, { ...plan, relation });
      const items: ProjectWorkItem[] = [];
      for (const row of rows) {
        const fields = fieldsOfRow(row);
        const id = idOf(fields.get("work_item_id"));
        const title = stringOf(fields.get("name"));
        if (!id || !title) {
          // 缺 ID 的行无法去重也无法链接，直接跳过（不当成有效工单）
          continue;
        }
        items.push({
          projectKey,
          typeKey: type.typeKey,
          id,
          title: title.trim().slice(0, 200),
          kind: type.kind,
          status: statusOf(fields.get("work_item_status")),
          relations: [relation],
          ownerSummary: ownerSummaryOf(fields.get("current_status_operator")),
          updatedAt: updatedAtOf(fields.get("updated_at")),
          url: projectWorkItemUrl({ projectKey, typeKey: urlTypeOf(type.typeKey), id }),
        });
      }
      groups.push({ relation, items });
    }
  }
  return mergeProjectWorkItems(groups);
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
  /** 是否仍在允许状态内（需求 开始/进行中；缺陷 已确认之后且未结束/未挂起） */
  active: boolean;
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
  /** 只复查这些类型的工单；默认 requirement（历史缺陷任务不再收集，也不再复查） */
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
    const stateOptions = await stateOptionsOf(exec, projectKey, type.typeKey, now);
    if (!stateOptions) {
      throw new MeegleError(STATE_FILTER_UNVERIFIED, `${type.typeKey}:no_state_field`);
    }
    const allowed = allowedStateLabelsOf(type.kind, stateOptions);
    if (!allowed) {
      throw new MeegleError(
        STATE_FILTER_UNVERIFIED,
        type.kind === "requirement"
          ? `${type.typeKey}:no_active_state`
          : `${type.typeKey}:no_confirmed_state`,
      );
    }
    for (let start = 0; start < ids.length; start += TRACKED_STATE_CHUNK) {
      const chunk = ids.slice(start, start + TRACKED_STATE_CHUNK);
      const mql = [
        "SELECT `work_item_id`, `name`, `work_item_status`, `updated_at`",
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
          // 状态下读不到时不判「已离开」：缺失不等于已结束，避免误停推进
          active:
            status === null ? true : allowed.includes(status) && !isExcludedStateLabel(status),
          updatedAt: updatedAtOf(fields.get("updated_at")),
        });
      }
    }
  }
  return results;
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
      return "无法确认该项目里「开始/进行中」「已关闭/已完成/已确认」对应哪些状态，为避免把不该推进的工单当成待办，本次没有读取。请在项目里核对状态配置后重试。";
    case MEEGLE_TYPE_UNRESOLVED:
      return "该项目里没有找到「需求」或「缺陷」类型的工作项，无法读取。请确认选择的空间是否正确。";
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
