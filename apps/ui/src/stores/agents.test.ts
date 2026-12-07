import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { subAgentControlMessage, useAgentsStore } from "@/stores/agents";

import type { AgentNodeState } from "@zen/shared";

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
    vi.stubGlobal("zen", { agent: { cancelSubAgent, retrySubAgent } });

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
    vi.stubGlobal("zen", { agent: { cancelSubAgent } });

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
    vi.stubGlobal("zen", { agent: { retrySubAgent: vi.fn() } });

    const result = await store.cancel(agent);

    expect(result.ok).toBe(false);
    expect(result.code).toBe("unsupported");
    expect(store.cancelStateOf(agent)?.phase).toBe("cleanup_failed");
    expect(subAgentControlMessage(result)).toContain("不支持取消");
  });

  it("节点到达终态后清掉取消态，重试不再被拦住", async () => {
    const { store, agent } = mountRunning();
    const cancelSubAgent = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("zen", { agent: { cancelSubAgent } });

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
    vi.stubGlobal("zen", { agent: { retrySubAgent } });

    const result = await store.retry(node({ status: "cancelled" }));

    expect(result.ok).toBe(false);
    expect(result.code).toBe("cancel_in_progress");
    expect(subAgentControlMessage(result)).toContain("清理中");
  });
});
