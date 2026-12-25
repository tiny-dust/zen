import type { LarkAuthSnapshot } from "./lark";

/** 任务项状态：会话结束不等于完成，是否完成由用户确认 */
export type WorkItemStatus =
  | "pending_confirm" // 负责人/归属不明，不自动执行
  | "todo" // 待推进
  | "advancing" // 已创建执行会话，正在推进
  | "waiting_user" // 执行会话在等审批或等回答
  | "done" // 用户确认完成
  | "failed"; // 推进失败或会话失败

export const WORK_ITEM_STATUSES: WorkItemStatus[] = [
  "pending_confirm",
  "todo",
  "advancing",
  "waiting_user",
  "done",
  "failed",
];

/** 允许的状态迁移（白名单）；其余一律拒绝 */
const TRANSITIONS: Record<WorkItemStatus, WorkItemStatus[]> = {
  // pending_confirm 允许直接 done / advancing：人工确认完成与手动推进都不等于认领任务，
  // 负责人字段不变（推进只建只读计划会话，自动推进另有门禁，见 advance.ts）
  pending_confirm: ["todo", "pending_confirm", "done", "advancing"],
  todo: ["advancing", "pending_confirm", "done"],
  advancing: ["waiting_user", "done", "failed", "todo"],
  waiting_user: ["advancing", "done", "failed"],
  failed: ["todo", "advancing", "pending_confirm"],
  done: ["todo"],
};

export function canTransitionWorkItem(from: WorkItemStatus, to: WorkItemStatus): boolean {
  return from === to || (TRANSITIONS[from]?.includes(to) ?? false);
}

/**
 * 任务分类（收集后先判断）：
 * - code：要改仓库 / 排查代码，可走自动推进；
 * - daily：沟通、跟进、提交材料等，只置 todo 等用户标记完成，不自动推进。
 * 历史数据没有该字段 → null（界面显示「待分类」），不按标题猜。
 */
export type WorkItemKind = "code" | "daily";

export const WORK_ITEM_KINDS: WorkItemKind[] = ["code", "daily"];

export function isWorkItemKind(value: unknown): value is WorkItemKind {
  return typeof value === "string" && (WORK_ITEM_KINDS as string[]).includes(value);
}

/**
 * 飞书项目结构化工作项类型（需求 / 缺陷 / 任务）。
 * 与历史 `WorkItemKind`（code / daily）是两套口径：前者来自飞书类型字段，后者仅保留给旧数据与推进门禁。
 */
export type ProjectWorkItemKind = "requirement" | "defect" | "task";

export const PROJECT_WORK_ITEM_KINDS: ProjectWorkItemKind[] = ["requirement", "defect", "task"];

export function isProjectWorkItemKind(value: unknown): value is ProjectWorkItemKind {
  return typeof value === "string" && (PROJECT_WORK_ITEM_KINDS as string[]).includes(value);
}

/** 工单负责人（结构化保存，按 user key 去重，不截断） */
export interface WorkItemOwner {
  key: string | null;
  name: string;
}

/** 工单上的明确日期（排期 / 里程碑 / 截止等），保留原字段名与来源 */
export interface WorkItemPlanDate {
  label: string;
  at: number;
  /** schedule_start / schedule_end / due / milestone 等来源类别 */
  source?: string;
}

/** 进待确认的具体原因（收集流程写入；旧数据为 null） */
export type WorkItemConfirmReason = "owner_unknown" | "intent_unclear" | "kind_unclear";

export function isWorkItemConfirmReason(value: unknown): value is WorkItemConfirmReason {
  return value === "owner_unknown" || value === "intent_unclear" || value === "kind_unclear";
}

export interface WorkItemSource {
  id: string;
  /**
   * chat / minutes / link：历史来源（群聊、私聊、纪要、文档）。
   * 现在不再产生这类来源，历史任务仍原样保留、可手动推进，但不再被自动推进；
   * project：来源是飞书项目的一张需求工单（excerpt 是状态/类型/关联关系，url 是工单链接），
   * 推进时只带这些结构化摘要，不回读整篇正文。
   */
  kind: "chat" | "minutes" | "link" | "project";
  /** chat_id / minute_token */
  sourceId: string;
  /** 会话名或「会议纪要·标题」 */
  sourceName: string;
  authorName: string | null;
  sentAt: number | null;
  /** 只留摘录，不落原文 */
  excerpt: string;
  url: string | null;
}

export interface WorkItem {
  id: string;
  title: string;
  /** 交给执行会话的目标描述（由结构化字段拼装，不含原文） */
  goal: string;
  status: WorkItemStatus;
  ownerName: string | null;
  dueAt: number | null;
  /** 目录提示（项目名），未匹配时为 null */
  projectHint: string | null;
  workspacePath: string | null;
  sessionId: string | null;
  /** 无法推进时的原因码：ambiguous / dir_missing / not_authorized / owner_unknown */
  blockedReason: string | null;
  /** 任务分类；历史数据为 null（界面显示「待分类」） */
  kind: WorkItemKind | null;
  /** 处于 pending_confirm 时的具体原因；旧数据为 null */
  confirmReason: WorkItemConfirmReason | null;
  /**
   * 最近一次「变更」的摘要（旧标题/目标/截止日），由跨轮关联写入；没有变更或旧数据为 null。
   * 只是可读记录，不参与推进判定。
   */
  changeNote?: string | null;
  /**
   * 上游（飞书项目工单）最近一次读到的状态名；非项目来源或还没核对过为 null。
   * 只作展示与推进门禁用，**不代表本地完成**（完成仍由用户确认）。
   */
  upstreamStatus?: string | null;
  /**
   * 上游是否仍在允许状态内：false = 已离开允许集合（已结束/已关闭/挂起等），
   * 停止后续自动推进；null / undefined = 未核对（对话、文档来源或首次同步前）。
   * 不取消正在运行的会话，也不把任务标成完成。
   */
  upstreamActive?: boolean | null;
  /**
   * 上游工单关联的版本（计划版本/实际版本/影响版本等，按项目字段读取）。
   * 只作上下文与展示，不代表本地完成；未核对或没有版本字段为 null。
   */
  upstreamVersion?: string | null;
  /** 飞书项目结构化类型（需求/缺陷/任务）；历史数据或非项目来源为 null */
  projectKind?: ProjectWorkItemKind | null;
  /** 飞书原始类型名（如「产品需求」「缺陷管理」）；未知为 null */
  projectTypeName?: string | null;
  /** 计划版本（独立展示）；未知为 null */
  planVersion?: string | null;
  /** 完整负责人列表（不截断）；旧数据或未核对为 null */
  owners?: WorkItemOwner[] | null;
  /** 本轮是否由「负责人包含我」收集入库；旧数据/未知为 null */
  ownerSelf?: boolean | null;
  /** 飞书工单的更新时间；未知为 null（不能用本地同步时间冒充） */
  upstreamUpdatedAt?: number | null;
  /** 工期/计划开始与结束（本地自然日时间戳）；没有明确排期为 null */
  planStartAt?: number | null;
  planEndAt?: number | null;
  /** 工单上的全部明确日期（排期、里程碑、截止等） */
  planDates?: WorkItemPlanDate[] | null;
  /** 工期日期来源：schedule=飞书排期/日期字段，due=仅有截止日，null=无日期 */
  dateSource?: "schedule" | "due" | null;
  /** 已关联仓库数量（自动仓库记忆，展示用） */
  repositoryCount?: number;
  firstSeenAt: number;
  lastSeenAt: number;
  sources: WorkItemSource[];
}

/**
 * 收集来源；顺序即界面展示顺序。
 *
 * group_mention / dm 只保留给历史收集记录展示（新版本不再读取任何群聊/私聊对话）；
 * meeting_minutes 只读本人参加的会议纪要，作为飞书项目工单的佐证材料，不单独产生任务；
 * feishu_project 是唯一产生任务的来源（需求/缺陷/任务）。
 */
export type WorkSourceId = "group_mention" | "dm" | "meeting_minutes" | "feishu_project";

export const WORK_SOURCE_IDS: WorkSourceId[] = ["meeting_minutes", "feishu_project"];

/** 历史收集记录里「来源已停用」的原因码（保留给旧记录展示） */
export const WORK_SOURCE_DISABLED_REASON = "source_disabled";

/**
 * 没有配置飞书项目空间时的收集失败码：直接报出来，
 * 不退化成「成功 0 条」（那会让人以为项目里确实没有待办）。
 */
export const WORK_PROJECT_NOT_CONFIGURED = "project_not_configured";

/** 来源结局 id：内置来源枚举 + 多链接来源的 `link:<sourceId>` */
export type WorkSourceStatusId = WorkSourceId | `link:${string}`;

/**
 * 单个来源在本批的结局：
 * - ok：真的查了（count 可能是 0）
 * - skipped：没查（缺已授权 scope / 能力未验证），reason 给出原因码
 * - denied：查了但被拒（权限或资源不可见），reason 是错误码
 * - failed：查了但没查成（超时 / CLI 失败 / 未知错误），不是权限问题
 */
export interface WorkSourceStatus {
  /** 内置来源用固定枚举；多链接来源用 `link:<sourceId>` */
  id: WorkSourceStatusId;
  status: "ok" | "skipped" | "denied" | "failed";
  count: number;
  reason: string | null;
  /** 多链接来源的展示名；内置来源不写 */
  label?: string | null;
  /**
   * 可执行提示（人可读，不含凭据）：例如项目读取未接通时说明需要安装 meegle-cli
   * 并在桌面完成授权。界面可直接展示，不必自己维护原因码到文案的映射。
   */
  hint?: string | null;
}

export interface WorkCollectRun {
  id: string;
  trigger: "auto" | "manual";
  startedAt: number;
  finishedAt: number | null;
  ok: boolean;
  windowStart: number;
  windowEnd: number;
  /**
   * 会话数 / 纪要数 / 扫描消息数：这三个字段是群聊、私聊、纪要时代的遗留统计。
   * 集成现在只读飞书项目需求，它们恒为 0（字段保留是为了不破坏历史记录解析与手机端投影）。
   * 「读了多少条需求」看 sources 里 `feishu_project` 那一行的 count。
   */
  chatCount: number;
  minutesCount: number;
  messagesScanned: number;
  itemsNew: number;
  itemsMerged: number;
  itemsSkipped: number;
  /** 整批失败时的原因码；部分来源失败只记在 sources 里，不写这里（不落正文） */
  error: string | null;
  /** 各来源本批的结局（成功 0 条 / 已跳过 / 无权读取 / 读取失败） */
  sources: WorkSourceStatus[];
}

/**
 * 定期收集的日期策略（只影响自动收集，手动「立即收集」不受限）：
 * - all：每天都收（默认，与引入该配置前行为一致）
 * - workday：只在中国大陆法定工作日收（含周末调休补班）
 * - restday：只在中国大陆法定休息日收（普通周末 + 法定放假日，补班日除外）
 */
export type WorkAccessDayPolicy = "all" | "workday" | "restday";

export const WORK_ACCESS_DAY_POLICIES: WorkAccessDayPolicy[] = ["all", "workday", "restday"];

export function isWorkAccessDayPolicy(value: unknown): value is WorkAccessDayPolicy {
  return typeof value === "string" && (WORK_ACCESS_DAY_POLICIES as string[]).includes(value);
}

/* ---------------- 自动查询时段（查询周期 + 起止时间） ----------------
 * 只影响自动收集：手动「立即收集」不受时段限制。
 * 时区固定 Asia/Shanghai（桌面侧 schedule.ts 判定），不随电脑时区漂移。
 */

/**
 * 查询周期：
 * - daily：每天；
 * - weekly：每周选中星期几（weekdays）；
 * - monthly：每月选中几号（monthDays，短月按当月最后一天执行）；
 * - natural_workday / natural_restday：周一至周五 / 周六日（不考虑调休）；
 * - legal_workday / legal_restday：中国大陆法定工作日 / 休息日（含调休补班，见 legal-days.ts）。
 */
export type WorkScheduleFrequency =
  | "daily"
  | "weekly"
  | "monthly"
  | "legal_workday"
  | "natural_workday"
  | "legal_restday"
  | "natural_restday";

export const WORK_SCHEDULE_FREQUENCIES: WorkScheduleFrequency[] = [
  "daily",
  "weekly",
  "monthly",
  "legal_workday",
  "natural_workday",
  "legal_restday",
  "natural_restday",
];

export function isWorkScheduleFrequency(value: unknown): value is WorkScheduleFrequency {
  return typeof value === "string" && (WORK_SCHEDULE_FREQUENCIES as string[]).includes(value);
}

/** "HH:mm"，24 小时制，必须两位补零 */
export const WORK_SCHEDULE_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** 自动收集的间隔下限（分钟）：避免把 lark-cli 打满 */
export const WORK_MIN_INTERVAL_MINUTES = 15;

/**
 * 自动查询时段：开始时间包含、结束时间不包含；只支持同日（endTime > startTime）。
 * weekdays 只在 weekly 下有效（1-7，周一=1）；monthDays 只在 monthly 下有效（1-31）。
 */
export interface WorkSchedule {
  frequency: WorkScheduleFrequency;
  /** weekly：1-7（周一=1），可多选 */
  weekdays?: number[];
  /** monthly：1-31，可多选；短月按当月最后一天执行 */
  monthDays?: number[];
  startTime: string;
  endTime: string;
}

/** 默认 = 每天全天：与引入查询时段前的行为一致 */
export const DEFAULT_WORK_SCHEDULE: WorkSchedule = {
  frequency: "daily",
  startTime: "00:00",
  endTime: "23:59",
};

/** 时段校验的失败原因（写入时原样回给界面） */
export type WorkScheduleParseError =
  | "invalid_input"
  | "invalid_frequency"
  | "invalid_time"
  | "invalid_weekdays"
  | "invalid_month_days";

export type WorkScheduleParseResult =
  | { ok: true; value: WorkSchedule }
  | { ok: false; error: WorkScheduleParseError };

/** "HH:mm" → 当天的分钟数；格式非法返回 null */
export function scheduleMinutesOf(time: string): number | null {
  const matched = WORK_SCHEDULE_TIME_PATTERN.exec(typeof time === "string" ? time : "");
  if (!matched) {
    return null;
  }
  return Number(matched[1]) * 60 + Number(matched[2]);
}

/** 1-31 的整数集合；重复值去掉，非法返回 null */
function pickDayList(raw: unknown, max: number): number[] | null {
  if (!Array.isArray(raw) || !raw.length) {
    return null;
  }
  const values = new Set<number>();
  for (const entry of raw) {
    if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 1 || entry > max) {
      return null;
    }
    values.add(entry);
  }
  return [...values].sort((left, right) => left - right);
}

/**
 * 严格校验查询时段：非法值一律拒绝并回原因（写入路径用这个，不静默改配置）。
 * weekly 必须选至少一天，monthly 必须选至少一天；其余周期忽略这两项（结果里不带）。
 */
export function parseWorkSchedule(raw: unknown): WorkScheduleParseResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid_input" };
  }
  const record = raw as Record<string, unknown>;
  const frequency = record["frequency"];
  if (!isWorkScheduleFrequency(frequency)) {
    return { ok: false, error: "invalid_frequency" };
  }
  const startTime = typeof record["startTime"] === "string" ? record["startTime"].trim() : "";
  const endTime = typeof record["endTime"] === "string" ? record["endTime"].trim() : "";
  const startMinutes = scheduleMinutesOf(startTime);
  const endMinutes = scheduleMinutesOf(endTime);
  // 只支持同日时段：结束必须晚于开始，否则「一直在窗口内」或永远不触发
  if (startMinutes === null || endMinutes === null || endMinutes <= startMinutes) {
    return { ok: false, error: "invalid_time" };
  }
  const schedule: WorkSchedule = { frequency, startTime, endTime };
  if (frequency === "weekly") {
    const weekdays = pickDayList(record["weekdays"], 7);
    if (!weekdays) {
      return { ok: false, error: "invalid_weekdays" };
    }
    schedule.weekdays = weekdays;
  }
  if (frequency === "monthly") {
    const monthDays = pickDayList(record["monthDays"], 31);
    if (!monthDays) {
      return { ok: false, error: "invalid_month_days" };
    }
    schedule.monthDays = monthDays;
  }
  return { ok: true, value: schedule };
}

/** 宽松归一化（读配置用）：非法返回 null，由调用方回落到默认值 */
export function normalizeWorkSchedule(raw: unknown): WorkSchedule | null {
  const parsed = parseWorkSchedule(raw);
  return parsed.ok ? parsed.value : null;
}

/** 旧字段 accessDayPolicy → 查询周期（迁移用：all 就是默认的每天全天） */
export function frequencyFromDayPolicy(policy: WorkAccessDayPolicy): WorkScheduleFrequency {
  if (policy === "workday") {
    return "legal_workday";
  }
  if (policy === "restday") {
    return "legal_restday";
  }
  return "daily";
}

/**
 * 查询周期 → 旧字段 accessDayPolicy 的等价显示值。
 * 新配置以 schedule 为唯一真相：旧界面/手机端仍读 accessDayPolicy，这里只是派生展示值。
 */
export function dayPolicyFromFrequency(frequency: WorkScheduleFrequency): WorkAccessDayPolicy {
  if (frequency === "legal_workday") {
    return "workday";
  }
  if (frequency === "legal_restday") {
    return "restday";
  }
  return "all";
}

/* ---------------- 文档来源（设置里的「飞书文档地址」，可多条） ----------------
 * 每条来源独立配置间隔与启停；只读 `/docx/`、`/docs/`、`/wiki/` 正文。
 */

export const MAX_WORK_DOC_SOURCES = 10;
export const WORK_DOC_SOURCE_MAX_URL_LENGTH = 500;
export const WORK_DOC_SOURCE_MIN_INTERVAL_MINUTES = 15;

/** 旧名（文档来源曾统称「多链接来源」）：保留别名，界面与旧数据不必同步改名 */
export const MAX_WORK_LINK_SOURCES = MAX_WORK_DOC_SOURCES;
export const WORK_LINK_SOURCE_MAX_URL_LENGTH = WORK_DOC_SOURCE_MAX_URL_LENGTH;
export const WORK_LINK_SOURCE_MIN_INTERVAL_MINUTES = WORK_DOC_SOURCE_MIN_INTERVAL_MINUTES;

/** 单条文档来源；url 必须是 https（不抓任意网页，非飞书域名读取时明确报不支持） */
export interface WorkDocSource {
  id: string;
  url: string;
  label: string;
  intervalMinutes: number;
  enabled: boolean;
  /** 上次扫描完成时间；null 表示从未扫过（下次到期） */
  lastScannedAt: number | null;
}

/** 旧名别名：字段名从 sources 改成 docSources，类型名保持不变以免外部引用失效 */
export type WorkLinkSource = WorkDocSource;

/** URL 只接受 https 且长度受限；返回 null 表示不合法 */
export function normalizeWorkLinkUrl(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const url = value.trim();
  if (!url || url.length > WORK_DOC_SOURCE_MAX_URL_LENGTH) {
    return null;
  }
  // https + 非空主机名，且不含空白；`https://`、`https:///x` 这类空主机名要拒绝。
  // 刻意不用 URL 解析器：shared 的 tsconfig 不带 DOM lib，这里也不需要完整解析。
  return /^https:\/\/[^/\s?#]+(?:[/?#]\S*)?$/i.test(url) ? url : null;
}

/**
 * 飞书项目地址与文档地址共用同一套 URL 规则（单条、https、≤500）。
 * 刻意不校验域名：项目地址可能来自私有化部署，读取能力在读取时按域名判定。
 */
export const normalizeWorkProjectUrl = normalizeWorkLinkUrl;

/* ---------------- 飞书项目（Meegle）空间 ----------------
 * 读取工单的唯一依据是空间标识（`simple_name` 或 `project_key`），不是链接：
 * `meegle workitem query --project-key <key>` 需要一个明确的空间。
 */

/** 空间标识：simple_name（字母/数字/下划线/中划线，如 ips_project）或 project_key（24 位十六进制） */
export const WORK_PROJECT_KEY_MAX_LENGTH = 64;

/** 空间标识只接受这些字符；返回 null 表示不合法（空串、超长、含空格或引号都拒绝） */
export function normalizeWorkProjectKey(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const key = value.trim();
  if (!key || key.length > WORK_PROJECT_KEY_MAX_LENGTH) {
    return null;
  }
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : null;
}

/** 空间摘要：`meegle project search` 的一条结果，供设置里的项目选择器 */
export interface WorkProjectSummary {
  /** 空间展示名（中文名或英文名，由用户自己起） */
  name: string;
  /** project_key（`meegle url decode` 之外的另一种标识） */
  key: string;
  /** simple_name：URL 里的空间段，也是 --project-key 最常用的取值 */
  simpleName: string;
}

/**
 * 项目列表读取结果：
 * - ok：`projects` 可能为空数组（当前账号确实没有可访问空间）；
 * - 失败：`error` 是可识别原因码（meegle_cli_missing 等），绝不冒充「0 个空间」。
 */
export interface WorkProjectListResult {
  ok: boolean;
  projects: WorkProjectSummary[];
  error?: string;
  /** 人可读的可执行提示（安装 CLI / 登录），不含凭据 */
  hint?: string | null;
}

/**
 * 整理（材料 → 任务）用的模型覆盖：`null` 表示跟随全局默认补全模型。
 * 只存 id，密钥与 baseUrl 仍由供应商配置提供。
 */
export interface WorkExtractModelSelection {
  providerId: string;
  modelId: string;
}

/** 模型/供应商 id 的长度上限：超长一律视为非法，不落盘 */
export const WORK_EXTRACT_MODEL_MAX_LENGTH = 200;

/** 严格归一化：providerId 与 modelId 都必须是非空字符串且不超过上限，否则返回 null（跟随全局默认） */
export function normalizeWorkExtractModel(raw: unknown): WorkExtractModelSelection | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const providerId = typeof record["providerId"] === "string" ? record["providerId"].trim() : "";
  const modelId = typeof record["modelId"] === "string" ? record["modelId"].trim() : "";
  if (!providerId || !modelId) {
    return null;
  }
  if (
    providerId.length > WORK_EXTRACT_MODEL_MAX_LENGTH ||
    modelId.length > WORK_EXTRACT_MODEL_MAX_LENGTH
  ) {
    return null;
  }
  return { providerId, modelId };
}

/**
 * 「整理用模型」连通性自检结果：只回结论与目标标识，不含提示词与响应正文。
 * error 是原因码（invalid_input / timeout / http_<code> / unknown），不是上游原文。
 */
export interface WorkExtractModelCheckResult {
  ok: boolean;
  error?: string;
  /** 实际测试的供应商（覆盖时是覆盖值；未覆盖时是全局默认的供应商名） */
  provider: string;
  /** 实际测试的模型 id */
  model: string;
  /** HTTP 状态码（能判定时）；超时与 unknown 没有 */
  status?: number;
}

export interface WorkIntegrationSettings {
  /** 定时收集开关（与自动推进独立） */
  enabled: boolean;
  intervalMinutes: number;
  autoAdvance: boolean;
  /** 唯一已授权的工作目录；为空则一律不自动推进 */
  workspacePath: string | null;
  /** 单次收集最多生成多少条 */
  maxItemsPerRun: number;
  /** 单次回溯窗口（分钟），首次收集用 */
  lookbackMinutes: number;
  /**
   * 旧字段：只在匹配的日期自动收集。
   * 现在由 `schedule.frequency` 派生读写（保留是为了旧界面/手机端继续能显示），
   * 新配置请写 `schedule`。
   */
  accessDayPolicy: WorkAccessDayPolicy;
  /**
   * 自动查询时段：查询周期 + 起止时间。缺该字段的旧配置读出来是「每天 00:00–23:59」，
   * 即行为不变；经过 readWorkIntegrationSettings 后一定有值。
   */
  schedule?: WorkSchedule;
  /**
   * 飞书项目空间（simple_name / project_key）；null 表示未配置。
   * 这是读取的**唯一**主字段：配置后只读「当前负责 + 我参与」的需求、缺陷与任务；
   * 未配置时收集直接返回 `project_not_configured`，不回落到任何对话来源。
   */
  projectKey?: string | null;
  /** 空间展示名；只用于界面显示，读取时按 projectKey。未知为 null */
  projectName?: string | null;
  /**
   * 旧字段：手填的项目链接。保留仅为兼容旧配置读取，
   * 读取设置时会尝试用 `meegle url decode` 把它迁移成 projectKey；写回不再更新它。
   */
  projectUrl: string | null;
  /**
   * 飞书文档地址（最多 10 条）。
   * 旧配置里的 `sources` 读取时迁移到这里，写回时不再写 `sources`。
   */
  docSources: WorkDocSource[];
  /**
   * 整理（材料 → 任务）用的模型；null 表示跟随全局默认补全模型。
   * 读取时严格校验，缺字段/非法值一律落 null（不保留脏配置）。
   *
   * 类型上可选是为了兼容旧的整份字面量（与 projectKey / projectName 同因）：
   * 经过 readWorkIntegrationSettings 后一定是明确的 null 或对象，消费方仍按 `?? null` 处理。
   */
  extractModel?: WorkExtractModelSelection | null;
}

export const DEFAULT_WORK_INTEGRATION_SETTINGS: WorkIntegrationSettings = {
  enabled: false,
  intervalMinutes: 60,
  autoAdvance: false,
  workspacePath: null,
  maxItemsPerRun: 30,
  lookbackMinutes: 24 * 60,
  accessDayPolicy: "all",
  // 每天 00:00–23:59（全天）：与引入查询时段前的行为一致
  schedule: DEFAULT_WORK_SCHEDULE,
  projectKey: null,
  projectName: null,
  projectUrl: null,
  docSources: [],
  // 默认跟随全局默认补全模型（与引入该字段前一致）
  extractModel: null,
};

export interface WorkIntegrationCounts {
  today: number;
  week: number;
  pendingConfirm: number;
  todo: number;
  /**
   * 未处理（= 待确认 ∪ 待推进，即 unhandled 分组）的条数。
   * 可选是为了兼容旧界面构造的整份 counts 字面量；经 buildStatus 后一定有值。
   */
  unhandled?: number;
}

export interface WorkIntegrationStatus {
  auth: LarkAuthSnapshot;
  settings: WorkIntegrationSettings;
  lastRun: WorkCollectRun | null;
  counts: WorkIntegrationCounts;
  /** 正在收集中 */
  running: boolean;
  /**
   * 日期策略的受限说明（不是报错）：例如年度法定日期数据未覆盖当前年份时
   * 自动收集被暂停。为 null 表示没有受限原因。
   */
  dayPolicyNote: string | null;
  /**
   * 自动查询时段状态（界面显示「当前不在查询时段，下次 XX:XX」「正在补收」）：
   * - inWindow：当前是否在查询时段内（不在时段内不读飞书、不调模型）；
   * - nextWindowAt：下一次进入查询时段的开始时间戳；无法确定（法定数据未覆盖）为 null；
   * - note：受限说明（例如「法定日期数据未覆盖 2026 年」），没有则为 null；
   * - catchingUp：是否还有停查期间的积压没补收完（进度落后超过一段）。
   * 可选是为了兼容旧界面构造的整份状态字面量，经过 buildStatus 后一定有值。
   */
  schedule?: WorkIntegrationScheduleStatus;
  /** 已完成收集到的时间（按账号隔离）；null 表示还没有进度记录 */
  coveredUntil?: number | null;
}

/** 查询时段状态（WorkIntegrationStatus.schedule） */
export interface WorkIntegrationScheduleStatus {
  inWindow: boolean;
  nextWindowAt: number | null;
  note: string | null;
  catchingUp: boolean;
}

/* ---------------- 手机端只读视图 ----------------
 * 下面这些类型是给远程（APK）下发的白名单投影：不含授权目录、凭据、来源原文与设置原体。
 * 桌面侧 WorkItem 不直接透传，字段一一显式挑选。
 */

/** 手机端推进状态：会话结束不等于任务完成，`done` 只来自任务自身状态 */
export type RemoteWorkSessionState =
  | "created" // 会话已建，但没有可核验的运行证据
  | "running"
  | "waiting_approval"
  | "waiting_user"
  | "ended" // 本会话已结束（是否完成仍看任务状态）
  | "failed"
  | "unknown"; // 拿不到证据，不猜

/** 列表项：只够在手机上定位与判断状态 */
export interface RemoteWorkItemSummary {
  id: string;
  title: string;
  status: WorkItemStatus;
  ownerName: string | null;
  dueAt: number | null;
  projectHint: string | null;
  /** 最近一次收集时间（无独立 updatedAt 字段，取 last_seen_at） */
  updatedAt: number;
  hasSession: boolean;
  /** 上游（飞书项目工单）最近读到的状态名，已截断 40 字符；未核对或非项目来源为 null */
  upstreamStatus: string | null;
  /**
   * 上游是否仍在允许状态内：false = 已离开允许集合（已结束/已关闭等）；null = 未核对。
   * 上游结束**不代表**本地任务完成，完成仍由用户确认。
   */
  upstreamActive: boolean | null;
}

/** 来源摘要：已脱敏、截断到 200 字符，不含原文与链接参数 */
export interface RemoteWorkItemSource {
  kind: "chat" | "minutes";
  name: string;
  authorName: string | null;
  sentAt: number | null;
  excerpt: string;
}

/** 关联推进会话：读不到/不可见时整体为 null，不做新查询旁路 */
export interface RemoteWorkItemSession {
  sessionId: string;
  state: RemoteWorkSessionState;
  title: string | null;
  lastActivityAt: number | null;
  /** 状态补充说明（例如「状态未同步」），不用于判定是否完成 */
  note: string | null;
}

export interface RemoteWorkItemDetail {
  item: RemoteWorkItemSummary & {
    goal: string;
    /**
     * 已归一为原因码：上游停止推进统一为 `upstream_inactive`（状态名在 upstreamStatus），
     * 未知原因一律 run_failed。
     */
    blockedReason: string | null;
    sources: RemoteWorkItemSource[];
  };
  session: RemoteWorkItemSession | null;
}

/** 自动化概况：只给开关、是否有可用目录、是否在收集与最近一次结果原因码 */
export interface RemoteWorkAutoAdvance {
  autoAdvance: boolean;
  hasWorkspace: boolean;
  collecting: boolean;
  lastRun: { at: number; ok: boolean; itemsNew: number; error: string | null } | null;
  dayPolicyNote: string | null;
}

/** 列表响应：accountScope 用于手机换号清空缓存，不含 open_id */
export interface RemoteWorkFeed {
  accountScope: string;
  items: RemoteWorkItemSummary[];
  nextCursor: string | null;
  auto: RemoteWorkAutoAdvance;
}

export interface WorkCollectEvent {
  runId: string;
  phase: "started" | "fetching" | "extracting" | "saving" | "advancing" | "done" | "error";
  detail?: string;
  stats?: {
    minutes: number;
    messages: number;
    items: number;
  };
}

/* ---------------- 任务列表筛选（界面二级状态 Tab + 时间范围） ---------------- */

/**
 * 状态分组（界面 Tab）：
 * - all：全部；
 * - unhandled：未处理（待确认 ∪ 待推进；含 kind 为 null 的待分类项，它们本来就在这两类里）；
 * - todo：待推进（复用具体状态 todo，不新增库状态）；
 * - advancing：推进中（advancing / waiting_user / failed，不含待推进）；
 * - pending_confirm：待确认（含具体原因 confirmReason）；
 * - done：已完成。
 *
 * 保留 todo / pending_confirm 等老分组：手机端与旧界面仍按它们筛选。
 */
export type WorkItemStatusGroup =
  | "all"
  | "unhandled"
  | "todo"
  | "advancing"
  | "pending_confirm"
  | "done";

/** 界面 Tab 顺序：未处理（默认）→ 推进中 → 已完成；其余老分组排在后面只为兼容 */
export const WORK_ITEM_STATUS_GROUPS: WorkItemStatusGroup[] = [
  "unhandled",
  "advancing",
  "done",
  "all",
  "todo",
  "pending_confirm",
];

/** 「unhandled」分组包含的具体状态（两者都在等用户/等待办，尚未进入推进） */
export const WORK_ITEM_UNHANDLED_STATUSES: WorkItemStatus[] = ["todo", "pending_confirm"];

/** 「advancing」分组包含的具体状态（待推进另立分组，不再混入） */
export const WORK_ITEM_ADVANCING_STATUSES: WorkItemStatus[] = [
  "advancing",
  "waiting_user",
  "failed",
];

export function isWorkItemStatusGroup(value: unknown): value is WorkItemStatusGroup {
  return typeof value === "string" && (WORK_ITEM_STATUS_GROUPS as string[]).includes(value);
}

/** 分类筛选：unclassified = 历史数据（kind 为 null） */
export type WorkItemKindFilter = WorkItemKind | "unclassified";

/** 项目工单分类筛选：unclassified = 历史无法识别类型的数据 */
export type ProjectWorkItemKindFilter = ProjectWorkItemKind | "unclassified";

/** 时间筛选口径：工期/计划日期（默认）、飞书更新时间、首次收集时间 */
export type WorkItemDateField = "schedule" | "upstreamUpdated" | "collected";

export const WORK_ITEM_DATE_FIELDS: WorkItemDateField[] = [
  "schedule",
  "upstreamUpdated",
  "collected",
];

export function isWorkItemDateField(value: unknown): value is WorkItemDateField {
  return typeof value === "string" && (WORK_ITEM_DATE_FIELDS as string[]).includes(value);
}

/**
 * 独立时间口径筛选：本地自然日区间 [from, toExclusive)。
 * schedule 看工期/计划日期区间是否与筛选区间相交（单日里程碑按单日处理）；缺失日期在选定范围时不匹配。
 */
export interface WorkItemDateRange {
  field: WorkItemDateField;
  from?: number;
  toExclusive?: number;
}

export interface WorkItemFilter {
  /** 兼容旧调用：具体状态；也接受状态分组（Tab） */
  status?: WorkItemStatus | WorkItemStatusGroup;
  /** 旧分类字段筛选（保留兼容） */
  kind?: WorkItemKindFilter;
  /** 飞书项目结构化类型（需求/缺陷/任务/待确认） */
  projectKind?: ProjectWorkItemKindFilter;
  /** 旧时间筛选：按「截止时间优先、无截止时间用首次采集时间」 */
  from?: number;
  to?: number;
  /** 新时间筛选：明确口径，不与旧 from/to 混用 */
  dateRange?: WorkItemDateRange;
  limit?: number;
  /** 是否排除未确认负责人的任务（默认仅统计和展示与我相关的已确认任务） */
  excludeOwnerUnknown?: boolean;
}

/** 删除结果：幂等（已删除也返回 ok）；他人任务返回 ok:false */
export interface WorkItemDeleteResult {
  ok: boolean;
}

/* ---------------- 飞书集成记忆（项目 / 别名 / 目录 / 版本） ----------------
 * 只在本机保存、按飞书账号隔离；不随设置云同步，也不发给任何外部服务。
 * 记忆只用于「选目录」与「版本上下文提示」，不自动切分支、不改 git。
 */

export const MAX_WORK_MEMORY_ENTRIES = 50;

export interface WorkIntegrationMemoryEntry {
  id: string;
  /** 规范项目名（alias 命中用的主名） */
  projectName: string;
  aliases: string[];
  /** 必须是已存在的目录；只允许落在授权目录（settings.workspacePath）之内 */
  workspacePath: string;
  /** 当前开发版本（只作为上下文提示，不自动切分支） */
  currentVersion: string | null;
  enabled: boolean;
}

/** 保存入参（id 为空时新建） */
export interface WorkIntegrationMemoryInput {
  id?: string;
  projectName: string;
  aliases?: string[];
  workspacePath: string;
  currentVersion?: string | null;
  enabled?: boolean;
}

/** 保存/删除结果：invalid_path = 目录不存在；not_authorized = 不在授权目录内 */
export type WorkMemorySaveResult =
  | { ok: true; entry: WorkIntegrationMemoryEntry }
  | { ok: false; error: "invalid_input" | "invalid_path" | "limit" };

/* ---------------- 手机端写操作（完成 / 分类 / 删除 / 记忆） ----------------
 * 目录一律用 token 表示：桌面按当前授权根目录枚举生成，手机既不传也不收绝对路径。
 */

/**
 * 目录 token 形态：16 位小写十六进制（目录路径的 sha256 前缀）。
 * 手机只能把桌面下发过的 token 原样回传；绝对路径、盘符、`~` 一律按非法请求拒绝。
 */
export const WORK_DIR_TOKEN_PATTERN = /^[0-9a-f]{16}$/;

/** 手机端可选目录：label 只含相对授权根目录的片段，绝不含用户名或盘符 */
export interface RemoteWorkMemoryDirectory {
  token: string;
  /** 相对授权根目录的路径片段；根目录本身为空字符串 */
  label: string;
  children?: RemoteWorkMemoryDirectory[];
}

/** 记忆条目：不含 workspacePath，只给 token 与相对标签；目录不在授权范围时为 null */
export interface RemoteWorkMemoryEntry {
  id: string;
  projectName: string;
  aliases: string[];
  currentVersion: string | null;
  enabled: boolean;
  dirToken: string | null;
  dirLabel: string | null;
}

export interface RemoteWorkMemoryList {
  entries: RemoteWorkMemoryEntry[];
  /** 授权根目录本身（label 为空）+ 一级/二级子目录 */
  roots: RemoteWorkMemoryDirectory[];
}

/** 手机端保存记忆：目录只能回传 token */
export interface RemoteWorkMemorySaveInput {
  id?: string;
  projectName: string;
  aliases?: string[];
  currentVersion?: string | null;
  enabled?: boolean;
  dirToken: string;
}

/** 桌面完整列表分页请求/结果（服务端过滤后再分页） */
export interface WorkItemPageQuery {
  cursor?: string;
  limit?: number;
  status?: WorkItemStatusGroup;
  projectKind?: ProjectWorkItemKindFilter;
  dateRange?: WorkItemDateRange;
}

export type WorkItemPageResult =
  | { ok: true; items: WorkItem[]; nextCursor: string | null }
  | { ok: false; reason: "invalid_cursor" };

/** 推进时已有会话的处理方式：resume=沿用已有会话（默认），new=新开会话 */
export type WorkAdvanceSessionStrategy = "resume" | "new";

/** 保存结果：dir_not_allowed = token 未知 / 已失效 / 落在授权根目录之外 */
export type RemoteWorkMemorySaveResult =
  | { ok: true; entry: RemoteWorkMemoryEntry }
  | { ok: false; error: "invalid_input" | "invalid_path" | "limit" | "dir_not_allowed" };

/* ---------------- 自动仓库记忆（仓库事实 + 仓库—工单关联） ----------------
 * 自动发现已授权工作根内的 Git 仓库，记录分支 / HEAD / 标签与最近提交时间，
 * 并把明确关联的工单挂到仓库上。只在本机保存、按账号隔离；不自动切分支、不改 git。
 */

/** 仓库扫描状态：limited / cancelled / failed 时不能把未出现的仓库当作已移除 */
export type WorkRepositoryScanState = "complete" | "limited" | "cancelled" | "failed";

/** 一个已发现的仓库事实（轻量只读 Git 查询，不做文件哈希快照） */
export interface WorkRepositorySummary {
  id: string;
  /** 规范化真实路径（只通过桌面 IPC 下发，remote 投影不下发） */
  path: string;
  /** 相对授权根目录的展示名（根目录为 "."） */
  relativePath: string;
  name: string;
  branch: string | null;
  head: string | null;
  /** 精确 tag（git describe --tags --exact-match），没有为 null */
  tag: string | null;
  /** 最近一次提交时间 */
  lastCommitAt: number | null;
  firstScannedAt: number;
  lastScannedAt: number;
  available: boolean;
  /** 用户忽略（不再自动关联） */
  ignored: boolean;
  /** 最近一次扫描是否完整覆盖；false 时界面提示结果可能过期 */
  scanComplete: boolean;
  scanNote: string | null;
}

/** 仓库关联的工单（版本与排期实时取自工单最新值，不重复存一份事实） */
export interface WorkRepositoryItemLink {
  repositoryId: string;
  itemId: string;
  title: string;
  status: WorkItemStatus;
  projectKind: ProjectWorkItemKind | null;
  planVersion: string | null;
  planStartAt: number | null;
  planEndAt: number | null;
  /** 关联依据：workspace=用户为工单选择的目录；memory=手工项目/别名唯一命中；history=历史执行目录 */
  basis: "workspace" | "memory" | "history" | "manual";
  enabled: boolean;
  linkedAt: number;
  confirmedAt: number;
}

/** 自动仓库记忆整体视图 */
export interface WorkRepositoryMemory {
  repositories: WorkRepositorySummary[];
  links: WorkRepositoryItemLink[];
  scan: {
    state: WorkRepositoryScanState;
    scannedAt: number | null;
    note: string | null;
  };
}

/** 仓库关联纠正/忽略参数（只操作当前账号自己的数据） */
export interface WorkRepositoryUpdateInput {
  repositoryId: string;
  ignored?: boolean;
  /** 手动把工单关联到仓库 / 取消关联 */
  itemId?: string;
  linked?: boolean;
}
