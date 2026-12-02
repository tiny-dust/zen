import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useAgentsStore } from "@/stores/agents";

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
