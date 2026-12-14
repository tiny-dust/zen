import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import TaskDetail from "@/components/tasks/TaskDetail.vue";
import { useTasksStore } from "@/stores/tasks";

import type { VueWrapper } from "@vue/test-utils";
import type { Task, TaskAttempt, TaskPlanState } from "@vela/shared";
import { taskContractFingerprint, taskPlanState } from "@vela/shared";

/**
 * 独立验收（UI）：任务「先规划、批准后执行」的用户可见结果。
 *
 * 与开发自测的区别：计划状态不用手写 fixture，而是用 product 的纯函数
 * `taskPlanState` 从 (task, attempt) 推导后喂给组件——组件必须只渲染后端给的状态，
 * 断言只看用户看得见的东西（计划区、徽标、按钮可用性、透出的原因）。
 */

function taskFixture(patch: Partial<Task> = {}): Task {
  return {
    id: "t1",
    title: "补全 README",
    goal: "把 README 里的说明补全",
    trigger: { kind: "manual" },
    executor: { kind: "agent", tools: ["read", "file_write"] },
    grant: { level: 2, paths: [], grantedAt: Date.now() },
    budget: { maxRetries: 1 },
    acceptance: "user",
    status: "idle",
    enabled: true,
    gen: 2,
    retryCount: 0,
    consecutiveFailures: 0,
    createdAt: Date.now() - 120_000,
    updatedAt: Date.now(),
    ...patch,
  };
}

function attemptFixture(patch: Partial<TaskAttempt> = {}): TaskAttempt {
  return {
    id: "a-plan",
    taskId: "t1",
    gen: 2,
    cause: "plan",
    status: "waiting_user",
    startedAt: Date.now() - 60_000,
    endedAt: Date.now() - 30_000,
    usage: { inputTokens: 1, outputTokens: 1 },
    ...patch,
  };
}

/** 由真实共享逻辑推导计划状态（不让测试自己编状态） */
function stateOf(task: Task, attempt: TaskAttempt | null): TaskPlanState {
  return taskPlanState(task, attempt);
}

/** 契约匹配的待批准计划 */
function pendingTask(patch: Partial<Task> = {}): { task: Task; attempt: TaskAttempt } {
  const draft = taskFixture({
    status: "waiting_user",
    wait: { kind: "approval", resumeTo: "queued" },
    ...patch,
  });
  const task: Task = {
    ...draft,
    lastAttemptId: "a-plan",
    plan: {
      attemptId: "a-plan",
      markdown: "# 计划\n1. 先读 README\n2. 再补说明",
      gen: draft.gen,
      fingerprint: taskContractFingerprint(draft),
    },
  };
  return { task, attempt: attemptFixture({ gen: task.gen }) };
}

const get = vi.fn();
const approvePlanBridge = vi.fn(async () => null);

let listTasks: Task[] = [];
let planStateMap: Record<string, TaskPlanState> = {};

function stubZen(): void {
  vi.stubGlobal("vela", {
    tasks: {
      list: vi.fn(async () => ({ tasks: listTasks, queue: {} })),
      get,
      journal: vi.fn(async () => []),
      create: vi.fn(),
      update: vi.fn(),
      runNow: vi.fn(async () => ({ ok: true })),
      pause: vi.fn(),
      resume: vi.fn(),
      cancel: vi.fn(),
      accept: vi.fn(),
      approvePlan: approvePlanBridge,
      planState: vi.fn(async (id: string) => planStateMap[id] ?? null),
      redo: vi.fn(),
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

function seed(task: Task, attempt: TaskAttempt | null, planState: TaskPlanState): void {
  const store = useTasksStore();
  store.tasks = [task];
  store.selectedId = task.id;
  store.attempts = attempt ? [attempt] : [];
  store.planStates = { [task.id]: planState };
  listTasks = [task];
  planStateMap = { [task.id]: planState };
  get.mockImplementation(async (id: string) => (id === task.id ? { task, attempts: attempt ? [attempt] : [] } : null));
}

async function mountDetail(): Promise<VueWrapper> {
  const wrapper = mount(TaskDetail, { global: { plugins: [pinia] } });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  get.mockReset();
  approvePlanBridge.mockClear();
  listTasks = [];
  planStateMap = {};
  stubZen();
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("UI 验收：先规划、批准后执行", () => {
  it("P1 规划中：计划区显示「生成中」，没有批准按钮，也没有运行按钮", async () => {
    const task = taskFixture({ status: "running" });
    const attempt = attemptFixture({ status: "running", cause: "plan", endedAt: undefined });
    const planState = stateOf(task, attempt);
    expect(planState.status).toBe("generating");
    seed(task, attempt, planState);

    const wrapper = await mountDetail();

    const plan = wrapper.get("[data-testid='task-plan']");
    expect(plan.attributes("data-plan-status")).toBe("generating");
    expect(plan.attributes("aria-busy")).toBe("true");
    expect(plan.text()).toContain("生成中");
    expect(plan.text()).toContain("不写文件");
    expect(wrapper.find("[data-testid='task-approve-plan']").exists()).toBe(false);
    expect(wrapper.find("[data-testid='task-run']").exists()).toBe(false);
  });

  it("P2/P3 待批准：显示计划正文与「批准并开始」，点击时把计划 attempt 回传给后端", async () => {
    const { task, attempt } = pendingTask();
    const planState = stateOf(task, attempt);
    expect(planState.status).toBe("pending");
    seed(task, attempt, planState);

    const wrapper = await mountDetail();

    const plan = wrapper.get("[data-testid='task-plan']");
    expect(plan.text()).toContain("1. 先读 README");
    expect(plan.find("[data-testid='task-plan-pending']").exists()).toBe(true);
    // 等待批准时不给运行入口，避免绕过计划
    expect(wrapper.find("[data-testid='task-run']").exists()).toBe(false);

    const approve = wrapper.get("[data-testid='task-approve-plan']");
    expect(approve.text()).toContain("批准并开始");
    expect(approve.attributes("disabled")).toBeUndefined();
    await approve.trigger("click");
    await flushPromises();

    // 迟到批准校验：前端必须把当前计划 attempt 一起传下去
    expect(approvePlanBridge).toHaveBeenCalledWith("t1", "a-plan");
  });

  it("P4 契约变更后旧计划失效：卡片显示失效提示、无批准按钮；验收/退回禁用并给出原因", async () => {
    const { task, attempt } = pendingTask({ status: "awaiting_accept", wait: undefined });
    const changed: Task = { ...task, goal: "改成了另一件完全不同的事" };
    const planState = stateOf(changed, attempt);
    expect(planState.status).toBe("stale");
    expect(planState.blockedReason).toBe("plan_stale");
    seed(changed, attempt, planState);

    const wrapper = await mountDetail();

    const plan = wrapper.get("[data-testid='task-plan']");
    expect(plan.attributes("data-plan-status")).toBe("stale");
    expect(plan.text()).toContain("计划已失效");
    expect(wrapper.find("[data-testid='task-approve-plan']").exists()).toBe(false);

    // 验收与「退回修改」都禁用，并透出后端原因
    expect(wrapper.get("[data-testid='task-accept']").attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-testid='task-followup']").attributes("disabled")).toBeDefined();
    expect(wrapper.get("[data-testid='task-accept-plan-blocked']").text()).toContain(
      "执行计划已失效",
    );
  });

  it("P3 已批准：显示已批准徽标，批准按钮消失（重复批准不可点）", async () => {
    const { task, attempt } = pendingTask({
      status: "done",
      wait: undefined,
      plan: undefined,
    });
    const approved: Task = {
      ...task,
      plan: {
        attemptId: "a-plan",
        markdown: "# 计划\n1. 先读 README",
        gen: task.gen,
        fingerprint: taskContractFingerprint(task),
        approvedAt: Date.now() - 10_000,
      },
    };
    const planState = stateOf(approved, attempt);
    expect(planState.status).toBe("approved");
    seed(approved, attempt, planState);

    const wrapper = await mountDetail();

    const plan = wrapper.get("[data-testid='task-plan']");
    expect(plan.attributes("data-plan-status")).toBe("approved");
    expect(plan.find("[data-testid='task-plan-approved']").exists()).toBe(true);
    expect(plan.find("[data-testid='task-plan-hint-approved']").exists()).toBe(true);
    expect(wrapper.find("[data-testid='task-approve-plan']").exists()).toBe(false);
  });

  it("P8 非写型任务：计划区不出现（通知类与只读 agent 都不占位）", async () => {
    const notify = taskFixture({
      id: "t-notify",
      title: "提醒我喝水",
      executor: { kind: "notify", text: "喝水" },
      grant: { level: 0, paths: [], grantedAt: Date.now() },
      acceptance: "auto",
    });
    const notifyState = stateOf(notify, null);
    expect(notifyState.status).toBe("not_required");
    seed(notify, null, notifyState);

    const notifyWrapper = await mountDetail();
    expect(notifyWrapper.find("[data-testid='task-plan']").exists()).toBe(false);

    // 只读 agent 同样不需要计划，且直接给运行入口
    const readonly = taskFixture({
      id: "t-read",
      title: "只读检查",
      executor: { kind: "agent", tools: ["read"] },
      grant: { level: 1, paths: [], grantedAt: Date.now() },
      acceptance: "auto",
    });
    const readonlyState = stateOf(readonly, null);
    expect(readonlyState.status).toBe("not_required");
    seed(readonly, null, readonlyState);

    const readonlyWrapper = await mountDetail();
    expect(readonlyWrapper.find("[data-testid='task-plan']").exists()).toBe(false);
    expect(readonlyWrapper.get("[data-testid='task-run']").attributes("disabled")).toBeUndefined();
  });
});
