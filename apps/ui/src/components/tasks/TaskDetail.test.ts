import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import TaskDetail from "@/components/tasks/TaskDetail.vue";
import { useTasksStore } from "@/stores/tasks";

import type { VueWrapper } from "@vue/test-utils";
import type { Task, TaskAttempt, TaskPlanState } from "@vela/shared";

/**
 * 任务详情：计划状态渲染、wait.kind 分支、批准失败提示、依赖门禁、验收与重做。
 * 计划状态一律由后端 tasks:plan-state 提供（测试里种 store.planStates 并让桩返回同一份），
 * 不再依赖 task.plan.gen 的前端推断。
 */

function taskFixture(patch: Partial<Task> = {}): Task {
  return {
    id: "t1",
    title: "整理待办",
    goal: "把今天的待办理一遍",
    trigger: { kind: "manual" },
    executor: { kind: "agent", tools: ["read"] },
    grant: { level: 1, paths: ["/repo"], grantedAt: Date.now() },
    budget: { maxRetries: 1 },
    acceptance: "user",
    status: "idle",
    enabled: true,
    gen: 1,
    retryCount: 0,
    consecutiveFailures: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...patch,
  };
}

function attemptFixture(patch: Partial<TaskAttempt> = {}): TaskAttempt {
  return {
    id: "a1",
    taskId: "t1",
    gen: 1,
    cause: "manual",
    status: "succeeded",
    startedAt: Date.now() - 60_000,
    endedAt: Date.now() - 30_000,
    usage: { inputTokens: 1, outputTokens: 1 },
    ...patch,
  };
}

function planStateFixture(patch: Partial<TaskPlanState> = {}): TaskPlanState {
  return { needPlan: true, status: "pending", contractFingerprint: "fp", ...patch };
}

const approvePlan = vi.fn();
const redo = vi.fn();
const cancel = vi.fn();
const get = vi.fn();
const journal = vi.fn(async () => []);

let listTasks: Task[] = [];
let planStateMap: Record<string, TaskPlanState> = {};
const planStateFn = vi.fn(async (id: string) => planStateMap[id] ?? null);

function stubZen(): void {
  vi.stubGlobal("vela", {
    tasks: {
      list: vi.fn(async () => ({ tasks: listTasks, queue: {} })),
      get,
      journal,
      create: vi.fn(),
      update: vi.fn(),
      runNow: vi.fn(async () => ({ ok: true })),
      pause: vi.fn(),
      resume: vi.fn(),
      cancel,
      accept: vi.fn(),
      approvePlan,
      planState: planStateFn,
      redo,
      reject: vi.fn(),
      archive: vi.fn(),
      unarchive: vi.fn(),
      ack: vi.fn(),
      decide: vi.fn(),
      remove: vi.fn(),
      onEvent: vi.fn(() => () => undefined),
    },
    session: { worktree: vi.fn(async () => null) },
  });
}

let pinia: ReturnType<typeof createPinia>;

function seed(
  tasks: Task[],
  attempts: TaskAttempt[] = [],
  planStates: Record<string, TaskPlanState> = {},
): void {
  const store = useTasksStore();
  store.tasks = tasks;
  store.selectedId = tasks[0]?.id ?? null;
  store.attempts = attempts;
  store.planStates = planStates;
  listTasks = tasks;
  planStateMap = planStates;
  get.mockImplementation(async (id: string) => {
    const task = tasks.find((item) => item.id === id);
    return task ? { task, attempts } : null;
  });
}

async function mountDetail(): Promise<VueWrapper> {
  const wrapper = mount(TaskDetail, {
    global: { plugins: [pinia] },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  approvePlan.mockReset();
  redo.mockReset();
  cancel.mockReset();
  get.mockReset();
  planStateFn.mockClear();
  listTasks = [];
  planStateMap = {};
  stubZen();
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("TaskDetail 计划状态渲染", () => {
  it("generating：显示生成中，不出现批准按钮", async () => {
    const task = taskFixture({ status: "running" });
    seed([task], [], {
      t1: planStateFixture({ status: "generating", attemptId: "a1", blockedReason: "plan_missing" }),
    });
    const wrapper = await mountDetail();

    const plan = wrapper.get("[data-testid='task-plan']");
    expect(plan.attributes("data-plan-status")).toBe("generating");
    expect(plan.text()).toContain("生成中");
    expect(plan.text()).toContain("不写文件");
    expect(wrapper.find("[data-testid='task-approve-plan']").exists()).toBe(false);
    // 生成中任务在跑，横幅只给暂停/取消，不给运行
    expect(wrapper.find("[data-testid='task-run']").exists()).toBe(false);
  });

  it("pending + wait.kind=approval：显示计划正文与「批准并开始」，不显示答复框", async () => {
    const task = taskFixture({
      status: "waiting_user",
      wait: { kind: "approval", resumeTo: "queued" },
    });
    seed([task], [], {
      t1: planStateFixture({ status: "pending", attemptId: "a1", markdown: "# 计划\n1. 先看代码" }),
    });
    const wrapper = await mountDetail();

    const plan = wrapper.get("[data-testid='task-plan']");
    expect(plan.text()).toContain("1. 先看代码");
    expect(plan.find("[data-testid='task-plan-pending']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='task-reply-submit']").exists()).toBe(false);
    expect(wrapper.get("[data-testid='task-approve-plan']").text()).toContain("批准并开始");
  });

  it("approved：显示已批准徽标，批准按钮消失", async () => {
    const task = taskFixture({
      status: "waiting_user",
      wait: { kind: "approval", resumeTo: "queued" },
    });
    seed([task], [], {
      t1: planStateFixture({ status: "approved", attemptId: "a1", approvedAt: Date.now() }),
    });
    const wrapper = await mountDetail();

    expect(wrapper.find("[data-testid='task-plan-approved']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='task-approve-plan']").exists()).toBe(false);
  });

  it("stale：显示已失效与重新生成提示，没有批准按钮", async () => {
    const task = taskFixture({ status: "idle" });
    seed([task], [], {
      t1: planStateFixture({
        status: "stale",
        attemptId: "a1",
        markdown: "# 旧计划",
        blockedReason: "plan_stale",
      }),
    });
    const wrapper = await mountDetail();

    const plan = wrapper.get("[data-testid='task-plan']");
    expect(plan.attributes("data-plan-status")).toBe("stale");
    expect(plan.text()).toContain("已失效");
    expect(plan.text()).toContain("重新生成计划");
    expect(wrapper.find("[data-testid='task-approve-plan']").exists()).toBe(false);
  });

  it("none：写型任务显示「尚未规划」", async () => {
    const task = taskFixture({ status: "idle" });
    seed([task], [], { t1: planStateFixture({ status: "none", blockedReason: "plan_missing" }) });
    const wrapper = await mountDetail();

    expect(wrapper.get("[data-testid='task-plan']").text()).toContain("尚未规划");
    expect(wrapper.find("[data-testid='task-approve-plan']").exists()).toBe(false);
  });

  it("not_required：不展示计划区", async () => {
    const task = taskFixture({ status: "idle" });
    seed([task], [], { t1: planStateFixture({ status: "not_required" }) });
    const wrapper = await mountDetail();

    expect(wrapper.find("[data-testid='task-plan']").exists()).toBe(false);
  });
});

describe("TaskDetail wait.kind 分支", () => {
  it("wait.kind=input：保持答复框，不显示批准按钮", async () => {
    const task = taskFixture({
      status: "waiting_user",
      wait: { kind: "input", resumeTo: "running", detail: "补充目标" },
    });
    seed([task], [], { t1: planStateFixture({ status: "none" }) });
    const wrapper = await mountDetail();

    expect(wrapper.find("[data-testid='task-reply-submit']").exists()).toBe(true);
    expect(wrapper.find("textarea").exists()).toBe(true);
    expect(wrapper.find("[data-testid='task-approve-plan']").exists()).toBe(false);
  });
});

describe("TaskDetail 批准计划", () => {
  it("批准时带上页面看到的 attempt；成功后按主进程状态变为已批准", async () => {
    const task = taskFixture({
      status: "waiting_user",
      wait: { kind: "approval", resumeTo: "queued" },
    });
    const pending = planStateFixture({ status: "pending", attemptId: "a1", markdown: "# 计划" });
    seed([task], [attemptFixture()], { t1: pending });
    approvePlan.mockImplementation(async () => {
      planStateMap = {
        t1: planStateFixture({ status: "approved", attemptId: "a1", approvedAt: Date.now() }),
      };
      return { ...task, plan: { attemptId: "a1", markdown: "# 计划", gen: 2, approvedAt: Date.now() } };
    });
    const wrapper = await mountDetail();

    await wrapper.get("[data-testid='task-approve-plan']").trigger("click");
    await flushPromises();

    expect(approvePlan).toHaveBeenCalledWith("t1", "a1");
    expect(wrapper.find("[data-testid='task-plan-approved']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='task-approve-plan']").exists()).toBe(false);
  });

  it("批准失败按后端 {error} 原文提示，不乐观更新计划状态", async () => {
    const task = taskFixture({
      status: "waiting_user",
      wait: { kind: "approval", resumeTo: "queued" },
    });
    seed([task], [], {
      t1: planStateFixture({ status: "pending", attemptId: "a1", markdown: "# 计划" }),
    });
    approvePlan.mockResolvedValue({ error: "stale" });
    const wrapper = await mountDetail();

    await wrapper.get("[data-testid='task-approve-plan']").trigger("click");
    await flushPromises();

    expect(wrapper.get("[data-testid='task-detail']").text()).toContain("stale");
    // 后端未改状态：计划仍是待批准，没有变成已批准
    expect(wrapper.find("[data-testid='task-plan-pending']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='task-plan-approved']").exists()).toBe(false);
  });
});

describe("TaskDetail 计划与代次回归", () => {
  it("执行后代次增长（task.gen > plan.gen）的已批准计划仍算有效", async () => {
    const task = taskFixture({
      status: "awaiting_accept",
      gen: 5,
      plan: { attemptId: "a1", markdown: "# 计划", gen: 1, approvedAt: 1, fingerprint: "fp" },
    });
    seed([task], [attemptFixture({ gen: 5, status: "awaiting_accept" })], {
      t1: planStateFixture({ status: "approved", attemptId: "a1", approvedAt: 1 }),
    });
    const wrapper = await mountDetail();

    expect(wrapper.find("[data-testid='task-plan-approved']").exists()).toBe(true);
    expect(wrapper.get("[data-testid='task-accept']").attributes("disabled")).toBeUndefined();
    expect(wrapper.find("[data-testid='task-accept-plan-blocked']").exists()).toBe(false);
  });
});

describe("TaskDetail 依赖门禁", () => {
  it("前置任务未完成时运行按钮禁用并点名前置任务", async () => {
    const dep = taskFixture({ id: "dep", title: "先跑构建", status: "running" });
    const child = taskFixture({ id: "t1", title: "整理待办", dependsOn: ["dep"] });
    seed([child, dep]);
    const wrapper = await mountDetail();

    const run = wrapper.get("[data-testid='task-run']");
    expect(run.attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-testid='task-run-blocked']").text()).toContain("先跑构建");
  });
});

describe("TaskDetail 验收与重做", () => {
  it("验收中提供接受 / 继续修改 / 重做；重做先取消再重做", async () => {
    const task = taskFixture({ status: "awaiting_accept" });
    seed([task], [attemptFixture({ status: "awaiting_accept" })], {
      t1: planStateFixture({ status: "approved", attemptId: "a1", approvedAt: 1 }),
    });
    cancel.mockResolvedValue({ ...task, status: "cancelled" });
    redo.mockResolvedValue({ ...task, status: "queued", gen: 2 });
    const wrapper = await mountDetail();

    expect(wrapper.find("[data-testid='task-accept']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='task-followup']").exists()).toBe(true);

    await wrapper.get("[data-testid='task-redo-button']").trigger("click");
    await flushPromises();

    expect(cancel).toHaveBeenCalledWith("t1");
    expect(redo).toHaveBeenCalledWith("t1");
  });

  it("已完成任务提供重做，直接调用 redo 不再 cancel", async () => {
    const task = taskFixture({ status: "done" });
    seed([task]);
    redo.mockResolvedValue({ ...task, status: "queued", gen: 2 });
    const wrapper = await mountDetail();

    await wrapper.get("[data-testid='task-redo-button']").trigger("click");
    await flushPromises();

    expect(cancel).not.toHaveBeenCalled();
    expect(redo).toHaveBeenCalledWith("t1");
  });

  it("后端 blockedReason=plan_not_approved 时拦住验收：接受按钮禁用并说明原因", async () => {
    const task = taskFixture({ status: "awaiting_accept" });
    seed([task], [attemptFixture({ status: "awaiting_accept" })], {
      t1: planStateFixture({
        status: "stale",
        attemptId: "a1",
        blockedReason: "plan_not_approved",
      }),
    });
    const wrapper = await mountDetail();

    const accept = wrapper.get("[data-testid='task-accept']");
    expect(accept.attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-testid='task-followup']").attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-testid='task-accept-plan-blocked']").text()).toContain("批准");
  });

  it("后端 blockedReason=plan_stale 时用失效原因拦验收（不透出通用规则）", async () => {
    const task = taskFixture({ status: "awaiting_accept" });
    seed([task], [attemptFixture({ status: "awaiting_accept" })], {
      t1: planStateFixture({ status: "stale", attemptId: "a1", blockedReason: "plan_stale" }),
    });
    const wrapper = await mountDetail();

    expect(wrapper.get("[data-testid='task-accept']").attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-testid='task-accept-plan-blocked']").text()).toContain("失效");
  });
});
