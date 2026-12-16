import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import AgentsPanel from "@/components/right/AgentsPanel.vue";
import { useAgentsStore } from "@/stores/agents";

import type { VueWrapper } from "@vue/test-utils";
import type { AgentNodeState } from "@vela/shared";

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

describe("AgentsPanel 子任务取消入口", () => {
  const cancelButton = (panel: VueWrapper) => panel.find('button[aria-label="取消子任务"]');

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("运行中的子 Agent 显示取消入口，取消在途时禁用并切换文案", async () => {
    const panel = await mountPanel([node({ status: "running" })]);
    const store = useAgentsStore();
    expect(cancelButton(panel).exists()).toBe(true);
    expect(cancelButton(panel).attributes("disabled")).toBeUndefined();
    expect(cancelButton(panel).text()).toContain("取消");

    let finishCancel: ((value: { ok: boolean }) => void) | undefined;
    vi.stubGlobal("vela", {
      agent: {
        cancelSubAgent: () =>
          new Promise<{ ok: boolean }>((resolve) => {
            finishCancel = resolve;
          }),
      },
    });
    void store.cancel(store.nodes[0]!);
    await flushPromises();

    const pending = cancelButton(panel);
    expect(pending.exists()).toBe(true);
    expect(pending.attributes("disabled")).toBeDefined();
    expect(pending.text()).toContain("取消中");

    finishCancel?.({ ok: true });
    await flushPromises();
  });

  it("清理失败展示真实原因，不用成功样式", async () => {
    const panel = await mountPanel([node({ status: "running" })]);
    const store = useAgentsStore();
    vi.stubGlobal("vela", {
      agent: {
        cancelSubAgent: async () => ({
          ok: false,
          code: "cleanup_failed",
          error: "执行未确认停止",
        }),
      },
    });

    await store.cancel(store.nodes[0]!);
    await flushPromises();

    const alert = panel.find('[role="alert"]');
    expect(alert.exists()).toBe(true);
    expect(alert.text()).toContain("执行未确认停止");
  });

  it("重试被拒时展示原因，不静默", async () => {
    const panel = await mountPanel([node({ status: "cancelled" })]);
    vi.stubGlobal("vela", {
      agent: {
        retrySubAgent: async () => ({
          ok: false,
          code: "cancel_in_progress",
          error: "上一次执行仍在清理中，请等取消完成后再重试",
        }),
      },
    });

    await panel.find('button[aria-label="重试子 Agent"]').trigger("click");
    await flushPromises();

    const alert = panel.find('[role="alert"]');
    expect(alert.exists()).toBe(true);
    expect(alert.text()).toContain("清理中");
  });
});

describe("AgentsPanel 会话结束后不残留运行中", () => {
  it("running 节点随会话终态收口为 ended：不再显示运行中，改为「已结束 · 未收到终态」", async () => {
    const panel = await mountPanel([node({ status: "running" })]);
    expect(panel.text()).toContain("运行中");

    useAgentsStore().settleRun("s1");
    await flushPromises();

    const text = panel.text();
    expect(text).not.toContain("运行中");
    expect(text).toContain("已结束");
    // 说明同时进消息流，不只是改状态标签
    expect(text).toContain("没有收到这个子任务的终态");
    // 运行中的取消入口随终态消失
    expect(panel.find('button[aria-label="取消子任务"]').exists()).toBe(false);
  });

  it("真实终态（done）的节点不受收口影响，仍显示完成", async () => {
    const panel = await mountPanel([node({ status: "done", result: "做完了" })]);

    useAgentsStore().settleRun("s1");
    await flushPromises();

    const text = panel.text();
    expect(text).toContain("完成");
    expect(text).not.toContain("已结束");
  });
});

it("从任务列表切换时只显示所选任务的详情，过程默认收起", async () => {
  const panel = await mountPanel([
    node({ result: "首个结果", transcript: [{ id: "first", kind: "reasoning", text: "正在分析", t: 1 }] }),
    node({ id: "other", name: "review", task: "复核", result: "第二个结果" }),
  ]);
  expect(panel.text()).toContain("首个结果");
  expect(panel.text()).not.toContain("正在分析");
  await panel.get('[data-slot="collapsible-trigger"]').trigger("click");
  await flushPromises();
  expect(panel.text()).toContain("正在分析");
  await panel.get('button[aria-pressed="false"]').trigger("click");
  expect(panel.text()).toContain("第二个结果");
  expect(panel.text()).not.toContain("首个结果");
});
