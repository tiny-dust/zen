import type { LocalFrameworkId } from "./agent-framework";
import type { ScheduledTaskSchedule } from "./scheduler";

/**
 * 持续任务契约（对齐 nomi 的任务体系，落地范围见各字段注释）。
 * 与旧「计划任务」的关系：`ScheduledTask` 继续原样可读可运行，任务页把它作为
 * `legacy` 分组呈现；本类型只描述新的普通任务 / 自动化。
 */
export type TaskStatus =
  | "idle"
  | "queued"
  | "running"
  | "waiting_user"
  | "needs_reconcile"
  | "awaiting_accept"
  | "done"
  | "failed"
  | "cancelled"
  | "expired";

/** 看板/列表的进度分档：待开始 / 进行中 / 待处理 / 已结束 */
export type TaskStage = "todo" | "in_progress" | "needs_you" | "done";

export type TaskPriority = "urgent" | "high" | "medium" | "low";
export type TaskCategory = "coding" | "review" | "research" | "writing" | "monitor" | "chore";
/** 执行者可用能力：只读 / 联网 / 写文件 / 跑命令（对外动作不提供，见审计说明） */
export type TaskToolClass = "read" | "web" | "file_write" | "shell";

/**
 * 触发器：
 * - manual：只在点「立即运行」时跑
 * - schedule：复用计划任务的调度表达（recurrence / once / ... 同一套到期算法）
 * - event：应用内事件（目前只有 `app.run.finished`：任意会话的一轮 agent 跑完）
 */
export type TaskTrigger =
  | { kind: "manual" }
  | { kind: "schedule"; schedule: ScheduledTaskSchedule }
  | { kind: "event"; source: TaskEventSource; filter?: string; cooldownMs?: number };

export type TaskEventSource = "app.run.finished";

/** 持续任务只允许本地执行。旧记录缺失框架时沿用 Vela 内置路径。 */
export interface TaskRunSelection {
  framework: LocalFrameworkId;
  providerId?: string;
  model?: string | null;
}

export type TaskExecutor =
  | { kind: "notify"; text: string }
  | (Partial<TaskRunSelection> & {
      kind: "agent";
      tools: TaskToolClass[];
      /** 完成标准，注入提示词并显示在详情 */
      doneWhen?: string;
    });

/** 授权：等级由能力推出（0 通知 / 1 只读 / 2 本机写入 / 3 可跑命令），到期或撤销后不再执行 */
export interface TaskGrant {
  level: 0 | 1 | 2 | 3;
  /** 允许读写的目录（空 = 无文件权限） */
  paths: string[];
  grantedAt: number;
  expiresAt?: number;
  revokedAt?: number;
}

export interface TaskWait {
  kind: "approval" | "input" | "grant";
  requestId?: string;
  detail?: string;
  /** 决定之后回到哪个状态 */
  resumeTo: "running" | "queued" | "idle";
}

export interface TaskError {
  code: string;
  message: string;
}

export interface TaskUsage {
  inputTokens: number;
  outputTokens: number;
  /** 计入 inputTokens 的缓存命中部分，缺报时为未知。 */
  cachedInputTokens?: number;
  /** 至少收到一次有效上报。旧记录缺失此字段，不能把零值解释为免费。 */
  reported?: boolean;
}

/**
 * 执行计划：由某次规划 attempt 产出，用户批准后才允许执行/验收。
 * `fingerprint` 是产出时的任务契约指纹（标题/目标/能力/模型/完成标准/依赖/验收/授权）：
 * 契约一变，旧计划（含已批准的）即失效。`gen` 只约束「未批准」的计划：
 * 代次变化（重启恢复、取消、重做）后未批准的计划作废，已批准的不会因重启/重试失效。
 */
export interface TaskPlan {
  /** 产出计划的执行 id */
  attemptId: string;
  markdown: string;
  /** 用户批准时刻；空 = 未批准 */
  approvedAt?: number;
  gen: number;
  /** 契约指纹（旧数据没有该字段，按失效处理） */
  fingerprint?: string;
}

/** 计划门禁缺口的可读原因（执行/验收/退回时拒绝用） */
export type TaskPlanGateReason = "plan_missing" | "plan_stale" | "plan_not_approved";

/** 批准被拒绝的可读原因 */
export type TaskPlanApproveError = "plan_missing" | "stale" | "not_pending";

/**
 * 计划状态（tasks:plan-state 只读查询）：前端据此展示「不需要 / 生成中 / 待批准 / 已批准 / 失效」，
 * 不自己从 task.plan 推断。
 */
export interface TaskPlanState {
  /** 该任务是否必须先在有效批准下执行 */
  needPlan: boolean;
  status: "not_required" | "none" | "generating" | "pending" | "approved" | "stale";
  /** 产出计划的执行 id（生成中时为当前规划 attempt） */
  attemptId?: string;
  markdown?: string;
  approvedAt?: number;
  /** 当前契约指纹：前端可用来判断展示的计划是否对应最新契约 */
  contractFingerprint: string;
  /** 需要计划但当前不能执行时的原因 */
  blockedReason?: TaskPlanGateReason;
}

/** 一次执行（attempt）：任务的每次运行都留一条 */
export interface TaskAttempt {
  id: string;
  taskId: string;
  gen: number;
  cause:
    | "manual"
    | "schedule"
    | "event"
    | "retry"
    | "resume"
    | "followup"
    | "redo"
    /** 规划 attempt：只读产出计划，不建 worktree、不执行写入 */
    | "plan";
  status: "running" | "waiting_user" | "awaiting_accept" | "succeeded" | "failed" | "cancelled" | "interrupted" | "rejected";
  startedAt: number;
  endedAt?: number;
  usage: TaskUsage;
  /** 启动时冻结的本地执行配置，历史尝试及通知没有此字段。 */
  selection?: TaskRunSelection;
  /** 本次执行复用的会话（Zen 每次执行落在独立会话里，可从侧栏回看完整过程） */
  sessionId?: string;
  result?: { summary: string };
  error?: TaskError;
}

/** 事件日志：状态流转与对外动作的追加记录 */
export interface TaskJournalEntry {
  seq: number;
  taskId: string;
  at: number;
  /** transition = 状态变化；note = 说明；run = 执行 */
  type: "transition" | "note" | "run";
  from?: TaskStatus;
  to?: TaskStatus;
  summary?: string;
  attemptId?: string;
}

/** 队列信息：运行时实时计算，不落盘 */
export interface TaskQueueInfo {
  reason: "slot" | "retry";
  position: number;
  retryAt?: number;
  activeCount: number;
  maxConcurrent: number;
}

export interface Task {
  id: string;
  title: string;
  goal: string;
  /** 从对话派生的任务记住来源会话 */
  originConversationId?: string;
  /** 前置任务：全部 done 才允许启动；被取消/删除都算未满足 */
  dependsOn?: string[];
  trigger: TaskTrigger;
  executor: TaskExecutor;
  grant: TaskGrant;
  budget: { maxRetries: number };
  /** 做完怎么算收下：auto = 直接完成；user = 等你验收 */
  acceptance: "auto" | "user";
  priority?: TaskPriority;
  category?: TaskCategory;
  /** 本次执行计划（产出后需用户批准）；重做时清空 */
  plan?: TaskPlan;
  /**
   * 任务锚会话：任务首次执行时创建，之后的重试 / 继续修改 / 重启恢复都复用它，
   * 它同时也是任务 worktree 的归属会话；重做会换新锚会话（旧 worktree 保留）。
   */
  anchorSessionId?: string;
  status: TaskStatus;
  enabled: boolean;
  gen: number;
  retryCount: number;
  consecutiveFailures: number;
  wait?: TaskWait;
  nextRunAt?: number;
  lastError?: TaskError;
  lastAttemptId?: string;
  lastRunAt?: number;
  lastRunStatus?: "succeeded" | "failed" | "cancelled";
  endedAt?: number;
  archivedAt?: number;
  ackedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface TaskInput {
  title: string;
  goal: string;
  /** 从对话派生的任务记住来源会话：运行时继承它的工作区（项目区任务会建 worktree） */
  originConversationId?: string;
  trigger: TaskTrigger;
  executor: TaskExecutor;
  acceptance?: "auto" | "user";
  priority?: TaskPriority;
  category?: TaskCategory;
  budget?: { maxRetries?: number };
  /** 前置任务：全部 done 才允许启动 */
  dependsOn?: string[];
  /** 授权由渲染层按所选能力/目录/期限推导，主进程再逐项校验 */
  grant: Omit<TaskGrant, "grantedAt">;
}

export interface TaskListResult {
  tasks: Task[];
  queue: Record<string, TaskQueueInfo>;
}

/** 任务实时事件（tasks:event）：页面据此刷新与追加执行流 */
export type TaskStreamEvent =
  | { type: "changed"; taskId: string }
  | { type: "run"; taskId: string; attemptId: string; phase: "started" | "finished" | "error"; summary?: string };

/** 已完成/已取消的任务多久后自动归档 */
export const TASK_AUTO_ARCHIVE_MS = 24 * 3600_000;
/** 同刻并发执行上限 */
export const TASK_MAX_CONCURRENT = 2;
