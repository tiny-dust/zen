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
  pending_confirm: ["todo", "pending_confirm"],
  todo: ["advancing", "pending_confirm", "done"],
  advancing: ["waiting_user", "done", "failed", "todo"],
  waiting_user: ["advancing", "done", "failed"],
  failed: ["todo", "advancing", "pending_confirm"],
  done: ["todo"],
};

export function canTransitionWorkItem(from: WorkItemStatus, to: WorkItemStatus): boolean {
  return from === to || (TRANSITIONS[from]?.includes(to) ?? false);
}

export interface WorkItemSource {
  id: string;
  kind: "chat" | "minutes";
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

/**
 * 单个来源在本批的结局：
 * - ok：真的查了（count 可能是 0）
 * - skipped：没查（缺已授权 scope / 能力未验证），reason 给出原因码
 * - denied：查了但被拒（权限或资源不可见），reason 是错误码
 * - failed：查了但没查成（超时 / CLI 失败 / 未知错误），不是权限问题
 */
export interface WorkSourceStatus {
  id: WorkSourceId;
  status: "ok" | "skipped" | "denied" | "failed";
  count: number;
  reason: string | null;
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
}

export const DEFAULT_WORK_INTEGRATION_SETTINGS: WorkIntegrationSettings = {
  enabled: false,
  intervalMinutes: 60,
  autoAdvance: false,
  workspacePath: null,
  maxItemsPerRun: 30,
  lookbackMinutes: 24 * 60,
  accessDayPolicy: "all",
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
