import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { subAgentControlMessage, useAgentsStore } from "@/stores/agents";

import type { AgentNodeState } from "@vela/shared";

let pinia: ReturnType<typeof createPinia>;

function node(patch: Partial<AgentNodeState> = {}): AgentNodeState {
  return {
    id: "agent-1",
    sessionId: "s1",
    parentId: null,
    name: "helper",
    task: "实现登录页",
    status: "running",
    dependsOn: [],
    attempts: 1,
    maxAttempts: 1,
    log: [],
    ...patch,
  };
}

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
});

afterEach(() => {
  disposePinia(pinia);
  vi.unstubAllGlobals();
});

describe("agents store 专家字段", () => {
  it("快照事件保留 expert", () => {
    const store = useAgentsStore();
    store.ensureSession("s1");
    store.applySnapshot({
      sessionId: "s1",
      agents: [node({ expert: { id: "expert-1", name: "前端专家", model: "m1" } })],
      concurrency: { limit: 2, running: 1 },
    });

    expect(store.nodes[0]?.expert).toEqual({ id: "expert-1", name: "前端专家", model: "m1" });
  });

  it("状态事件没带 expert 时沿用已有快照，不丢失标签", () => {
    const store = useAgentsStore();
    store.ensureSession("s1");
    store.applySnapshot({
      sessionId: "s1",
      agents: [node({ expert: { id: "expert-1", name: "前端专家" } })],
      concurrency: { limit: 2, running: 1 },
    });

    store.applyStatus({
      sessionId: "s1",
      agent: node({ status: "done", result: "完成" }),
      concurrency: { limit: 2, running: 0 },
    });

    expect(store.nodes[0]?.status).toBe("done");
    expect(store.nodes[0]?.expert?.name).toBe("前端专家");
  });

  it("状态事件带了新 expert 时以事件为准", () => {
    const store = useAgentsStore();
    store.ensureSession("s1");
    store.applySnapshot({
      sessionId: "s1",
      agents: [node({ expert: { id: "expert-1", name: "前端专家" } })],
      concurrency: { limit: 2, running: 1 },
    });

    store.applyStatus({
      sessionId: "s1",
      agent: node({
        status: "running",
        expert: { id: "expert-2", name: "后端专家", model: "m2" },
      }),
      concurrency: { limit: 2, running: 1 },
    });

    expect(store.nodes[0]?.expert).toEqual({ id: "expert-2", name: "后端专家", model: "m2" });
  });
});

describe("agents store 子任务取消与重试互斥", () => {
  function mountRunning() {
    const store = useAgentsStore();
    store.ensureSession("s1");
    store.applySnapshot({
      sessionId: "s1",
      agents: [node({ status: "running" })],
      concurrency: { limit: 2, running: 1 },
    });
    return { store, agent: store.nodes[0]! };
  }

  it("取消在途时本地拒绝重试：不落 IPC，原因码可辨认", async () => {
    const { store, agent } = mountRunning();
    let finishCancel: ((value: { ok: boolean }) => void) | undefined;
    const cancelSubAgent = vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          finishCancel = resolve;
        }),
    );
    const retrySubAgent = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("vela", { agent: { cancelSubAgent, retrySubAgent } });

    const pendingCancel = store.cancel(agent);
    expect(store.cancelStateOf(agent)?.phase).toBe("cancelling");

    const rejected = await store.retry(node({ status: "cancelled" }));
    expect(rejected.ok).toBe(false);
    expect(rejected.code).toBe("cancel_in_progress");
    expect(subAgentControlMessage(rejected)).toContain("清理中");
    expect(retrySubAgent).not.toHaveBeenCalled();

    finishCancel?.({ ok: true });
    await expect(pendingCancel).resolves.toEqual({ ok: true });
    // 已取消：不再重复下发取消
    expect(store.cancelStateOf(agent)?.phase).toBe("cancelled");
    expect(store.canCancel(agent)).toBe(false);
  });

  it("清理失败：保留失败态与真实原因（不是成功样式）", async () => {
    const { store, agent } = mountRunning();
    const cancelSubAgent = vi.fn(async () => ({
      ok: false,
      code: "cleanup_failed",
      error: "执行未确认停止",
    }));
    vi.stubGlobal("vela", { agent: { cancelSubAgent } });

    const result = await store.cancel(agent);

    expect(result.ok).toBe(false);
    expect(result.code).toBe("cleanup_failed");
    expect(store.cancelStateOf(agent)).toMatchObject({
      phase: "cleanup_failed",
      code: "cleanup_failed",
    });
    expect(subAgentControlMessage(result)).toContain("执行未确认停止");
  });

  it("preload 未暴露取消通道：如实报不支持，不假装已停止", async () => {
    const { store, agent } = mountRunning();
    vi.stubGlobal("vela", { agent: { retrySubAgent: vi.fn() } });

    const result = await store.cancel(agent);

    expect(result.ok).toBe(false);
    expect(result.code).toBe("unsupported");
    expect(store.cancelStateOf(agent)?.phase).toBe("cleanup_failed");
    expect(subAgentControlMessage(result)).toContain("不支持取消");
  });

  it("节点到达终态后清掉取消态，重试不再被拦住", async () => {
    const { store, agent } = mountRunning();
    const cancelSubAgent = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("vela", { agent: { cancelSubAgent } });

    await store.cancel(agent);
    expect(store.canRetry(agent)).toBe(false);

    store.applyStatus({
      sessionId: "s1",
      agent: node({ status: "cancelled" }),
      concurrency: { limit: 2, running: 0 },
    });

    const current = store.nodes[0]!;
    expect(store.cancelStateOf(current)).toBeNull();
    expect(store.canRetry(current)).toBe(true);
    expect(store.canCancel(current)).toBe(false);
  });

  it("桌面拒绝重试：原因码原样返回，不静默", async () => {
    const { store } = mountRunning();
    const retrySubAgent = vi.fn(async () => ({
      ok: false,
      code: "cancel_in_progress",
      error: "上一次执行仍在清理中，请等取消完成后再重试",
    }));
    vi.stubGlobal("vela", { agent: { retrySubAgent } });

    const result = await store.retry(node({ status: "cancelled" }));

    expect(result.ok).toBe(false);
    expect(result.code).toBe("cancel_in_progress");
    expect(subAgentControlMessage(result)).toContain("清理中");
  });
});

describe("agents store 会话终态收口", () => {
  function mount(nodes: AgentNodeState[]) {
    const store = useAgentsStore();
    store.ensureSession("s1");
    store.applySnapshot({
      sessionId: "s1",
      agents: nodes,
      concurrency: { limit: 3, running: 2 },
    });
    return store;
  }

  it("会话 done(stop) 收口：仍在推进的节点变 ended，不再显示运行中，也不谎报成功", () => {
    const store = mount([
      node({ id: "a1", status: "running" }),
      node({ id: "a2", status: "queued" }),
      node({ id: "a3", status: "waiting_deps" }),
      node({ id: "a4", status: "waiting_user", waitingUser: true }),
    ]);

    store.settleRun("s1");

    expect(store.nodes.map((item) => item.status)).toEqual([
      "ended",
      "ended",
      "ended",
      "ended",
    ]);
    // 不再占并发槽、不再等回答
    expect(store.running).toBe(0);
    expect(store.nodes.every((item) => item.waitingUser === false)).toBe(true);
    // 终态时间与说明都能落到面板上
    expect(store.nodes[0]?.endedAt).toBeTypeOf("number");
    expect(store.nodes[0]?.log.at(-1)?.text).toContain("终态");
    // 取消/重试入口按现有规则关闭：ended 既不能取消也不可重试
    expect(store.canCancel(store.nodes[0]!)).toBe(false);
    expect(store.canRetry(store.nodes[0]!)).toBe(false);
  });

  it("子任务真实终态不被收口覆盖", () => {
    const store = mount([
      node({ id: "a1", status: "done", result: "完成" }),
      node({ id: "a2", status: "error", error: "失败" }),
      node({ id: "a3", status: "cancelled" }),
      node({ id: "a4", status: "running" }),
    ]);
    const logCounts = store.nodes.map((item) => item.log.length);

    store.settleRun("s1");

    expect(store.nodes.map((item) => item.status)).toEqual([
      "done",
      "error",
      "cancelled",
      "ended",
    ]);
    // 真实终态节点原样保留（连日志都不追加）
    expect(store.nodes.slice(0, 3).map((item) => item.log.length)).toEqual(logCounts.slice(0, 3));
  });

  it("重复收口幂等：已 ended 的节点不再追加说明", () => {
    const store = mount([node({ id: "a1", status: "running" })]);
    store.settleRun("s1");
    const after = store.nodes[0]?.log.length ?? 0;

    store.settleRun("s1");

    expect(store.nodes[0]?.status).toBe("ended");
    expect(store.nodes[0]?.log.length).toBe(after);
  });

  it("后台会话收口落桶：切回该会话不残留运行中", () => {
    const store = mount([node({ id: "a1", status: "running" })]);
    store.ensureSession("s2");

    store.settleRun("s1");
    expect(store.nodes).toHaveLength(0);

    store.ensureSession("s1");
    expect(store.nodes[0]?.status).toBe("ended");
  });

  it("切会话后旧树不残留在当前视图", () => {
    const store = mount([node({ id: "a1", status: "running" })]);

    store.ensureSession("s2");

    expect(store.nodes).toHaveLength(0);
    expect(store.sessionId).toBe("s2");
  });

  it("会话被删除：dropSession 丢弃该会话的树", () => {
    const store = mount([node({ id: "a1", status: "running" })]);
    store.ensureSession("s2");
    store.dropSession("s1");

    store.ensureSession("s1");
    expect(store.nodes).toHaveLength(0);
    expect(store.running).toBe(0);
  });
});
