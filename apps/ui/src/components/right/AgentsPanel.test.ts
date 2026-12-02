import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import AgentsPanel from "@/components/right/AgentsPanel.vue";
import { useAgentsStore } from "@/stores/agents";

import type { VueWrapper } from "@vue/test-utils";
import type { AgentNodeState } from "@zen/shared";

let pinia: ReturnType<typeof createPinia>;
let wrapper: VueWrapper | null = null;

function node(patch: Partial<AgentNodeState> = {}): AgentNodeState {
  return {
    id: "agent-1",
    sessionId: "s1",
    parentId: null,
    name: "helper",
    task: "实现登录页",
    status: "done",
    dependsOn: [],
    attempts: 1,
    maxAttempts: 1,
    log: [],
    ...patch,
  };
}

async function mountPanel(nodes: AgentNodeState[]): Promise<VueWrapper> {
  const store = useAgentsStore();
  store.ensureSession("s1");
  store.applySnapshot({ sessionId: "s1", agents: nodes, concurrency: { limit: 2, running: 0 } });
  wrapper = mount(AgentsPanel);
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  disposePinia(pinia);
  vi.unstubAllGlobals();
});

describe("AgentsPanel 专家标签", () => {
  it("专家指定了模型时同时显示专家名与模型名", async () => {
    const panel = await mountPanel([
      node({ expert: { id: "expert-1", name: "前端专家", model: "claude-sonnet-4" } }),
    ]);

    const text = panel.text();
    expect(text).toContain("前端专家");
    expect(text).toContain("claude-sonnet-4");
  });

  it("只指定专家不指定模型时只显示专家名", async () => {
    const panel = await mountPanel([node({ expert: { id: "expert-2", name: "运维专家" } })]);

    const text = panel.text();
    expect(text).toContain("运维专家");
    expect(text).not.toContain("claude");
  });

  it("没有专家时不渲染专家标签", async () => {
    const panel = await mountPanel([node()]);

    const text = panel.text();
    expect(text).toContain("helper");
    expect(text).not.toContain("专家：");
  });
});
