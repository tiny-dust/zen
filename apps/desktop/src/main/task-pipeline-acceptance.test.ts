import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentSession } from "@vela/agent-core";
import type { Task, TaskAttempt, TaskPlanState } from "@vela/shared";

/**
 * 任务流水线独立验收（本批语义：写型任务先规划、批准后执行）。
 *
 * 与开发自测的区别：
 * - 一律从生产入口触发（service 的 createTask / runTaskNow / approveTaskPlan / updateTask /
 *   shutdown+start），不直接写库造计划或 attempt；
 * - worktree 走真实 `session-worktree.ts` + 真实 git，用 `git worktree list --porcelain` 断言，
 *   不相信 mock 返回值；
 * - 只替换付费 CLI 执行器（runAgentRequest）与 electron/workspace 上下文。
 */

type HangMode = "none" | "plan" | "exec";

const state = vi.hoisted(() => ({
  db: null as Database.Database | null,
  projectPath: "",
  plainPath: "",
  worktreesRoot: "",
  sessions: new Map<string, { id: string; workspaceId: string | null }>(),
  workspaces: new Map<string, { id: string; path: string; name: string }>(),
  sessionModes: [] as Array<{ sessionId: string; mode: string }>,
  seq: 0,
  runs: [] as Array<{
    sessionId: string;
    prompt: string;
    phase: HangMode;
    promptHasApprovedPlan: boolean;
  }>,
  planText: "# 计划\n1. 先读 README\n2. 再改代码",
  hang: "none" as HangMode,
  releases: [] as Array<() => void>,
  failOnce: 0,
  notifications: [] as Array<{ title?: string; body?: string }>,
}));

vi.mock("electron", () => ({
  Notification: class {
    static isSupported() {
      return true;
    }
    constructor(private readonly options: { title?: string; body?: string }) {}
    show() {
      state.notifications.push(this.options);
    }
  },
}));

vi.mock("./model-db-connection", () => ({ getDb: () => state.db }));

vi.mock("./workspace-db", () => ({
  createSession: (workspaceId: string | null) => {
    state.seq += 1;
    const session = { id: `session-${state.seq}`, workspaceId };
    state.sessions.set(session.id, session);
    return session;
  },
  getSession: (id: string) => {
    const session = state.sessions.get(id);
    return session
      ? { session, messages: [{ role: "assistant", content: "干完了" }] }
      : undefined;
  },
  hasSession: (id: string) => state.sessions.has(id),
  getWorkspace: (id: string) => state.workspaces.get(id),
  renameSession: () => undefined,
  // 规划段必须把会话切到只读 plan 模式：这里记录真实调用，作为「只规划」的证据
  setSessionRuntimeCli: vi.fn(),
  setSessionModel: vi.fn(),
  setSessionMode: (sessionId: string, mode: string) => {
    state.sessionModes.push({ sessionId, mode });
  },
}));

vi.mock("./zen-dir", () => ({ zenWorktreesRoot: () => state.worktreesRoot }));

vi.mock("./agent-runner", () => ({
  runAgentRequest: async (request: Record<string, unknown>, options: unknown) => {
    const prompt = String(request.userMessage ?? "");
    const sessionId = String(request.sessionId);
    // 阶段以生产代码刚刚设置过的会话模式为准（规划段 = plan 只读），
    // 不用提示词猜：这样断言的是产品行为，而不是 mock 自己的推断。
    const mode = state.sessionModes.filter((item) => item.sessionId === sessionId).at(-1)?.mode;
    const phase: HangMode = mode === "plan" ? "plan" : "exec";
    const promptHasApprovedPlan = prompt.includes("已批准的执行计划");
    state.runs.push({ sessionId, prompt, phase, promptHasApprovedPlan });
    const send = (options as { send?: (event: unknown) => void }).send;
    send?.({ type: "usage", sessionId, inputTokens: 1, outputTokens: 2 });
    if (state.hang === phase) {
      await new Promise<void>((resolve) => state.releases.push(resolve));
    }
    if (state.failOnce > 0) {
      state.failOnce -= 1;
      return { ok: false, error: "上游抖动" };
    }
    if (phase === "plan") {
      send?.({ type: "delta", sessionId: request.sessionId, text: state.planText });
    }
    return { ok: true };
  },
}));

import {
  acceptTask,
  approveTaskPlan,
  createTask,
  getTaskDetail,
  getTaskPlanState,
  rejectTask,
  runTaskNow,
  shutdownTasks,
  startTasksService,
  updateTask,
} from "./tasks/service";

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function create(overrides: Record<string, unknown> = {}): Task {
  const created = createTask({
    title: "验收任务",
    goal: "把 README 里的说明补全",
    originConversationId: "origin",
    trigger: { kind: "manual" },
    executor: { kind: "agent", tools: ["read"], model: null },
    grant: { level: 1, paths: [] },
    ...overrides,
  });
  if ("error" in created) {
    throw new Error(`createTask failed: ${created.error}`);
  }
  return created;
}

/** 写型任务：带 file_write 或授权等级 ≥ 2 必须先规划 */
function writeTask(overrides: Record<string, unknown> = {}): Task {
  return create({
    title: "写文件的任务",
    executor: { kind: "agent", tools: ["read", "file_write"], model: null },
    grant: { level: 2, paths: [] },
    ...overrides,
  });
}

function detail(id: string): { task: Task; attempts: TaskAttempt[] } {
  const found = getTaskDetail(id);
  if (!found) {
    throw new Error(`task ${id} not found`);
  }
  return { task: found.task, attempts: found.attempts };
}

function planStateOf(id: string): TaskPlanState {
  const planState = getTaskPlanState(id);
  if (!planState) {
    throw new Error(`plan state ${id} not found`);
  }
  return planState;
}

function countCause(id: string, cause: TaskAttempt["cause"]): number {
  return detail(id).attempts.filter((attempt) => attempt.cause === cause).length;
}

function worktreePaths(repo = state.projectPath): string[] {
  return runGit(repo, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

function worktreeCount(): number {
  return worktreePaths().length;
}

/** Zen 落库的会话工作树条数（与 git 视角互相印证） */
function worktreeRows(): number {
  const row = state.db!.prepare("SELECT COUNT(*) AS n FROM session_worktrees").get() as { n: number };
  return row.n;
}

function repoStatus(): string {
  return runGit(state.projectPath, "status", "--porcelain", "--untracked-files=all");
}

async function flush(): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    await Promise.resolve();
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`waitFor timeout: ${predicate.toString()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    await flush();
  }
}

function releaseAll(): void {
  const pending = state.releases.splice(0);
  for (const release of pending) {
    release();
  }
}

let tempRoot = "";
let db: Database.Database;

beforeEach(() => {
  tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "zen-task-plan-acceptance-")));
  state.projectPath = join(tempRoot, "project");
  state.plainPath = join(tempRoot, "not-a-repo");
  state.worktreesRoot = join(tempRoot, "worktrees");
  mkdirSync(state.projectPath);
  mkdirSync(state.plainPath);
  runGit(state.projectPath, "init", "-q");
  writeFileSync(join(state.projectPath, "readme.txt"), "original\n");
  runGit(state.projectPath, "add", "readme.txt");
  runGit(
    state.projectPath,
    "-c",
    "user.name=Zen Acceptance",
    "-c",
    "user.email=zen@test.local",
    "commit",
    "-qm",
    "initial",
  );

  db = new Database(":memory:");
  db.exec(`CREATE TABLE session_worktrees (
    session_id TEXT PRIMARY KEY,
    project_path TEXT NOT NULL,
    repo_path TEXT NOT NULL,
    worktree_path TEXT NOT NULL UNIQUE,
    branch TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  state.db = db;
  state.sessions = new Map([
    ["origin", { id: "origin", workspaceId: "project" }],
    ["origin-plain", { id: "origin-plain", workspaceId: "plain" }],
  ]);
  state.workspaces = new Map([
    ["project", { id: "project", path: state.projectPath, name: "项目" }],
    ["plain", { id: "plain", path: state.plainPath, name: "非仓库" }],
  ]);
  state.seq = 0;
  state.sessionModes = [];
  state.runs = [];
  state.planText = "# 计划\n1. 先读 README\n2. 再改代码";
  state.hang = "none";
  state.releases = [];
  state.failOnce = 0;
  state.notifications = [];
  startTasksService(() => undefined, new Map<string, AgentSession>());
});

afterEach(async () => {
  // 收尾：先放开挂起的执行，避免真实 git worktree 的异步收尾撞上已关闭的连接
  state.hang = "none";
  releaseAll();
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('running', 'queued')")
      .get() as { n: number };
    if (row.n === 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    await flush();
  }
  await new Promise((resolve) => setTimeout(resolve, 120));
  await flush();
  shutdownTasks();
  state.db = null;
  db.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("P1 写型任务首跑只规划", () => {
  it("首跑产出待批准计划：waiting_user(approval)、attempt cause=plan、仓库干净、零 worktree", async () => {
    const task = writeTask();

    expect(runTaskNow(task.id)).toEqual({ ok: true });
    await waitFor(() => detail(task.id).task.status === "waiting_user");

    const { task: current, attempts } = detail(task.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.cause).toBe("plan");
    expect(attempts[0]!.status).toBe("waiting_user");
    expect(current.wait).toEqual({ kind: "approval", resumeTo: "queued" });
    expect(current.plan?.markdown).toContain("先读 README");
    expect(current.plan?.approvedAt).toBeUndefined();
    expect(current.plan?.attemptId).toBe(attempts[0]!.id);
    expect(current.anchorSessionId).toBeDefined();
    expect(attempts[0]!.sessionId).toBe(current.anchorSessionId);

    // 规划段会话处于只读 plan 模式
    expect(state.sessionModes).toContainEqual({
      sessionId: current.anchorSessionId,
      mode: "plan",
    });

    // 仓库无改动、没有文件写入、没有 worktree
    expect(repoStatus()).toBe("");
    expect(readFileSync(join(state.projectPath, "readme.txt"), "utf8")).toBe("original\n");
    expect(worktreeCount()).toBe(1); // 只有仓库自身
    expect(worktreeRows()).toBe(0);
    expect(existsSync(state.worktreesRoot)).toBe(false);

    // 执行器只被调用一次，且提示词里没有「已批准的计划」
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]!.promptHasApprovedPlan).toBe(false);
    expect(planStateOf(task.id).status).toBe("pending");
    expect(planStateOf(task.id).blockedReason).toBe("plan_not_approved");
  });

  it("授权等级 ≥ 2 但工具只读：仍算写型，先规划再执行", async () => {
    const task = create({
      title: "高授权只读工具",
      executor: { kind: "agent", tools: ["read"], model: null },
      grant: { level: 2, paths: [] },
    });

    expect(runTaskNow(task.id)).toEqual({ ok: true });
    await waitFor(() => detail(task.id).task.status === "waiting_user");

    expect(planStateOf(task.id)).toEqual(
      expect.objectContaining({ needPlan: true, status: "pending" }),
    );
    expect(countCause(task.id, "plan")).toBe(1);
    expect(worktreeCount()).toBe(1);
    expect(state.runs).toHaveLength(1);
  });
});

describe("P2 待批准时不能运行 / 验收 / 退回", () => {
  it("运行被拒、验收与退回无效，且不新增 attempt、不建 worktree", async () => {
    const task = writeTask();
    runTaskNow(task.id);
    await waitFor(() => detail(task.id).task.status === "waiting_user");
    const before = detail(task.id);

    expect(runTaskNow(task.id)).toEqual({ ok: false, error: "busy" });
    expect(acceptTask(task.id)).toBeNull();
    expect(rejectTask(task.id, "换个思路")).toBeNull();

    const after = detail(task.id);
    expect(after.task.status).toBe("waiting_user");
    expect(after.attempts).toHaveLength(before.attempts.length);
    expect(after.task.plan?.approvedAt).toBeUndefined();
    expect(worktreeCount()).toBe(1);
    expect(worktreeRows()).toBe(0);
    expect(state.runs).toHaveLength(1);
  });
});

describe("P3 批准后执行一次，锚会话与 worktree 复用", () => {
  it("批准带 expectedAttemptId：只执行一次；重复批准幂等且不加执行", async () => {
    const task = writeTask();
    runTaskNow(task.id);
    await waitFor(() => detail(task.id).task.status === "waiting_user");
    const planAttemptId = detail(task.id).attempts[0]!.id;
    const anchor = detail(task.id).task.anchorSessionId!;

    const approved = approveTaskPlan(task.id, planAttemptId);
    expect(approved && !("error" in approved)).toBe(true);
    await waitFor(() => detail(task.id).task.status === "done");

    const first = detail(task.id);
    expect(countCause(task.id, "plan")).toBe(1);
    expect(countCause(task.id, "resume")).toBe(1);
    expect(first.task.plan?.approvedAt).toBeGreaterThan(0);
    expect(first.task.anchorSessionId).toBe(anchor);
    // 执行段复用锚会话，且会话切回 interactive
    expect(first.attempts.find((item) => item.cause === "resume")!.sessionId).toBe(anchor);
    expect(state.sessionModes.at(-1)).toEqual({ sessionId: anchor, mode: "interactive" });
    // 执行段提示词带上已批准的计划
    expect(state.runs).toHaveLength(2);
    expect(state.runs[1]!.promptHasApprovedPlan).toBe(true);
    expect(worktreeCount()).toBe(2);
    expect(worktreeRows()).toBe(1);

    // 重复批准：不改批准时间、不新增执行
    const again = approveTaskPlan(task.id, planAttemptId);
    expect(again && !("error" in again)).toBe(true);
    expect(again && "plan" in again ? again.plan?.approvedAt : undefined).toBe(
      first.task.plan?.approvedAt,
    );
    await flush();
    expect(detail(task.id).attempts).toHaveLength(2);
    expect(state.runs).toHaveLength(2);
    expect(detail(task.id).task.status).toBe("done");
  });

  it("P6 批准后 worktree 只建一棵：规划阶段 0 棵，执行阶段 1 棵", async () => {
    const task = writeTask();
    runTaskNow(task.id);
    await waitFor(() => detail(task.id).task.status === "waiting_user");
    expect(worktreeCount()).toBe(1);

    const planAttemptId = detail(task.id).attempts[0]!.id;
    approveTaskPlan(task.id, planAttemptId);
    await waitFor(() => detail(task.id).task.status === "done");

    const entries = worktreePaths();
    expect(entries).toHaveLength(2);
    expect(entries).toContain(state.projectPath);
    const taskWorktree = entries.find((path) => path !== state.projectPath)!;
    expect(existsSync(taskWorktree)).toBe(true);
    // 分支由 Zen 管理，且只对应这一个锚会话
    const branch = runGit(taskWorktree, "rev-parse", "--abbrev-ref", "HEAD");
    expect(branch.startsWith("zen/session-")).toBe(true);
    expect(worktreeRows()).toBe(1);
    expect(repoStatus()).toBe("");
  });

  it("计划失效后的旧批准不能再放行：改 goal 后批准返回 stale，只重新规划", async () => {
    const task = writeTask();
    runTaskNow(task.id);
    await waitFor(() => detail(task.id).task.status === "waiting_user");
    const planAttemptId = detail(task.id).attempts[0]!.id;
    approveTaskPlan(task.id, planAttemptId);
    await waitFor(() => detail(task.id).task.status === "done");
    expect(worktreeCount()).toBe(2);

    // 契约变更（目标）→ 旧计划（含已批准）失效
    const edited = updateTask({ id: task.id, goal: "改成另一件完全不同的事" });
    expect(edited && !("error" in edited)).toBe(true);
    expect(planStateOf(task.id).status).toBe("stale");
    expect(approveTaskPlan(task.id, planAttemptId)).toEqual({ error: "stale" });

    // 再运行：只能重新规划，不能带着旧批准执行
    const runsBefore = state.runs.length;
    expect(runTaskNow(task.id)).toEqual({ ok: true });
    await waitFor(() => planStateOf(task.id).status === "pending");

    const planned = detail(task.id);
    expect(planned.task.status).toBe("waiting_user");
    expect(countCause(task.id, "plan")).toBe(2);
    expect(countCause(task.id, "resume")).toBe(1);
    expect(state.runs).toHaveLength(runsBefore + 1);
    const replan = state.runs.at(-1)!;
    expect(replan.phase).toBe("plan"); // 只规划，没有执行
    expect(replan.prompt).toContain("改成另一件完全不同的事"); // 用的是新契约
    expect(worktreeCount()).toBe(2);
    expect(worktreeRows()).toBe(1);

    // 新计划仍要用户批准才执行；用新 attempt 批准才放行
    const newPlanAttemptId = planned.task.plan!.attemptId;
    expect(newPlanAttemptId).not.toBe(planAttemptId);
    expect(approveTaskPlan(task.id, newPlanAttemptId)).not.toBeNull();
    await waitFor(() => detail(task.id).task.status === "done");
    expect(worktreeCount()).toBe(2); // 复用同一棵
  });

  it("进入验收后契约变更：验收与退回都被拒（fail-closed）", async () => {
    const task = writeTask({ acceptance: "user" });
    runTaskNow(task.id);
    await waitFor(() => detail(task.id).task.status === "waiting_user");
    approveTaskPlan(task.id, detail(task.id).attempts[0]!.id);
    await waitFor(() => detail(task.id).task.status === "awaiting_accept");
    expect(worktreeCount()).toBe(2);

    const edited = updateTask({ id: task.id, goal: "验收前改目标" });
    expect(edited && !("error" in edited)).toBe(true);
    expect(planStateOf(task.id).blockedReason).toBe("plan_stale");

    expect(acceptTask(task.id)).toBeNull();
    expect(rejectTask(task.id, "再改一版")).toBeNull();
    const after = detail(task.id);
    expect(after.task.status).toBe("awaiting_accept");
    expect(after.attempts).toHaveLength(2);
    expect(worktreeCount()).toBe(2);
  });
});

describe("P5 重启恢复", () => {
  it("规划中重启：attempt 标 interrupted 并重新规划，仍需批准", async () => {
    state.hang = "plan";
    const task = writeTask();
    runTaskNow(task.id);
    await waitFor(() => state.runs.length === 1);
    const interruptedId = detail(task.id).attempts[0]!.id;

    shutdownTasks();
    state.hang = "none";
    releaseAll();
    startTasksService(() => undefined, new Map<string, AgentSession>());

    await waitFor(() => detail(task.id).task.status === "waiting_user", 10_000);
    const interrupted = detail(task.id).attempts.find((item) => item.id === interruptedId);
    expect(interrupted?.status).toBe("interrupted");
    expect(interrupted?.endedAt).toBeDefined();

    const { task: current } = detail(task.id);
    expect(countCause(task.id, "plan")).toBe(2); // 重新规划
    expect(current.plan?.approvedAt).toBeUndefined();
    expect(current.wait).toEqual({ kind: "approval", resumeTo: "queued" });
    expect(planStateOf(task.id).status).toBe("pending");
    // 重启后的规划同样没有执行、没有 worktree
    expect(state.runs.every((run) => run.phase === "plan")).toBe(true);
    expect(worktreeCount()).toBe(1);
    expect(worktreeRows()).toBe(0);
  });

  it("已批准任务执行中重启：直接续跑，不再要批准、不再建第二棵 worktree", async () => {
    state.hang = "exec";
    const task = writeTask();
    runTaskNow(task.id);
    await waitFor(() => detail(task.id).task.status === "waiting_user");
    const planAttemptId = detail(task.id).attempts[0]!.id;
    const anchor = detail(task.id).task.anchorSessionId!;
    const approvedAt = approveTaskPlan(task.id, planAttemptId);
    expect(approvedAt && !("error" in approvedAt) ? approvedAt.plan?.approvedAt : undefined)
      .toBeGreaterThan(0);
    await waitFor(() => state.runs.length === 2, 10_000);
    await waitFor(() => worktreeCount() === 2, 10_000);

    shutdownTasks();
    state.hang = "none";
    releaseAll();
    startTasksService(() => undefined, new Map<string, AgentSession>());

    await waitFor(() => detail(task.id).task.status === "done", 10_000);
    const { task: current, attempts } = detail(task.id);
    // 只规划过一次：重启后执行不再走规划，也不需要用户二次批准
    expect(countCause(task.id, "plan")).toBe(1);
    expect(current.plan?.approvedAt).toBeGreaterThan(0);
    expect(current.anchorSessionId).toBe(anchor);
    expect(attempts.filter((item) => item.cause === "resume")).toHaveLength(2); // 中断 + 续跑
    expect(attempts.some((item) => item.status === "interrupted")).toBe(true);
    expect(state.runs.filter((run) => run.phase === "plan")).toHaveLength(1);
    expect(state.runs.filter((run) => run.phase === "exec")).toHaveLength(2);
    expect(worktreeCount()).toBe(2);
    expect(worktreeRows()).toBe(1);
  });
});

describe("回归：旧计划不得注入新契约的提示词", () => {
  // 曾经的缺陷：buildTaskPrompt 只判断 approvedAt，契约变更后重新规划时仍会塞入旧计划。
  // 现在按契约指纹判定；指纹不匹配的旧批准不再注入。
  it("契约变更后的重新规划不应把旧计划当成「已批准的执行计划」塞进提示词", async () => {
    const task = writeTask();
    runTaskNow(task.id);
    await waitFor(() => detail(task.id).task.status === "waiting_user");
    approveTaskPlan(task.id, detail(task.id).attempts[0]!.id);
    await waitFor(() => detail(task.id).task.status === "done");

    updateTask({ id: task.id, goal: "改成另一件完全不同的事" });
    runTaskNow(task.id);
    await waitFor(() => planStateOf(task.id).status === "pending");

    const replan = state.runs.at(-1)!;
    expect(replan.phase).toBe("plan");
    expect(replan.promptHasApprovedPlan).toBe(false);
  });
});

describe("P8 非写型任务行为不变", () => {
  it("通知类任务：直接执行、不产出计划、不建会话与 worktree", async () => {
    const task = create({
      title: "提醒我喝水",
      executor: { kind: "notify", text: "喝水" },
      grant: { level: 0, paths: [] },
    });
    expect(runTaskNow(task.id)).toEqual({ ok: true });
    await waitFor(() => detail(task.id).task.status === "done");

    const { task: current, attempts } = detail(task.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.cause).toBe("manual");
    expect(current.plan).toBeUndefined();
    expect(current.anchorSessionId).toBeUndefined();
    expect(planStateOf(task.id)).toEqual(
      expect.objectContaining({ needPlan: false, status: "not_required" }),
    );
    expect(state.sessions.size).toBe(2); // 只有两个 origin，没建任务会话
    expect(state.runs).toHaveLength(0);
    expect(worktreeCount()).toBe(1);
    expect(state.notifications).toHaveLength(1);
  });

  it("只读 agent 任务：直接执行，不出现计划阶段", async () => {
    const task = create({ title: "只读检查" });
    expect(runTaskNow(task.id)).toEqual({ ok: true });
    await waitFor(() => detail(task.id).task.status === "done");

    const { attempts } = detail(task.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.cause).toBe("manual");
    expect(countCause(task.id, "plan")).toBe(0);
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]!.promptHasApprovedPlan).toBe(false);
    expect(planStateOf(task.id).status).toBe("not_required");
    expect(worktreeCount()).toBe(2); // 直接执行才建 worktree
    expect(worktreeRows()).toBe(1);
  });
});
