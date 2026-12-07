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

/** 进待确认的具体原因（收集流程写入；旧数据为 null） */
export type WorkItemConfirmReason = "owner_unknown" | "intent_unclear" | "kind_unclear";

export function isWorkItemConfirmReason(value: unknown): value is WorkItemConfirmReason {
  return value === "owner_unknown" || value === "intent_unclear" || value === "kind_unclear";
}

export interface WorkItemSource {
  id: string;
  /**
   * chat / minutes：对话与纪要摘录；
   * link：来源是一篇文档（url 是文档地址，excerpt 是正文开头），推进时据此回读原文；
   * project：来源是飞书项目的一张工单（excerpt 是状态/类型/关联关系，url 是工单链接），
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
  firstSeenAt: number;
  lastSeenAt: number;
  sources: WorkItemSource[];
}

/** 收集来源；顺序即界面展示顺序 */
export type WorkSourceId = "group_mention" | "dm" | "meeting_minutes" | "feishu_project";

export const WORK_SOURCE_IDS: WorkSourceId[] = [
  "group_mention",
  "dm",
  "meeting_minutes",
  "feishu_project",
];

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
  /** 只在匹配的日期自动收集；旧配置缺该字段时为 all */
  accessDayPolicy: WorkAccessDayPolicy;
  /**
   * 飞书项目空间（simple_name / project_key）；null 表示未配置。
   * 这是读取需求/缺陷的主字段：配置后按「当前负责 + 我参与、未关闭/未完成」读取。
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
}

export const DEFAULT_WORK_INTEGRATION_SETTINGS: WorkIntegrationSettings = {
  enabled: false,
  intervalMinutes: 60,
  autoAdvance: false,
  workspacePath: null,
  maxItemsPerRun: 30,
  lookbackMinutes: 24 * 60,
  accessDayPolicy: "all",
  projectKey: null,
  projectName: null,
  projectUrl: null,
  docSources: [],
};

export interface WorkIntegrationCounts {
  today: number;
  week: number;
  pendingConfirm: number;
  todo: number;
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
    /** 已归一为原因码；未知原因一律 run_failed */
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
 * - todo：待推进（复用具体状态 todo，不新增库状态）；
 * - advancing：推进中（advancing / waiting_user / failed，不含待推进）；
 * - pending_confirm：待确认（含具体原因 confirmReason）；
 * - done：已完成。
 */
export type WorkItemStatusGroup = "all" | "todo" | "advancing" | "pending_confirm" | "done";

export const WORK_ITEM_STATUS_GROUPS: WorkItemStatusGroup[] = [
  "all",
  "todo",
  "advancing",
  "pending_confirm",
  "done",
];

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

export interface WorkItemFilter {
  /** 兼容旧调用：具体状态；也接受状态分组（Tab） */
  status?: WorkItemStatus | WorkItemStatusGroup;
  kind?: WorkItemKindFilter;
  /** 按「截止时间优先、无截止时间用首次采集时间」筛选 */
  from?: number;
  to?: number;
  limit?: number;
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

/** 保存结果：dir_not_allowed = token 未知 / 已失效 / 落在授权根目录之外 */
export type RemoteWorkMemorySaveResult =
  | { ok: true; entry: RemoteWorkMemoryEntry }
  | { ok: false; error: "invalid_input" | "invalid_path" | "limit" | "dir_not_allowed" };
