import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import TaskCard from "@/components/tasks/TaskCard.vue";

import type { Task, TaskPlanState } from "@vela/shared";

/** 卡片上的门禁与计划条：计划条只读后端 planState，批准按钮只在待批准时出现 */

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

function planStateFixture(patch: Partial<TaskPlanState> = {}): TaskPlanState {
  return { needPlan: true, status: "pending", contractFingerprint: "fp", ...patch };
}

function mountCard(task: Task, planState?: TaskPlanState | null) {
  return mount(TaskCard, { props: { task, allTasks: [task], planState } });
}

describe("TaskCard 门禁与计划条", () => {
  it("前置任务未完成：快捷运行禁用，标题给出原因", () => {
    const dep = taskFixture({ id: "dep", title: "先跑构建", status: "running" });
    const task = taskFixture({ dependsOn: ["dep"] });
    const wrapper = mount(TaskCard, { props: { task, allTasks: [task, dep] } });

    const quick = wrapper.get("[data-testid='task-quick-t1']");
    expect(quick.attributes("disabled")).toBeDefined();
    expect(quick.attributes("title")).toContain("先跑构建");
  });

  it("pending：卡片展示计划摘要，批准按钮可用并可触发批准", async () => {
    const task = taskFixture({ status: "waiting_user", wait: { kind: "approval", resumeTo: "queued" } });
    const wrapper = mountCard(
      task,
      planStateFixture({ status: "pending", attemptId: "a1", markdown: "# 计划\n1. 先看代码" }),
    );

    const strip = wrapper.get("[data-testid='task-plan-t1']");
    expect(strip.attributes("data-plan-status")).toBe("pending");
    expect(strip.text()).toContain("待批准计划");
    expect(strip.text()).toContain("# 计划");

    await wrapper.get("[data-testid='task-approve-plan-t1']").trigger("click");
    expect(wrapper.emitted("approvePlan")).toHaveLength(1);
  });

  it("generating / approved / stale：展示对应文案但不给批准按钮", () => {
    const cases = [
      ["generating", "计划生成中"],
      ["approved", "计划已批准"],
      ["stale", "计划已失效"],
    ] as const;
    for (const [status, text] of cases) {
      const wrapper = mountCard(taskFixture(), planStateFixture({ status, attemptId: "a1" }));
      const strip = wrapper.get("[data-testid='task-plan-t1']");
      expect(strip.attributes("data-plan-status")).toBe(status);
      expect(strip.text()).toContain(text);
      expect(wrapper.find("[data-testid='task-approve-plan-t1']").exists()).toBe(false);
    }
  });

  it("not_required / 状态未取到：不显示计划条", () => {
    const task = taskFixture();
    expect(
      mountCard(task, planStateFixture({ status: "not_required" }))
        .find("[data-testid='task-plan-t1']")
        .exists(),
    ).toBe(false);
    expect(mountCard(task).find("[data-testid='task-plan-t1']").exists()).toBe(false);
  });

  it("已批准计划 + task.gen 超前：计划条仍显示已批准（不按 plan.gen 推断）", () => {
    const task = taskFixture({
      gen: 5,
      plan: { attemptId: "a1", markdown: "# 计划", gen: 1, approvedAt: 1, fingerprint: "fp" },
    });
    const wrapper = mountCard(
      task,
      planStateFixture({ status: "approved", attemptId: "a1", approvedAt: 1 }),
    );

    expect(wrapper.get("[data-testid='task-plan-t1']").attributes("data-plan-status")).toBe("approved");
  });
});
