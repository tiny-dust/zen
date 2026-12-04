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
}

export const DEFAULT_WORK_INTEGRATION_SETTINGS: WorkIntegrationSettings = {
  enabled: false,
  intervalMinutes: 60,
  autoAdvance: false,
  workspacePath: null,
  maxItemsPerRun: 30,
  lookbackMinutes: 24 * 60,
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
