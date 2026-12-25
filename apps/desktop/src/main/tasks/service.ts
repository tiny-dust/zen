import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { Notification } from "electron";

import { dependencyCycle, isGrantBlocked, isLocalAgentFramework, isLocalFrameworkId, isValidSchedule, taskContractFingerprint } from "@vela/shared";

import { cancelAgentPreparation, isAgentPreparing } from "../agent-preparation";
import { runAgentRequest } from "../agent-runner";
import { getDb } from "../model-db-connection";
import { createSessionWorktree } from "../session-worktree";
import { createSession, getSession, getWorkspace, renameSession, setSessionMode, setSessionModel, setSessionRuntimeCli } from "../workspace-db";

import { TaskStore } from "./store";
import { TaskRuntime, setActiveTaskRuntime } from "./runtime";

import type { TaskExecutorAdapter, TaskExecutorResult } from "./runtime";
import type { AgentSessionHandle as AgentSession } from "../agent-process-types";
import type {
  AgentDoneReason,
  Task,
  TaskAttempt,
  TaskCategory,
  TaskEventSource,
  TaskExecutor,
  TaskGrant,
  TaskInput,
  TaskJournalEntry,
  TaskListResult,
  TaskPlanState,
  TaskPriority,
  TaskQueueInfo,
  TaskToolClass,
  TaskTrigger,
  TaskUsage,
} from "@vela/shared";

/**
 * 持续任务服务：对外编排（校验入参 → 建任务 → 运行时的命令）+ 执行适配器
 * （agent 走 runAgentRequest 与专属会话，notify 只弹系统通知）+ IPC 用的查询。
 * 状态与队列规则全在 tasks/runtime.ts / @vela/shared 的 task-machine.ts。
 */

/** 默认重试次数（对齐 nomi 的 DefaultMaxRetries） */
const DEFAULT_MAX_RETRIES = 5;
/** 摘要最长保留字符数 */
const RESULT_SUMMARY_LIMIT = 400;

const PRIORITIES: TaskPriority[] = ["urgent", "high", "medium", "low"];
const CATEGORIES: TaskCategory[] = ["coding", "review", "research", "writing", "monitor", "chore"];
const TOOL_CLASSES: TaskToolClass[] = ["read", "web", "file_write", "shell"];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

let store: TaskStore | null = null;
let runtime: TaskRuntime | null = null;

// ---------- 入参校验（IPC 收 unknown，先校验再落库） ----------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimText(value: unknown): string | null {
  return typeof value === "string" ? value.trim() : null;
}

function optionalNumber(value: unknown): number | undefined | null {
  if (value === undefined || value === null) {
    return undefined;
  }
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeTrigger(value: unknown): { value: TaskTrigger } | { error: string } {
  if (!isRecord(value)) {
    return { error: "invalid task trigger" };
  }
  if (value.kind === "manual") {
    return { value: { kind: "manual" } };
  }
  if (value.kind === "schedule") {
    if (!isValidSchedule(value.schedule)) {
      return { error: "invalid task schedule" };
    }
    return { value: { kind: "schedule", schedule: value.schedule } };
  }
  if (value.kind === "event") {
    if (value.source !== "app.run.finished") {
      return { error: "unsupported task event source" };
    }
    const cooldown = optionalNumber(value.cooldownMs);
    if (cooldown === null || (cooldown !== undefined && cooldown < 0)) {
      return { error: "invalid event cooldown" };
    }
    const filter = value.filter === undefined ? undefined : trimText(value.filter) ?? undefined;
    return {
      value: { kind: "event", source: value.source, filter, cooldownMs: cooldown },
    };
  }
  return { error: "invalid task trigger" };
}

function normalizeExecutor(value: unknown): { value: TaskExecutor } | { error: string } {
  if (!isRecord(value)) {
    return { error: "invalid task executor" };
  }
  if (value.runtimeCli !== undefined || value.connectionId !== undefined ||
      (value.framework !== undefined && !isLocalFrameworkId(value.framework))) {
    return { error: "unsupported task framework" };
  }
  if (value.kind === "notify") {
    if (value.framework !== undefined || value.providerId !== undefined || value.model != null) {
      return { error: "notification tasks cannot select a framework or model" };
    }
    const text = trimText(value.text);
    if (!text) {
      return { error: "notify text is required" };
    }
    return { value: { kind: "notify", text } };
  }
  if (value.kind !== "agent") {
    return { error: "invalid task executor" };
  }
  if (!Array.isArray(value.tools)) {
    return { error: "invalid executor tools" };
  }
  const tools: TaskToolClass[] = [];
  for (const item of value.tools) {
    if (!TOOL_CLASSES.includes(item as TaskToolClass)) {
      return { error: "invalid executor tools" };
    }
    if (!tools.includes(item as TaskToolClass)) {
      tools.push(item as TaskToolClass);
    }
  }
  const model = value.model == null ? undefined : trimText(value.model);
  const providerId = value.providerId === undefined ? undefined : trimText(value.providerId);
  if (model === null || model === "" || providerId === null || providerId === "") {
    return { error: "invalid executor model" };
  }
  // 旧版创建的 Vela 任务没有 providerId；独立框架不允许隐式读取下次启动时的全局选择。
  const localFramework = isLocalAgentFramework(value.framework);
  if ((providerId || localFramework) && (!providerId || !model)) {
    return { error: "task framework requires an explicit provider and model" };
  }
  if (localFramework && tools.includes("shell")) {
    return { error: "当前框架的后台任务无法隔离终端命令，请移除终端权限" };
  }
  const doneWhen = value.doneWhen === undefined ? undefined : trimText(value.doneWhen) ?? undefined;
  return { value: { kind: "agent", tools, framework: value.framework, providerId, model: model ?? null, doneWhen } };
}

/** 授权等级必须与能力自洽由调用方用 requiredGrantLevel 校验 */
function requiredGrantLevel(executor: TaskExecutor): 0 | 1 | 2 | 3 {
  if (executor.kind === "notify") {
    return 0;
  }
  if (executor.tools.includes("shell")) {
    return 3;
  }
  if (executor.tools.includes("file_write")) {
    return 2;
  }
  return 1;
}

function normalizeGrant(value: unknown): { value: Omit<TaskGrant, "grantedAt"> } | { error: string } {
  if (!isRecord(value)) {
    return { error: "invalid task grant" };
  }
  const level = value.level;
  if (typeof level !== "number" || !Number.isInteger(level) || level < 0 || level > 3) {
    return { error: "invalid grant level" };
  }
  if (!Array.isArray(value.paths)) {
    return { error: "invalid grant paths" };
  }
  const paths: string[] = [];
  for (const item of value.paths) {
    const path = trimText(item);
    if (!path || !isAbsolute(path)) {
      return { error: "grant path must be an existing absolute path" };
    }
    try {
      const resolved = realpathSync(path);
      if (!statSync(resolved).isDirectory()) return { error: "grant path must be a directory" };
      if (!paths.includes(resolved)) paths.push(resolved);
    } catch {
      return { error: "grant path must be an existing absolute path" };
    }
  }
  const expiresAt = optionalNumber(value.expiresAt);
  const revokedAt = optionalNumber(value.revokedAt);
  if (expiresAt === null || revokedAt === null) {
    return { error: "invalid grant expiry" };
  }
  return {
    value: {
      level: level as 0 | 1 | 2 | 3,
      paths,
      expiresAt,
      revokedAt,
    },
  };
}

/**
 * 前置任务：去重后保留顺序。指向不存在的任务不算入参错误——依赖被删除时按「未满足」处理，
 * 用户可以在依赖补齐后再启动。
 */
function normalizeDependsOn(
  value: unknown,
): { value?: string[] } | { error: string } {
  if (value === undefined || value === null) {
    return { value: undefined };
  }
  if (!Array.isArray(value)) {
    return { error: "invalid task dependencies" };
  }
  const ids: string[] = [];
  for (const item of value) {
    const id = trimText(item);
    if (!id) {
      return { error: "invalid task dependencies" };
    }
    if (!ids.includes(id)) {
      ids.push(id);
    }
  }
  return { value: ids.length ? ids : undefined };
}

/** 校验并规整创建/编辑入参（编辑时调用方先把当前值合并进来） */
export function validateTaskInput(input: unknown): { value: TaskInput } | { error: string } {
  if (!isRecord(input)) {
    return { error: "invalid task input" };
  }
  const title = trimText(input.title);
  if (!title) {
    return { error: "task title is required" };
  }
  const goal = trimText(input.goal);
  if (!goal) {
    return { error: "task goal is required" };
  }
  const trigger = normalizeTrigger(input.trigger);
  if ("error" in trigger) {
    return trigger;
  }
  const executor = normalizeExecutor(input.executor);
  if ("error" in executor) {
    return executor;
  }
  const grant = normalizeGrant(input.grant);
  if ("error" in grant) {
    return grant;
  }
  if (grant.value.level < requiredGrantLevel(executor.value)) {
    return { error: "grant level is too low for executor tools" };
  }
  if (input.acceptance !== undefined && input.acceptance !== "auto" && input.acceptance !== "user") {
    return { error: "invalid acceptance mode" };
  }
  if (input.priority !== undefined && !PRIORITIES.includes(input.priority as TaskPriority)) {
    return { error: "invalid task priority" };
  }
  if (input.category !== undefined && !CATEGORIES.includes(input.category as TaskCategory)) {
    return { error: "invalid task category" };
  }
  const dependsOn = normalizeDependsOn(input.dependsOn);
  if ("error" in dependsOn) {
    return dependsOn;
  }
  // 从对话派生的任务继承来源会话的工作区；项目工作区的任务才会建 worktree
  const originConversationId =
    input.originConversationId === undefined || input.originConversationId === null
      ? undefined
      : trimText(input.originConversationId);
  if (originConversationId === null) {
    return { error: "invalid origin conversation" };
  }
  if (originConversationId !== undefined && !getSession(originConversationId)) {
    return { error: "origin conversation not found" };
  }
  let maxRetries = DEFAULT_MAX_RETRIES;
  if (input.budget !== undefined) {
    const budget = input.budget;
    if (!isRecord(budget) || budget.maxRetries === undefined || Object.keys(budget).some((key) => key !== "maxRetries")) {
      return { error: "invalid task budget" };
    }
    if (
      typeof budget.maxRetries !== "number" ||
      !Number.isInteger(budget.maxRetries) ||
      budget.maxRetries < 0 ||
      budget.maxRetries > 10
    ) {
      return { error: "invalid task budget" };
    }
    maxRetries = budget.maxRetries;
  }
  return {
    value: {
      title,
      goal,
      trigger: trigger.value,
      executor: executor.value,
      acceptance: (input.acceptance as "auto" | "user" | undefined) ?? "auto",
      priority: input.priority as TaskPriority | undefined,
      category: input.category as TaskCategory | undefined,
      budget: { maxRetries },
      dependsOn: dependsOn.value,
      originConversationId,
      grant: grant.value,
    },
  };
}

// ---------- 执行适配器 ----------

/** 系统通知：不支持/失败静默降级（同旧计划任务） */
function showNotification(title: string, body: string): void {
  try {
    if (!Notification.isSupported()) {
      return;
    }
    new Notification({ title, body }).show();
  } catch {
    // 通知失败不影响任务本身
  }
}

/** 提示词展示与实际下发的 taskScope 一致，授权仍由工具层执行。 */
function buildTaskPrompt(task: Task, tools: TaskToolClass[], paths: string[], note?: string): string {
  const lines = [task.goal.trim()];
  if (task.executor.kind === "agent") {
    const doneWhen = task.executor.doneWhen?.trim();
    if (doneWhen) {
      lines.push(`完成标准：${doneWhen}`);
    }
    if (paths.length > 0 && tools.some((tool) => tool !== "web")) {
      lines.push(`已授权目录：${paths.join("、")}`);
    } else {
      lines.push("未授权文件目录，不要访问本地文件。");
    }
    if (!paths.length || !tools.includes("shell")) {
      lines.push("不要执行 shell 命令。");
    }
    if (!paths.length || !tools.includes("file_write")) {
      lines.push("不要写文件。");
    }
  }
  // 执行段带上已批准的计划；规划段自身还没有批准计划，不会命中。
  // 契约变更后旧批准已失效：指纹不匹配就不再注入，避免用旧计划指导新契约的执行。
  const approvedPlan =
    task.plan?.approvedAt !== undefined && task.plan.fingerprint === taskContractFingerprint(task)
      ? task.plan.markdown.trim()
      : "";
  if (approvedPlan) {
    lines.push(`已批准的执行计划：\n${approvedPlan}`);
  }
  const extra = note?.trim();
  if (extra) {
    lines.push(`补充要求：${extra}`);
  }
  return lines.join("\n\n");
}

/** 会话里最后一条助手消息的正文（计划正文用全文，摘要再截断） */
function lastAssistantContent(sessionId: string): string {
  const record = getSession(sessionId);
  if (!record) {
    return "";
  }
  const last = [...record.messages].reverse().find((item) => item.role === "assistant");
  return last?.content?.trim() ?? "";
}

/** 会话里最后一条助手消息作为结果摘要 */
function sessionSummary(sessionId: string): string {
  const content = lastAssistantContent(sessionId);
  if (!content) {
    return "";
  }
  return content.length > RESULT_SUMMARY_LIMIT
    ? `${content.slice(0, RESULT_SUMMARY_LIMIT)}…`
    : content;
}

function containsDirectory(parent: string, child: string): boolean {
  const suffix = relative(parent, child);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
}

/** 只把原授权与项目相交的目录映射到工作树，不能让任务回写源仓库或通过符号链接扩权。 */
function taskPaths(paths: string[], project: string | null, worktree?: string): string[] {
  if (!paths.length || !project) return paths;
  const root = realpathSync(project);
  const target = worktree ? realpathSync(worktree) : root;
  return [...new Set(paths.map((path) => {
    if (containsDirectory(path, root)) return target;
    if (!containsDirectory(root, path)) throw new Error("授权目录不在任务项目中");
    const mapped = join(target, relative(root, path));
    if (realpathSync(mapped) !== mapped || !statSync(mapped).isDirectory()) {
      throw new Error("任务工作树中的授权目录无效");
    }
    return mapped;
  }))];
}

function createTaskExecutor(sessions: Map<string, AgentSession>): TaskExecutorAdapter {
  const waiting = new Map<string, () => void>();
  return {
    async run(task, handle) {
      // 任务可能来自旧数据库或其他版本，重启与重试均需重新核对，不把未知框架转成内置执行。
      const checked = normalizeExecutor(task.executor);
      if ("error" in checked) {
        return { ok: false, error: { code: "config_changed", message: "任务执行框架或模型配置不可用" } };
      }
      const executor = checked.value;
      if (executor.kind === "notify") {
        showNotification(task.title, executor.text);
        return { ok: true, summary: executor.text };
      }
      const grant = normalizeGrant(task.grant);
      if ("error" in grant || grant.value.level < requiredGrantLevel(executor) ||
          task.grant.paths.some((path, index) => path !== grant.value.paths[index])) {
        return { ok: false, error: { code: "grant_denied", message: "任务工具权限或目录已失效" } };
      }
      const origin = task.originConversationId ? getSession(task.originConversationId) : undefined;
      if (task.originConversationId && !origin) {
        return { ok: false, error: { code: "config_changed", message: "任务来源会话已不可用" } };
      }
      const workspaceId = origin?.session.workspaceId ?? "common";
      const workspacePath = getWorkspace(workspaceId)?.path ?? null;
      if (workspaceId !== "common" && !workspacePath) {
        return { ok: false, error: { code: "config_changed", message: "任务工作区已不可用" } };
      }
      // 锚会话：首次执行建一次并立刻落库；重试 / 继续修改 / 重启恢复都复用它，
      // 任务 worktree 也挂在这个会话下，重做时状态机会清掉它换新的。
      let sessionId = task.anchorSessionId;
      if (sessionId) {
        const anchor = getSession(sessionId)?.session;
        if (!anchor || anchor.archived || (anchor.workspaceId ?? "common") !== workspaceId) {
          return { ok: false, error: { code: "config_changed", message: "原任务会话不可用或工作区已变更，请重做任务" } };
        }
      }
      if (!sessionId) {
        const session = createSession(workspaceId, undefined, "automation");
        sessionId = session.id;
        handle.setAnchorSession(sessionId);
        renameSession(sessionId, `任务 · ${task.title}`);
      }
      // 规划段：只读产出计划，不建 worktree、不写文件；执行段才创建/复用 worktree
      const planning = handle.cause === "plan";
      let worktree: string | undefined;
      if (!planning && workspacePath) {
        try {
          worktree = (await createSessionWorktree(sessionId)).path;
        } catch (error) {
          return {
            ok: false,
            error: { code: "worktree_failed", message: `无法创建任务工作树：${errorMessage(error)}` },
          };
        }
      }
      if (!handle.isCurrent()) return { ok: false, error: { code: "cancelled", message: "任务已停止" } };
      if (isGrantBlocked(task.grant, Date.now())) {
        return { ok: false, error: { code: "grant_expired", message: "任务授权已过期或撤销" } };
      }
      if (task.anchorSessionId && (isAgentPreparing(sessionId) || sessions.get(sessionId)?.getRunState().runActive)) {
        return { ok: false, error: { code: "session_busy", message: "任务会话仍在运行" } };
      }
      const tools = executor.tools.filter((tool) => !planning || tool === "read" || tool === "web");
      let paths: string[];
      try {
        paths = taskPaths(grant.value.paths, workspacePath, worktree);
      } catch (error) {
        return { ok: false, error: { code: "grant_denied", message: errorMessage(error) } };
      }
      // Opening the task transcript in chat should show the executor that actually ran.
      if (executor.framework) setSessionRuntimeCli(sessionId, null, executor.framework);
      if (executor.providerId && executor.model) setSessionModel(sessionId, executor.providerId, executor.model);
      setSessionMode(sessionId, planning ? "plan" : "interactive");
      handle.setSession(sessionId);
      const usage: TaskUsage = { inputTokens: 0, outputTokens: 0, reported: false };
      let planText = "";
      let reason: AgentDoneReason | undefined;
      let failure: string | undefined;
      let wake!: () => void;
      const settled = new Promise<void>((resolve) => { wake = resolve; });
      waiting.set(sessionId, wake);
      try {
        const result = await runAgentRequest(
          {
            sessionId,
            workspaceId,
            // main 侧按 workspaceId 解析实际目录（有 worktree 时自动切目录），该字段仅对齐渲染层口径
            workspaceRoot: workspacePath ?? "",
            framework: executor.framework ?? "vela",
            providerId: executor.providerId,
            model: executor.model ?? undefined,
            taskScope: { tools, paths },
            background: true,
            autoPlan: false,
            userMessage: buildTaskPrompt(task, tools, paths, handle.note),
            history: [],
          },
          {
            sessions,
            send: (event) => {
              if (!handle.isCurrent()) return;
              if (event.type === "done" && event.sessionId === sessionId && !event.phase) {
                reason = event.reason;
                wake();
              }
              if (event.type === "error") failure = event.message;
              if (event.type === "usage") {
                if (![event.inputTokens, event.outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)) return;
                const cached = event.cachedInputTokens;
                // 只要任一步未上报缓存命中量，整次的缓存合计就未知。
                usage.cachedInputTokens = cached !== undefined && Number.isSafeInteger(cached) &&
                  cached >= 0 && cached <= event.inputTokens && (!usage.reported || usage.cachedInputTokens !== undefined)
                  ? (usage.cachedInputTokens ?? 0) + cached : undefined;
                usage.inputTokens += event.inputTokens;
                usage.outputTokens += event.outputTokens;
                usage.reported = true;
                handle.recordUsage(usage);
              }
              // 规划段的模型正文就是计划原文（只收 delta，不含工具/推理文本）
              if (planning && event.type === "delta") {
                planText += event.text;
              }
            },
          },
        );
        // Agent 可以在暂停/等待审批时提前返回，只有真正结束才交付。
        if (result.ok && !reason && sessions.get(sessionId)?.getRunState().runActive) await settled;
        if (!result.ok || (reason && reason !== "stop")) {
          const cancelled = reason === "cancelled" || result.code === "preparation_cancelled" ||
            result.code === "preparation_superseded";
          return {
            ok: false,
            error: {
              code: cancelled ? "cancelled" : result.code ?? (planning ? "plan_failed" : "agent_failed"),
              message: result.error ?? failure ?? (planning ? "agent plan failed" : "agent run failed"),
            },
            usage,
          };
        }
        if (planning) {
          // 模型没给 delta 时回落到落库的最后一条助手消息（不截断，计划要完整）
          const markdown = planText.trim() || lastAssistantContent(sessionId);
          return { ok: true, plan: markdown, summary: markdown, usage };
        }
        return { ok: true, summary: sessionSummary(sessionId), usage };
      } finally {
        if (waiting.get(sessionId) === wake) waiting.delete(sessionId);
        // 规划段结束把会话切回 interactive，避免执行段/用户查看还停在只读计划模式
        if (planning && handle.isCurrent()) {
          setSessionMode(sessionId, "interactive");
        }
      }
    },
    stop(task, sessionId) {
      if (!sessionId) {
        return;
      }
      waiting.get(sessionId)?.();
      if (!cancelAgentPreparation(sessionId)) void sessions.get(sessionId)?.cancel().catch(() => undefined);
    },
  };
}

function notifyOutcome(task: Task, outcome: TaskExecutorResult): void {
  if (task.executor.kind === "notify") {
    return; // notify 任务执行即通知，不再重复
  }
  showNotification(
    outcome.ok ? `任务完成 · ${task.title}` : `任务失败 · ${task.title}`,
    outcome.ok ? outcome.summary ?? "" : outcome.error?.message ?? "agent run failed",
  );
}

// ---------- 生命周期 ----------

export function startTasksService(
  broadcast: (channel: string, payload: unknown) => void,
  sessions: Map<string, AgentSession>,
): void {
  if (runtime) {
    return;
  }
  store = new TaskStore(getDb());
  runtime = new TaskRuntime({
    store,
    executor: createTaskExecutor(sessions),
    broadcast,
    notify: notifyOutcome,
  });
  setActiveTaskRuntime(runtime);
  runtime.start();
}

export function shutdownTasks(): void {
  runtime?.shutdown();
  setActiveTaskRuntime(null);
  runtime = null;
  store = null;
}

function requireRuntime(): TaskRuntime {
  if (!runtime) {
    throw new Error("tasks service is not running");
  }
  return runtime;
}

// ---------- 对外命令 ----------

export function listTasks(): TaskListResult {
  return requireRuntime().list();
}

export function getTaskDetail(
  id: string,
): { task: Task; attempts: TaskAttempt[]; queue?: TaskQueueInfo } | null {
  return requireRuntime().get(id);
}

export function taskJournal(id: string): TaskJournalEntry[] {
  return requireRuntime().journal(id);
}

export function createTask(input: unknown): Task | { error: string } {
  const parsed = validateTaskInput(input);
  if ("error" in parsed) {
    return parsed;
  }
  const now = Date.now();
  const task: Task = {
    id: randomUUID(),
    title: parsed.value.title,
    goal: parsed.value.goal,
    originConversationId: parsed.value.originConversationId,
    trigger: parsed.value.trigger,
    executor: parsed.value.executor,
    acceptance: parsed.value.acceptance ?? "auto",
    priority: parsed.value.priority,
    category: parsed.value.category,
    dependsOn: parsed.value.dependsOn,
    grant: { ...parsed.value.grant, grantedAt: now },
    budget: { maxRetries: parsed.value.budget?.maxRetries ?? DEFAULT_MAX_RETRIES },
    status: "idle",
    enabled: true,
    gen: 0,
    retryCount: 0,
    consecutiveFailures: 0,
    createdAt: now,
    updatedAt: now,
  };
  return requireRuntime().create(task);
}

export function updateTask(patch: unknown): Task | { error: string } | null {
  if (!isRecord(patch) || typeof patch.id !== "string" || !patch.id) {
    return { error: "invalid task patch" };
  }
  const current = requireRuntime().get(patch.id)?.task;
  if (!current) {
    return null;
  }
  // 排队中（含重试退避）或运行中的任务继续使用原契约。撤销授权是例外，先终止原执行。
  if (current.status === "running" || current.status === "queued") {
    // 撤销不新增任何权限，即便授权目录被移走也必须允许立即停止。
    const revokedAt = isRecord(patch.grant) ? optionalNumber(patch.grant.revokedAt) : undefined;
    if (revokedAt == null) {
      return { error: "请先停止任务再修改执行配置" };
    }
    const stopped = requireRuntime().cancel(current.id);
    if (!stopped) return { error: "无法停止原任务" };
    return requireRuntime().update({
      ...stopped, grant: { ...stopped.grant, revokedAt }, updatedAt: Date.now(),
    });
  }
  const merged = {
    title: patch.title ?? current.title,
    goal: patch.goal ?? current.goal,
    originConversationId:
      "originConversationId" in patch ? patch.originConversationId : current.originConversationId,
    trigger: patch.trigger ?? current.trigger,
    executor: patch.executor ?? current.executor,
    acceptance: patch.acceptance ?? current.acceptance,
    priority: "priority" in patch ? patch.priority : current.priority,
    category: "category" in patch ? patch.category : current.category,
    budget: patch.budget ?? current.budget,
    dependsOn: "dependsOn" in patch ? patch.dependsOn : current.dependsOn,
    grant: patch.grant ?? current.grant,
  };
  const parsed = validateTaskInput(merged);
  if ("error" in parsed) {
    return parsed;
  }
  // 编辑时才知道自己的 id：自引用与间接环在这里拦下（启动时运行时还会再查一次）
  const dependsOn = parsed.value.dependsOn;
  if (dependsOn?.length) {
    const nodes = listTasks().tasks.map((item) =>
      item.id === current.id ? { ...item, dependsOn } : item,
    );
    const cycle = dependencyCycle(current.id, (id) => nodes.find((item) => item.id === id));
    if (cycle) {
      return { error: `依赖成环：${cycle.join(" → ")}` };
    }
  }
  const next: Task = {
    ...current,
    title: parsed.value.title,
    goal: parsed.value.goal,
    originConversationId: parsed.value.originConversationId,
    trigger: parsed.value.trigger,
    executor: parsed.value.executor,
    acceptance: parsed.value.acceptance ?? current.acceptance,
    priority: parsed.value.priority,
    category: parsed.value.category,
    budget: { maxRetries: parsed.value.budget?.maxRetries ?? current.budget.maxRetries },
    dependsOn,
    // 授权被替换时重新计时；否则保留原授权（含撤销/到期时刻）
    grant: patch.grant ? { ...parsed.value.grant, grantedAt: Date.now() } : current.grant,
    updatedAt: Date.now(),
  };
  // 模型历史、SDK 检查点及工作树均隶属原来的执行会话。下一次换框架或来源必须新建锚会话。
  const old = current.executor;
  const updated = next.executor;
  const moved = current.originConversationId !== next.originConversationId;
  if (moved || old.kind !== updated.kind ||
      (old.kind === "agent" && updated.kind === "agent" &&
        ((old.framework ?? "vela") !== (updated.framework ?? "vela") ||
          old.providerId !== updated.providerId || old.model !== updated.model))) {
    next.anchorSessionId = undefined;
    if (moved) next.plan = undefined;
    if (next.status === "waiting_user" || next.status === "awaiting_accept") {
      next.status = "idle";
      next.wait = undefined;
    }
  }
  return requireRuntime().update(next);
}

export function runTaskNow(id: string): { ok: boolean; error?: string } {
  return requireRuntime().runNow(id);
}

export function pauseTask(id: string): Task | null {
  return requireRuntime().pause(id);
}

export function resumeTask(id: string): Task | null {
  return requireRuntime().resume(id);
}

export function cancelTask(id: string): Task | null {
  return requireRuntime().cancel(id);
}

export function acceptTask(id: string): Task | null {
  return requireRuntime().accept(id);
}

/**
 * 批准当前计划：未批准前不能开始执行、不能验收。
 * `expectedAttemptId` 是前端看到的计划 attempt，迟到/过期的批准按 stale 拒绝。
 */
export function approveTaskPlan(
  id: string,
  expectedAttemptId?: string,
): Task | { error: string } | null {
  return requireRuntime().approvePlan(
    id,
    typeof expectedAttemptId === "string" && expectedAttemptId ? expectedAttemptId : undefined,
  );
}

/** 计划状态（生成中 / 待批准 / 已批准 / 失效）：前端只读这个结果 */
export function getTaskPlanState(id: string): TaskPlanState | null {
  return requireRuntime().planState(id);
}

/** 重做：结束态重新排队，换新代次与新锚会话（旧 worktree 保留） */
export function redoTask(id: string): Task | null {
  return requireRuntime().redo(id);
}

export function rejectTask(id: string, feedback: string): Task | null {
  return requireRuntime().reject(id, typeof feedback === "string" ? feedback : "");
}

export function archiveTask(id: string): Task | null {
  return requireRuntime().archive(id);
}

export function unarchiveTask(id: string): Task | null {
  return requireRuntime().unarchive(id);
}

export function ackTask(id: string): Task | null {
  return requireRuntime().ack(id);
}

/** 等补充信息时回答：approve 只在 wait.kind === "input" 时有意义（值被忽略） */
export function decideTask(id: string, input?: string): Task | null {
  return requireRuntime().decide(id, typeof input === "string" ? input : undefined);
}

export function removeTask(id: string): boolean {
  return requireRuntime().remove(id);
}

/** 事件源只用于测试与将来的扩展入口 */
export function fireTaskEvent(source: TaskEventSource): void {
  requireRuntime().fireEvent(source);
}
