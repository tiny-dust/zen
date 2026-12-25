import { realpathSync } from "node:fs";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as Database.Database | null,
  sessions: [] as Array<{ id: string; workspaceId: string | null; source?: string }>,
  messages: new Map<string, Array<{ role: string; content: string }>>(),
  runs: [] as Array<{ request: Record<string, unknown>; options: unknown }>,
  renamed: [] as Array<{ id: string; title: string }>,
  notifications: [] as Array<{ title?: string; body?: string }>,
  /** 非空时所有工作区都按项目区解析（任务要建 worktree） */
  workspacePath: null as string | null,
  /** 每次 createSessionWorktree 的会话 id；置 failWorktree 时抛错 */
  worktrees: [] as string[],
  failWorktree: false,
  /** 执行器每次切会话模式（plan / interactive） */
  modes: [] as Array<{ id: string; mode: string }>,
  /** 非空时规划段回一段正文（模拟模型产出计划） */
  planText: "" as string,
  worktreeRoot: "",
  usage: true,
  done: "" as "" | "cancelled" | "error" | "stop",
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
vi.mock("../model-db-connection", () => ({ getDb: () => state.db }));
vi.mock("../agent-runner", () => ({
  runAgentRequest: async (request: Record<string, unknown>, options: unknown) => {
    state.runs.push({ request, options });
    // 后台 run 的用量事件：执行记录要能累计进去
    if (state.usage) (options as { send?: (event: unknown) => void }).send?.({
      type: "usage",
      sessionId: request.sessionId,
      inputTokens: 3,
      outputTokens: 4,
      cachedInputTokens: 2,
    });
    if (state.planText) {
      (options as { send?: (event: unknown) => void }).send?.({
        type: "delta",
        sessionId: request.sessionId,
        text: state.planText,
      });
    }
    if (state.done) (options as { send?: (event: unknown) => void }).send?.({
      type: "done", sessionId: request.sessionId, reason: state.done,
    });
    return { ok: true };
  },
}));
vi.mock("../workspace-db", () => ({
  createSession: (_workspace: string, _id?: string, source?: string) => {
    const session = { id: `session-${state.sessions.length + 1}`, workspaceId: null, source };
    state.sessions.push(session);
    state.messages.set(session.id, [{ role: "assistant", content: "干完了" }]);
    return session;
  },
  getSession: (id: string) => {
    const session = state.sessions.find((item) => item.id === id);
    return session ? { session, messages: state.messages.get(id) ?? [] } : undefined;
  },
  // 任务只有在项目工作区才建 worktree；state.workspacePath 为空表示公共区
  getWorkspace: () =>
    state.workspacePath ? { id: "ws-1", path: state.workspacePath, name: "项目" } : undefined,
  renameSession: (id: string, title: string) => {
    state.renamed.push({ id, title });
  },
  setSessionRuntimeCli: vi.fn(),
  setSessionModel: vi.fn(),
  setSessionMode: (id: string, mode: string) => {
    state.modes.push({ id, mode });
  },
}));
vi.mock("../session-worktree", () => ({
  createSessionWorktree: async (sessionId: string) => {
    state.worktrees.push(sessionId);
    if (state.failWorktree) {
      throw new Error("不是 Git 仓库");
    }
    return { sessionId, path: state.worktreeRoot || `/tmp/worktree/${sessionId}` };
  },
}));

import {
  acceptTask,
  approveTaskPlan,
  cancelTask,
  createTask,
  decideTask,
  getTaskDetail,
  getTaskPlanState,
  listTasks,
  redoTask,
  rejectTask,
  runTaskNow,
  shutdownTasks,
  startTasksService,
  updateTask,
  validateTaskInput,
} from "./service";

import type { AgentSession } from "@vela/agent-core";

const sessions = new Map<string, AgentSession>();
const cwd = process.cwd();

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    await Promise.resolve();
  }
}

function input(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "看门",
    goal: "检查一下仓库",
    trigger: { kind: "manual" },
    executor: { kind: "agent", tools: ["read"], model: null },
    grant: { level: 1, paths: [] },
    ...overrides,
  };
}

beforeEach(() => {
  sessions.clear();
  state.db = new Database(":memory:");
  state.sessions.length = 0;
  state.messages.clear();
  state.runs.length = 0;
  state.renamed.length = 0;
  state.notifications.length = 0;
  state.workspacePath = null;
  state.worktrees.length = 0;
  state.failWorktree = false;
  state.modes.length = 0;
  state.planText = "";
  state.worktreeRoot = "";
  state.usage = true;
  state.done = "";
  startTasksService(() => undefined, sessions);
});

afterEach(() => {
  shutdownTasks();
  state.db?.close();
  state.db = null;
});

describe("tasks service 入参校验", () => {
  it.each([
    { framework: "deepseek-superagent" },
    { framework: "not-installed" },
    { framework: null },
    { runtimeCli: "codex" },
    { framework: "openai-agents", model: "m" },
    { framework: "deep-agents", providerId: "p" },
    { framework: "deep-agents", providerId: "p", model: "m", tools: ["shell"] },
    { framework: "deepseek-superagent-local", providerId: "p", model: "m", tools: ["shell"] },
    { framework: "deepseek-superagent-local", model: "m" },
    { model: " " },
  ])("拒绝不能在后台安全启动的执行配置 %j", (overrides) => {
    const executor = { kind: "agent", tools: ["read"], ...overrides };
    expect(createTask(input({ executor, grant: { paths: [], level: 3 } }))).toHaveProperty("error");
    expect(listTasks().tasks).toHaveLength(0);
  });

  it("授权等级必须与能力自洽", () => {
    expect(
      validateTaskInput(
        input({ executor: { kind: "agent", tools: ["shell"] }, grant: { level: 2, paths: [] } }),
      ),
    ).toEqual({ error: "grant level is too low for executor tools" });
    expect(
      validateTaskInput(
        input({ executor: { kind: "agent", tools: ["file_write"] }, grant: { level: 1, paths: [] } }),
      ),
    ).toEqual({ error: "grant level is too low for executor tools" });
    expect(
      validateTaskInput(
        input({ executor: { kind: "notify", text: "喝水" }, grant: { level: 0, paths: [] } }),
      ),
    ).toHaveProperty("value");
  });

  it("授权目录必须是存在的绝对路径", () => {
    expect(
      validateTaskInput(input({ grant: { level: 2, paths: ["relative/dir"] } })),
    ).toEqual({ error: "grant path must be an existing absolute path" });
    expect(
      validateTaskInput(input({ grant: { level: 2, paths: ["/definitely/not/here"] } })),
    ).toEqual({ error: "grant path must be an existing absolute path" });
    expect(validateTaskInput(input({ grant: { level: 2, paths: [cwd] } }))).toHaveProperty("value");
  });

  it("调度与重试预算不合法时报错", () => {
    expect(
      validateTaskInput(input({ trigger: { kind: "schedule", schedule: { kind: "interval" } } })),
    ).toEqual({ error: "invalid task schedule" });
    expect(validateTaskInput(input({ budget: { maxRetries: 99 } }))).toEqual({
      error: "invalid task budget",
    });
    expect(validateTaskInput(input({ budget: { maxRetries: 1, maxTokens: 10 } }))).toHaveProperty("error");
  });
});

describe("tasks service 执行", () => {
  it.each(["vela", "openai-agents", "deep-agents", "deepseek-superagent-local"])("冻结 %s 模型并将授权映射到项目工作树", async (framework) => {
    const selection = { framework, providerId: "p", model: "selected" };
    const executor = { kind: "agent", tools: ["read"], ...selection };
    state.workspacePath = cwd;
    state.worktreeRoot = realpathSync(join(cwd, "src"));
    const { id } = createTask(input({ executor, grant: { paths: [cwd], level: 1 } })) as { id: string };
    runTaskNow(id);
    expect(updateTask({ id, executor: { ...executor, model: "new" } })).toHaveProperty("error");
    await flush();
    expect(state.runs[0]!.request).toMatchObject({
      ...selection, taskScope: { tools: ["read"], paths: [state.worktreeRoot] },
      autoPlan: false, background: true,
    });
    expect(state.runs[0]!.request.userMessage).toContain(state.worktreeRoot);
    const attempt = getTaskDetail(id)!.attempts[0]!;
    expect(attempt.selection).toEqual(selection);
    expect(attempt.usage).toEqual({ inputTokens: 3, outputTokens: 4, cachedInputTokens: 2, reported: true });
    updateTask({ id, executor: { ...executor, model: "new" } });
    expect(getTaskDetail(id)!.attempts[0]!.selection).toEqual(selection);
    expect(getTaskDetail(id)!.task.anchorSessionId).toBeUndefined();
  });

  it("旧内置任务保留默认路径，未上报用量不伪装为计量值", async () => {
    state.usage = false;
    const { id } = createTask(input()) as { id: string };
    runTaskNow(id);
    await flush();
    expect(state.runs[0]!.request).toMatchObject({ framework: "vela", taskScope: { tools: ["read"], paths: [] } });
    expect(getTaskDetail(id)!.attempts[0]!.usage.reported).toBe(false);
  });

  it("旧记录中的未知框架不得落回默认引擎，也不进入无意义重试", async () => {
    const { id } = createTask(input()) as { id: string };
    state.db!.prepare("UPDATE tasks SET executor_json = ? WHERE id = ?")
      .run(JSON.stringify({ kind: "agent", tools: ["read"], framework: "remote" }), id);
    runTaskNow(id);
    await flush();
    expect(state.runs).toHaveLength(0);
    expect(getTaskDetail(id)!.task).toMatchObject({ status: "failed", lastError: { code: "config_changed" } });
  });

  it("取消工作树创建中的任务后不再发起运行", async () => {
    state.workspacePath = cwd;
    const { id } = createTask(input()) as { id: string };
    runTaskNow(id);
    cancelTask(id);
    await flush();
    expect(state.runs).toHaveLength(0);
    expect(getTaskDetail(id)!.task.status).toBe("cancelled");
  });

  it("等待会话终态时保留已计用量，撤销权限会终止执行，迟到结果不起作用", async () => {
    const cancel = vi.fn(async () => undefined);
    sessions.set("session-1", { getRunState: () => ({ runActive: true }), cancel } as unknown as AgentSession);
    const { id } = createTask(input()) as { id: string };
    runTaskNow(id);
    await flush();
    expect(getTaskDetail(id)!.task.status).toBe("running");
    const revokedAt = Date.now();
    updateTask({ id, grant: { level: 3, paths: [join(cwd, "no-longer-present")], revokedAt } });
    await flush();
    expect(cancel).toHaveBeenCalledOnce();
    expect(getTaskDetail(id)!.task.grant).toMatchObject({ level: 1, paths: [], revokedAt });
    expect(getTaskDetail(id)!.attempts[0]).toMatchObject({
      status: "cancelled", usage: { reported: true, cachedInputTokens: 2 },
    });
  });

  it("done(error) 不能被外层 ok 当成成功交付", async () => {
    state.done = "error";
    const { id } = createTask(input({ budget: { maxRetries: 0 } })) as { id: string };
    runTaskNow(id);
    await flush();
    expect(getTaskDetail(id)!.task.status).toBe("failed");
  });

  it("agent 任务：建专属会话、改名、提示词带完成标准/目录/能力约束，结果落摘要", async () => {
    const created = createTask(
      input({
        executor: {
          kind: "agent",
          tools: ["read"],
          doneWhen: "构建通过",
        },
        grant: { level: 1, paths: [cwd] },
      }),
    );
    expect(created).toHaveProperty("id");
    const id = (created as { id: string }).id;

    expect(runTaskNow(id)).toEqual({ ok: true });
    await flush();

    expect(state.runs).toHaveLength(1);
    const message = state.runs[0]!.request.userMessage as string;
    expect(message).toContain("检查一下仓库");
    expect(message).toContain("完成标准：构建通过");
    expect(message).toContain(`已授权目录：${realpathSync(cwd)}`);
    expect(message).toContain("不要执行 shell 命令");
    expect(message).toContain("不要写文件");
    expect(state.renamed[0]!.title).toBe("任务 · 看门");
    expect(state.sessions[0]!.source).toBe("automation");

    const detail = getTaskDetail(id)!;
    expect(detail.task.status).toBe("done");
    expect(detail.attempts[0]).toMatchObject({
      sessionId: "session-1",
      status: "succeeded",
      result: { summary: "干完了" },
      usage: { inputTokens: 3, outputTokens: 4 },
    });
    expect(listTasks().tasks).toHaveLength(1);
  });

  it("notify 任务不跑 agent，只发系统通知", async () => {
    const created = createTask(
      input({ executor: { kind: "notify", text: "站起来走走" }, grant: { level: 0, paths: [] } }),
    );
    const id = (created as { id: string }).id;
    runTaskNow(id);
    await flush();

    expect(state.runs).toHaveLength(0);
    expect(state.notifications[0]).toMatchObject({ title: "看门", body: "站起来走走" });
    expect(getTaskDetail(id)!.task.status).toBe("done");
  });

  it("授权过期不执行，转 expired", async () => {
    const created = createTask(
      input({ grant: { level: 1, paths: [], expiresAt: Date.now() - 1_000 } }),
    );
    const id = (created as { id: string }).id;
    runTaskNow(id);
    await flush();

    expect(state.runs).toHaveLength(0);
    expect(getTaskDetail(id)!.task.status).toBe("expired");
  });

  it("非法入参不落库", () => {
    const before = listTasks().tasks.length;
    expect(createTask({ ...input(), title: "  " })).toEqual({ error: "task title is required" });
    expect(createTask("nope")).toEqual({ error: "invalid task input" });
    expect(listTasks().tasks).toHaveLength(before);
  });
});

describe("tasks service 人工环节", () => {
  it("验收通过的入口拒绝非法状态；补充信息只对 input 等待生效", () => {
    const created = createTask(input());
    const id = (created as { id: string }).id;
    expect(acceptTask(id)).toBeNull();
    expect(decideTask(id, "随便")).toBeNull();
  });
});

describe("tasks service 任务 worktree", () => {
  it("首次执行建锚会话与 worktree；继续修改复用同一锚会话，只建一棵 worktree", async () => {
    state.workspacePath = cwd;
    const created = createTask(input({ acceptance: "user" })) as { id: string };
    const id = created.id;

    runTaskNow(id);
    await flush();
    expect(state.worktrees).toEqual(["session-1"]);
    expect(state.sessions).toHaveLength(1);
    expect(getTaskDetail(id)!.task.anchorSessionId).toBe("session-1");

    // 等待验收 → 退回修改：同一锚会话、同一工作树
    const rejected = rejectTask(id, "补测试") as { status: string };
    expect(rejected.status).toBe("queued");
    await flush();

    expect(state.sessions).toHaveLength(1);
    // createSessionWorktree 按会话幂等：两次执行都指向同一锚会话，只会有一棵 worktree
    expect(new Set(state.worktrees)).toEqual(new Set(["session-1"]));
    expect(state.runs).toHaveLength(2);
    expect(state.runs[1]!.request.sessionId).toBe(state.runs[0]!.request.sessionId);
    expect(state.runs[1]!.request.userMessage).toContain("补充要求：补测试");
  });

  it("重复启动只跑一次、只建一棵 worktree", async () => {
    state.workspacePath = cwd;
    const id = (createTask(input()) as { id: string }).id;

    expect(runTaskNow(id)).toEqual({ ok: true });
    expect(runTaskNow(id).ok).toBe(false);
    await flush();

    expect(state.runs).toHaveLength(1);
    expect(state.worktrees).toHaveLength(1);
  });

  it("重做新建锚会话与 worktree，旧 worktree 保留", async () => {
    state.workspacePath = cwd;
    const id = (createTask(input()) as { id: string }).id;
    runTaskNow(id);
    await flush();
    expect(getTaskDetail(id)!.task.status).toBe("done");

    const redone = redoTask(id) as { status: string; gen: number; anchorSessionId?: string };
    expect(redone.status).toBe("queued");
    expect(redone.gen).toBe(2);
    expect(redone.anchorSessionId).toBeUndefined();
    await flush();

    // 旧会话仍在，新会话与工作树另建一棵
    expect(state.sessions.map((item) => item.id)).toEqual(["session-1", "session-2"]);
    expect(state.worktrees).toEqual(["session-1", "session-2"]);
    expect(getTaskDetail(id)!.task.anchorSessionId).toBe("session-2");
  });

  it("worktree 创建失败：本次执行失败并带 worktree_failed，不落到项目根目录跑", async () => {
    state.workspacePath = cwd;
    state.failWorktree = true;
    const id = (createTask(input({ budget: { maxRetries: 0 } })) as { id: string }).id;

    runTaskNow(id);
    await flush();

    expect(state.runs).toHaveLength(0);
    const detail = getTaskDetail(id)!;
    expect(detail.task.status).toBe("failed");
    expect(detail.task.lastError).toMatchObject({ code: "worktree_failed" });
  });
});

describe("tasks service 计划与重做命令", () => {
  it("approveTaskPlan 对没有计划的任务返回 plan_missing；redoTask 只对结束态生效", () => {
    const id = (createTask(input()) as { id: string }).id;
    expect(approveTaskPlan(id)).toEqual({ error: "plan_missing" });
    expect(redoTask(id)).toBeNull();
  });
});

describe("tasks service 先规划、批准后执行", () => {
  it.each([{ framework: "deep-agents" }, { framework: "deepseek-superagent-local" }, { providerId: "another" }])("切换框架或供应商后必须重新批准 %j", async (change) => {
    state.planText = "计划";
    const executor = { kind: "agent", tools: ["read", "file_write"], framework: "openai-agents", providerId: "p", model: "m" };
    const { id } = createTask(input({ executor, grant: { level: 2, paths: [cwd] } })) as { id: string };
    runTaskNow(id);
    await flush();
    const original = getTaskDetail(id)!.task;
    expect(state.runs[0]!.request).toMatchObject({ taskScope: { tools: ["read"] } });
    updateTask({ id, executor: { ...executor, ...change } });
    expect(approveTaskPlan(id, original.plan!.attemptId)).toEqual({ error: "stale" });
    expect(runTaskNow(id)).toEqual({ ok: true });
    await flush();
    const next = getTaskDetail(id)!.task;
    expect(next.anchorSessionId).not.toEqual(original.anchorSessionId);
    expect(next.status).toBe("waiting_user");
    approveTaskPlan(id, next.plan!.attemptId);
    await flush();
    expect(state.runs[2]!.request).toMatchObject({ ...change, taskScope: { tools: ["read", "file_write"] } });
    expect(getTaskDetail(id)!.task.status).toBe("done");
  });

  const writeInput = () =>
    input({
      executor: { kind: "agent", tools: ["read", "file_write"], model: null },
      grant: { level: 2, paths: [] },
    });

  async function planFirst() {
    state.workspacePath = cwd;
    state.planText = "# 计划\n1. 改 readme";
    const id = (createTask(writeInput()) as { id: string }).id;
    expect(runTaskNow(id)).toEqual({ ok: true });
    await flush();
    return id;
  }

  it("写型首跑只跑规划：会话 plan 模式、不建 worktree、计划待批准", async () => {
    const id = await planFirst();

    const detail = getTaskDetail(id)!;
    expect(detail.task.status).toBe("waiting_user");
    expect(detail.task.wait).toEqual({ kind: "approval", resumeTo: "queued" });
    expect(detail.task.plan?.markdown).toBe("# 计划\n1. 改 readme");
    expect(detail.task.plan?.approvedAt).toBeUndefined();
    // 规划段不建 worktree，且跑完把会话切回 interactive
    expect(state.worktrees).toHaveLength(0);
    expect(state.runs).toHaveLength(1);
    expect(state.modes).toEqual([
      { id: "session-1", mode: "plan" },
      { id: "session-1", mode: "interactive" },
    ]);
    expect(getTaskPlanState(id)).toMatchObject({ needPlan: true, status: "pending" });
  });

  it("批准后执行：建一棵 worktree、切 interactive，计划注入提示词", async () => {
    const id = await planFirst();
    const plan = getTaskDetail(id)!.task.plan!;

    const approved = approveTaskPlan(id, plan.attemptId);
    expect(approved && !("error" in approved)).toBe(true);
    await flush();

    expect(state.runs).toHaveLength(2);
    expect(state.worktrees).toEqual(["session-1"]);
    expect(state.modes).toContainEqual({ id: "session-1", mode: "interactive" });
    expect(String(state.runs[1]!.request.userMessage)).toContain("已批准的执行计划");
    expect(getTaskDetail(id)!.task.status).toBe("done");
    expect(getTaskPlanState(id)?.status).toBe("approved");
  });

  it("批准用过期 attemptId 被拒（stale），不进执行", async () => {
    const id = await planFirst();

    expect(approveTaskPlan(id, "attempt-from-old-card")).toEqual({ error: "stale" });
    expect(getTaskDetail(id)!.task.status).toBe("waiting_user");
    expect(state.runs).toHaveLength(1);
    expect(state.worktrees).toHaveLength(0);
  });
});
