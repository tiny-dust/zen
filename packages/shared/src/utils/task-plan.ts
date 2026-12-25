import type {
  Task,
  TaskAttempt,
  TaskExecutor,
  TaskGrant,
  TaskPlanApproveError,
  TaskPlanGateReason,
  TaskPlanState,
} from "../types";

/**
 * 「先规划、批准后执行」的共享判定（纯函数，主进程与渲染层共用）。
 *
 * 判定口径：
 * - 通知类任务、只读 agent（工具只有 read/web 且授权等级 ≤ 1）不需要计划；
 * - 写型能力（file_write / shell）或授权等级 ≥ 2 必须先在有效批准下执行；
 * - 有效性由任务契约指纹 + （未批准时的）代次共同决定：契约一变旧计划失效，
 *   已批准的计划不因重启 / 重试的代次变化失效。
 */

const WRITE_TOOLS = ["file_write", "shell"] as const;

/** 该执行者是否必须「先规划、批准后执行」 */
export function taskNeedsPlan(
  executor: TaskExecutor,
  grant: Pick<TaskGrant, "level">,
): boolean {
  if (executor.kind !== "agent") {
    return false;
  }
  if (WRITE_TOOLS.some((tool) => executor.tools.includes(tool))) {
    return true;
  }
  return grant.level >= 2;
}

/** FNV-1a 32 位：只用契约文本做稳定短指纹，跨进程/跨端一致，不依赖 node:crypto */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * 任务契约指纹：标题 / 目标 / 能力 / 框架与模型 / 完成标准 / 依赖 / 验收方式 / 授权等级与目录。
 * 其中数组按字典序排序，避免顺序差异造成无意义的失效。
 */
export function taskContractFingerprint(
  task: Pick<Task, "title" | "goal" | "executor" | "grant" | "dependsOn" | "acceptance">,
): string {
  const executor = task.executor;
  const parts =
    executor.kind === "agent"
      ? [
          "kind:agent",
          `tools:${[...executor.tools].sort().join(",")}`,
          `model:${executor.model ?? ""}`,
          `doneWhen:${(executor.doneWhen ?? "").trim()}`,
        ]
      : ["kind:notify"];
  // 未选择模型供应商的旧内置任务保留原指纹；显式变更运行框架或供应商须重新批准。
  if (executor.kind === "agent" && (executor.providerId || (executor.framework && executor.framework !== "vela"))) {
    parts.push(`runner:${JSON.stringify([executor.framework ?? "vela", executor.providerId])}`);
  }
  parts.push(
    `title:${task.title.trim()}`,
    `goal:${task.goal.trim()}`,
    `acceptance:${task.acceptance}`,
    `grant:${task.grant.level}:${[...task.grant.paths].sort().join("|")}`,
    `dependsOn:${[...(task.dependsOn ?? [])].sort().join(",")}`,
  );
  return fnv1a(parts.join("\n"));
}

/** 产出计划的执行已中断 / 取消：计划随之失效 */
export function planAttemptDead(plan: Task["plan"], attempt: TaskAttempt | null): boolean {
  if (!plan || !attempt || attempt.id !== plan.attemptId) {
    return false;
  }
  return attempt.status === "interrupted" || attempt.status === "cancelled";
}

function planMatchesContract(task: Task, plan: NonNullable<Task["plan"]>): boolean {
  return plan.fingerprint === taskContractFingerprint(task);
}

/** 计划仍在有效期内（可展示、可批准）：契约匹配、产出执行没死、未批准的计划必须属于当前代次 */
export function planIsLive(task: Task, attempt: TaskAttempt | null): boolean {
  const plan = task.plan;
  if (!plan || !plan.markdown.trim()) {
    return false;
  }
  if (!planMatchesContract(task, plan) || planAttemptDead(plan, attempt)) {
    return false;
  }
  return plan.approvedAt !== undefined || plan.gen === task.gen;
}

/** 有待批准的计划：有效但还没批准（渲染层展示「待批准」与状态机门禁同源） */
export function isPlanPending(task: Task, attempt: TaskAttempt | null): boolean {
  return planIsLive(task, attempt) && task.plan?.approvedAt === undefined;
}

/** 能否批准：有效计划、产出执行没死、属于当前 attempt、任务确实在等批准 */
export function canApprovePlan(task: Task, attempt: TaskAttempt | null): boolean {
  return planApprovalBlocker(task, attempt, undefined) === null;
}

/**
 * 批准前的校验：不满足时返回可读原因，满足返回 null。
 * `expectedAttemptId` 是前端看到的计划 attempt，用来拒绝「用户点了旧卡片」的迟到批准。
 */
export function planApprovalBlocker(
  task: Task,
  attempt: TaskAttempt | null,
  expectedAttemptId?: string,
): TaskPlanApproveError | null {
  const plan = task.plan;
  if (!plan || !plan.markdown.trim()) {
    return "plan_missing";
  }
  if (!planMatchesContract(task, plan)) {
    return "stale";
  }
  if (expectedAttemptId !== undefined && expectedAttemptId !== plan.attemptId) {
    return "stale";
  }
  if (planAttemptDead(plan, attempt)) {
    return "stale";
  }
  // 已批准：重复批准幂等成功（此时 lastAttemptId 已经是执行 attempt，不再校验归属）
  if (plan.approvedAt !== undefined) {
    return null;
  }
  if (plan.gen !== task.gen) {
    return "stale";
  }
  if (!task.lastAttemptId || plan.attemptId !== task.lastAttemptId) {
    return "stale";
  }
  if (task.status !== "waiting_user" || task.wait?.kind !== "approval") {
    return "not_pending";
  }
  return null;
}

/**
 * 执行门禁：需要计划的任务必须有「契约指纹匹配且已批准」的计划，否则返回原因。
 * 只读/通知类任务永远放行。
 */
export function planGateReason(
  task: Task,
  attempt: TaskAttempt | null,
): TaskPlanGateReason | null {
  if (!taskNeedsPlan(task.executor, task.grant)) {
    return null;
  }
  const plan = task.plan;
  if (!plan || !plan.markdown.trim()) {
    return "plan_missing";
  }
  if (!planMatchesContract(task, plan) || planAttemptDead(plan, attempt)) {
    return "plan_stale";
  }
  if (plan.approvedAt === undefined) {
    return plan.gen === task.gen ? "plan_not_approved" : "plan_stale";
  }
  return null;
}

/** 写型任务是否还需要跑一次规划 attempt（没有有效批准） */
export function planRunRequired(task: Task): boolean {
  if (!taskNeedsPlan(task.executor, task.grant)) {
    return false;
  }
  const plan = task.plan;
  return !(
    plan &&
    plan.markdown.trim() &&
    planMatchesContract(task, plan) &&
    plan.approvedAt !== undefined
  );
}

/** 计划状态（tasks:plan-state）：前端只读这个结果，不自己推断 */
export function taskPlanState(task: Task, attempt: TaskAttempt | null): TaskPlanState {
  const needPlan = taskNeedsPlan(task.executor, task.grant);
  const contractFingerprint = taskContractFingerprint(task);
  const plan = task.plan;
  const blockedReason = planGateReason(task, attempt) ?? undefined;

  if (!needPlan) {
    return {
      needPlan,
      status: "not_required",
      attemptId: plan?.attemptId,
      markdown: plan?.markdown,
      approvedAt: plan?.approvedAt,
      contractFingerprint,
    };
  }
  if (task.status === "running" && attempt?.status === "running" && attempt.cause === "plan") {
    return {
      needPlan,
      status: "generating",
      attemptId: attempt.id,
      contractFingerprint,
      blockedReason: "plan_missing",
    };
  }
  if (!plan || !plan.markdown.trim()) {
    return { needPlan, status: "none", contractFingerprint, blockedReason };
  }
  const live = planIsLive(task, attempt);
  if (!live) {
    return {
      needPlan,
      status: "stale",
      attemptId: plan.attemptId,
      markdown: plan.markdown,
      approvedAt: plan.approvedAt,
      contractFingerprint,
      blockedReason,
    };
  }
  return {
    needPlan,
    status: plan.approvedAt === undefined ? "pending" : "approved",
    attemptId: plan.attemptId,
    markdown: plan.markdown,
    approvedAt: plan.approvedAt,
    contractFingerprint,
    blockedReason,
  };
}
