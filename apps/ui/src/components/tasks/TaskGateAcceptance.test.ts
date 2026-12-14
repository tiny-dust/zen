import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import TaskDetail from "@/components/tasks/TaskDetail.vue";
import { useTasksStore } from "@/stores/tasks";

import type { VueWrapper } from "@vue/test-utils";
import type { Task, TaskAttempt } from "@vela/shared";

/**
 * 独立验收（UI）：依赖被删除、依赖成环、已批准计划三种门禁在真实组件上的表现。
 * 与开发自测的区别：只断言用户看得见的结果（按钮禁用 + 可读原因），不引用开发用例。
 */

function taskFixture(patch: Partial<Task> = {}): Task {
  return {
    id: "t1",
    title: "整理待办",
    goal: "把今天的待办理一遍",
    trigger: { kind: "manual" },
    executor: { kind: "agent", tools: ["read"] },
    grant: { level: 1, paths: [], grantedAt: Date.now() },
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

const get = vi.fn();

function stubZen(): void {
  vi.stubGlobal("vela", {
    tasks: {
      list: vi.fn(async () => ({ tasks: [], queue: {} })),
      get,
      journal: vi.fn(async () => []),
      create: vi.fn(),
      update: vi.fn(),
      runNow: vi.fn(async () => ({ ok: true })),
      pause: vi.fn(),
      resume: vi.fn(),
      cancel: vi.fn(),
      accept: vi.fn(),
      approvePlan: vi.fn(),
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

function seed(tasks: Task[], attempts: TaskAttempt[] = []): void {
  const store = useTasksStore();
  store.tasks = tasks;
  store.selectedId = tasks[0]?.id ?? null;
  store.attempts = attempts;
  get.mockImplementation(async (id: string) => {
    const task = tasks.find((item) => item.id === id);
    return task ? { task, attempts } : null;
  });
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
  stubZen();
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("任务门禁独立验收（UI）", () => {
  it("依赖已被删除：运行禁用，原因点名缺失的任务 id", async () => {
    const task = taskFixture({ dependsOn: ["deleted-task-id"] });
    seed([task]);
    const wrapper = await mountDetail();

    expect(wrapper.get("[data-testid='task-run']").attributes("disabled")).toBeDefined();
    const blocked = wrapper.get("[data-testid='task-run-blocked']").text();
    expect(blocked).toContain("前置任务未完成");
    expect(blocked).toContain("deleted-task-id");
  });

  it("依赖成环：运行禁用，原因给出可读环路径", async () => {
    const dep = taskFixture({ id: "dep", title: "先跑构建", dependsOn: ["t1"] });
    const task = taskFixture({ dependsOn: ["dep"] });
    seed([task, dep]);
    const wrapper = await mountDetail();

    expect(wrapper.get("[data-testid='task-run']").attributes("disabled")).toBeDefined();
    const blocked = wrapper.get("[data-testid='task-run-blocked']").text();
    expect(blocked).toContain("依赖成环");
    expect(blocked).toContain("整理待办 → 先跑构建 → 整理待办");
  });

  it("当前代次计划已批准：运行不再被拦（与未批准形成对照）", async () => {
    const task = taskFixture({
      plan: { attemptId: "a1", markdown: "# 计划", gen: 1, approvedAt: Date.now() },
    });
    seed([task], [attemptFixture()]);
    // 计划状态由主进程 tasks:plan-state 提供：测试直接种到 store（组件只读它）
    useTasksStore().planStates = {
      t1: { needPlan: true, status: "approved", attemptId: "a1", contractFingerprint: "fp" },
    };
    const wrapper = await mountDetail();

    expect(wrapper.find("[data-testid='task-plan-approved']").exists()).toBe(true);
    expect(wrapper.get("[data-testid='task-run']").attributes("disabled")).toBeUndefined();
  });
});
