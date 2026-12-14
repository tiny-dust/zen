import { defineStore } from "pinia";
import { computed, ref } from "vue";

import { i18n } from "@/locales";
import type { VelaApi } from "@/types/zen-api";
import type {
  Task,
  TaskAttempt,
  TaskInput,
  TaskJournalEntry,
  TaskListResult,
  TaskPlanState,
  TaskQueueInfo,
  TaskStreamEvent,
} from "@vela/shared";

/** 主进程桥：类型与 apps/desktop/src/preload/tasks.ts、zen-api 的 tasks 段一致 */
type TasksBridge = VelaApi["tasks"];

function tasksBridge(): TasksBridge | null {
  return window.vela?.tasks ?? null;
}

/** IPC 边界一律过纯对象（Proxy 过桥会抛克隆错误） */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * 任务：列表 + 队列 + 选中任务详情（执行记录 / 事件日志）。
 * 数据源为主进程（tasks:list / tasks:get / tasks:journal），
 * 状态变化经 tasks:event 推送：任何 event 都刷新列表，命中当前选中的任务再刷新详情。
 */
export const useTasksStore = defineStore("tasks", () => {
  const tasks = ref<Task[]>([]);
  const queue = ref<Record<string, TaskQueueInfo>>({});
  const selectedId = ref<string | null>(null);
  const attempts = ref<TaskAttempt[]>([]);
  const journal = ref<TaskJournalEntry[]>([]);
  /** 计划状态缓存：键为任务 id，值为主进程 tasks:plan-state 的原始结果（前端不推断） */
  const planStates = ref<Record<string, TaskPlanState>>({});
  const loaded = ref(false);
  const error = ref("");

  let unbindEvent: (() => void) | null = null;

  const selected = computed(() => tasks.value.find((task) => task.id === selectedId.value) ?? null);
  const selectedAttempts = computed(() => attempts.value);
  const selectedJournal = computed(() => journal.value);
  const selectedQueue = computed(() => (selectedId.value ? (queue.value[selectedId.value] ?? null) : null));
  const selectedPlanState = computed(() =>
    selectedId.value ? (planStates.value[selectedId.value] ?? null) : null,
  );

  function fail(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err);
    error.value = message;
    return message;
  }

  function applyTask(task: Task): void {
    const index = tasks.value.findIndex((item) => item.id === task.id);
    if (index >= 0) {
      tasks.value.splice(index, 1, task);
    } else {
      tasks.value.push(task);
    }
  }

  /**
   * 计划状态只来自主进程（tasks:plan-state）：渲染层不根据 task.plan / gen 推断。
   * 桥没提供该方法（旧 preload / 测试桩）时静默跳过，已有缓存保持不变。
   */
  async function refreshPlanState(id: string): Promise<void> {
    const bridge = tasksBridge();
    if (!bridge?.planState) {
      return;
    }
    try {
      const state = await bridge.planState(id);
      if (state) {
        planStates.value = { ...planStates.value, [id]: state };
      }
    } catch {
      // 读不到就保留旧值，下一次事件刷新会再取
    }
  }

  /** 批量刷新计划状态：只查可能需要的任务（通知类任务永远 not_required） */
  async function refreshPlanStates(list: Task[] = tasks.value): Promise<void> {
    const bridge = tasksBridge();
    if (!bridge?.planState) {
      return;
    }
    const targets = list.filter((task) => task.executor.kind === "agent");
    const results = await Promise.all(
      targets.map(async (task) => {
        try {
          return [task.id, await bridge.planState(task.id)] as const;
        } catch {
          return [task.id, null] as const;
        }
      }),
    );
    const next = { ...planStates.value };
    for (const [id, state] of results) {
      if (state) {
        next[id] = state;
      } else {
        delete next[id];
      }
    }
    planStates.value = next;
  }

  async function refreshDetail(id: string): Promise<void> {
    const bridge = tasksBridge();
    if (!bridge) {
      return;
    }
    try {
      const [detail, entries] = await Promise.all([bridge.get(id), bridge.journal(id)]);
      if (selectedId.value !== id) {
        return;
      }
      if (detail) {
        applyTask(detail.task);
        attempts.value = detail.attempts;
        queue.value = { ...queue.value, ...(detail.queue ? { [id]: detail.queue } : {}) };
      }
      journal.value = entries;
      error.value = "";
      await refreshPlanState(id);
    } catch (err) {
      fail(err);
    }
  }

  /** 事件订阅：首次 load 时绑定，页面卸载时 dispose */
  function ensureSubscriptions(): void {
    const bridge = tasksBridge();
    if (!bridge || unbindEvent) {
      return;
    }
    unbindEvent = bridge.onEvent((event) => {
      void load();
      if (event.taskId === selectedId.value) {
        void refreshDetail(event.taskId);
      }
    });
  }

  function dispose(): void {
    unbindEvent?.();
    unbindEvent = null;
  }

  async function load(): Promise<void> {
    const bridge = tasksBridge();
    if (!bridge) {
      return;
    }
    ensureSubscriptions();
    try {
      const result = await bridge.list();
      // 列表是权威快照：先丢掉已不存在任务的状态，再批量取计划状态
      const ids = new Set(result.tasks.map((task) => task.id));
      planStates.value = Object.fromEntries(
        Object.entries(planStates.value).filter(([id]) => ids.has(id)),
      );
      tasks.value = result.tasks;
      queue.value = result.queue;
      loaded.value = true;
      error.value = "";
      await refreshPlanStates(result.tasks);
    } catch (err) {
      fail(err);
    }
  }

  async function select(id: string): Promise<void> {
    selectedId.value = id;
    attempts.value = [];
    journal.value = [];
    await refreshDetail(id);
  }

  function clearSelection(): void {
    selectedId.value = null;
    attempts.value = [];
    journal.value = [];
  }

  async function create(input: TaskInput): Promise<{ task: Task } | { error: string }> {
    const bridge = tasksBridge();
    if (!bridge) {
      return { error: "window.vela.tasks unavailable" };
    }
    try {
      const result = await bridge.create(plain(input));
      if ("error" in result) {
        return { error: result.error };
      }
      applyTask(result);
      return { task: result };
    } catch (err) {
      return { error: fail(err) };
    }
  }

  async function update(id: string, patch: Partial<TaskInput>): Promise<string | null> {
    const bridge = tasksBridge();
    if (!bridge) {
      return "window.vela.tasks unavailable";
    }
    try {
      const result = await bridge.update({ id, ...plain(patch) });
      if ("error" in result) {
        return result.error;
      }
      applyTask(result);
      return null;
    } catch (err) {
      return fail(err);
    }
  }

  async function runNow(id: string): Promise<string | null> {
    const bridge = tasksBridge();
    if (!bridge) {
      return "window.vela.tasks unavailable";
    }
    try {
      const result = await bridge.runNow(id);
      if (!result.ok) {
        return result.error ?? "run failed";
      }
      await load();
      return null;
    } catch (err) {
      return fail(err);
    }
  }

  /** pause / resume / cancel / archive / unarchive / ack / accept 共用：返回新任务，失败给错误文案 */
  async function applyAction(
    id: string,
    action: (bridge: TasksBridge) => Promise<Task | null>,
  ): Promise<string | null> {
    const bridge = tasksBridge();
    if (!bridge) {
      return "window.vela.tasks unavailable";
    }
    try {
      const task = await action(bridge);
      if (task) {
        applyTask(task);
        if (task.id === selectedId.value) {
          await refreshDetail(task.id);
        }
      }
      return null;
    } catch (err) {
      return fail(err);
    }
  }

  const pause = (id: string) => applyAction(id, (bridge) => bridge.pause(id));
  const resume = (id: string) => applyAction(id, (bridge) => bridge.resume(id));
  const cancel = (id: string) => applyAction(id, (bridge) => bridge.cancel(id));
  const archive = (id: string) => applyAction(id, (bridge) => bridge.archive(id));
  const unarchive = (id: string) => applyAction(id, (bridge) => bridge.unarchive(id));
  const ack = (id: string) => applyAction(id, (bridge) => bridge.ack(id));
  const accept = (id: string) => applyAction(id, (bridge) => bridge.accept(id));
  const reject = (id: string, feedback: string) =>
    applyAction(id, (bridge) => bridge.reject(id, feedback));
  const decide = (id: string, approve: boolean, text?: string) =>
    applyAction(id, (bridge) => bridge.decide(id, approve, text));

  /**
   * 计划审批 / 重做这类命令被状态机拒绝时主进程返回 null（不带原因）。
   * 失败后回读最新列表，并给通用提示：UI 不保留与后端不一致的状态，也不编造拒绝原因。
   */
  async function refusedCommand(
    id: string,
    run: (bridge: TasksBridge) => Promise<Task | { error: string } | null>,
  ): Promise<string | null> {
    const bridge = tasksBridge();
    if (!bridge) {
      return "window.vela.tasks unavailable";
    }
    try {
      const task = await run(bridge);
      if (task && "error" in task) {
        // 主进程给了可读原因（stale / plan_missing / not_pending）：回读状态后透出
        await load();
        return `${i18n.global.t("tasks.actionRejected")}: ${task.error}`;
      }
      if (!task) {
        await load();
        return i18n.global.t("tasks.actionRejected");
      }
      applyTask(task);
      if (task.id === selectedId.value) {
        await refreshDetail(task.id);
      }
      return null;
    } catch (err) {
      return fail(err);
    }
  }

  /**
   * 批准计划：带上页面看到的那张计划卡的 attempt（expectedAttemptId），
   * 后端据此拒绝「卡片已过期还在点」的迟到批准。成功后不做乐观更新，只回读计划状态。
   */
  async function approvePlan(id: string): Promise<string | null> {
    const expectedAttemptId = planStates.value[id]?.attemptId;
    const error = await refusedCommand(id, (bridge) => bridge.approvePlan(id, expectedAttemptId));
    if (error === null) {
      await refreshPlanState(id);
    }
    return error;
  }

  /** 重做：后端只接受结束态；验收中先取消这一次（cancelled）再重做，避免按钮点了没反应 */
  async function redo(id: string): Promise<string | null> {
    const bridge = tasksBridge();
    if (!bridge) {
      return "window.vela.tasks unavailable";
    }
    if (tasks.value.find((task) => task.id === id)?.status === "awaiting_accept") {
      try {
        const cancelled = await bridge.cancel(id);
        if (!cancelled) {
          await load();
          return i18n.global.t("tasks.actionRejected");
        }
        applyTask(cancelled);
      } catch (err) {
        return fail(err);
      }
    }
    return refusedCommand(id, (target) => target.redo(id));
  }

  async function remove(id: string): Promise<string | null> {
    const bridge = tasksBridge();
    if (!bridge) {
      return "window.vela.tasks unavailable";
    }
    try {
      await bridge.remove(id);
      tasks.value = tasks.value.filter((task) => task.id !== id);
      const nextQueue = { ...queue.value };
      delete nextQueue[id];
      queue.value = nextQueue;
      if (selectedId.value === id) {
        clearSelection();
      }
      return null;
    } catch (err) {
      return fail(err);
    }
  }

  return {
    tasks,
    queue,
    selectedId,
    attempts,
    journal,
    loaded,
    error,
    selected,
    selectedAttempts,
    selectedJournal,
    selectedQueue,
    planStates,
    selectedPlanState,
    refreshPlanState,
    refreshPlanStates,
    load,
    select,
    clearSelection,
    refreshDetail,
    dispose,
    create,
    update,
    runNow,
    pause,
    resume,
    cancel,
    archive,
    unarchive,
    ack,
    accept,
    approvePlan,
    redo,
    reject,
    decide,
    remove,
  };
});
