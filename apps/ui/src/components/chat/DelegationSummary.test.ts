import { mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import DelegationSummary from "@/components/chat/DelegationSummary.vue";
import { useAgentsStore } from "@/stores/agents";

import type { AgentNode } from "@/stores/agents";

const ensureTab = vi.hoisted(() => vi.fn());
vi.mock("@/stores/right-panel", () => ({ useRightPanelStore: () => ({ ensureTab }) }));

function node(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: "a1",
    sessionId: "s1",
    parentId: null,
    name: "前端专家",
    task: "对齐消息列表视觉\n顺带收一下间距",
    status: "running",
    dependsOn: [],
    attempts: 1,
    maxAttempts: 1,
    log: [],
    ...overrides,
  };
}

/** 折叠行 = 汇总卡里唯一的一级按钮（详情按钮在展开列表内） */
function toggleOf(wrapper: ReturnType<typeof mount>) {
  return wrapper.get("[data-delegation-summary] > div > button");
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("DelegationSummary 派发汇总", () => {
  it("没有派发时整块不渲染", () => {
    const wrapper = mount(DelegationSummary);
    expect(wrapper.find("[data-delegation-summary]").exists()).toBe(false);
    expect(wrapper.text()).toBe("");
    wrapper.unmount();
  });

  it("折叠态：显示已派发总数与各状态计数，任务列表不可见", () => {
    useAgentsStore().nodes = [
      node({ id: "a1", status: "running" }),
      node({ id: "a2", status: "waiting_user" }),
      node({ id: "a3", status: "done" }),
    ];
    const wrapper = mount(DelegationSummary);

    const toggle = toggleOf(wrapper);
    expect(toggle.text()).toContain("已派发 3");
    // 只显示计数大于 0 的状态
    expect(toggle.text()).toContain("执行中 1");
    expect(toggle.text()).toContain("待你回答 1");
    expect(toggle.text()).toContain("已完成 1");
    expect(toggle.text()).not.toContain("失败");
    // 计数带读屏可读的完整句子
    expect(toggle.text()).toContain("1 个执行中");

    expect(toggle.attributes("aria-expanded")).toBe("false");
    expect(wrapper.find("#delegation-summary-list").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("对齐消息列表视觉");
    wrapper.unmount();
  });

  it("点击折叠行展开任务列表，再点收起", async () => {
    useAgentsStore().nodes = [node({ status: "running" })];
    const wrapper = mount(DelegationSummary);
    const toggle = toggleOf(wrapper);

    await toggle.trigger("click");
    expect(toggle.attributes("aria-expanded")).toBe("true");
    const list = wrapper.get("#delegation-summary-list");
    // 专家名 + 任务第一行 + 状态词
    expect(list.text()).toContain("前端专家");
    expect(list.text()).toContain("对齐消息列表视觉");
    expect(list.text()).not.toContain("顺带收一下间距");
    expect(list.text()).toContain("执行中");

    await toggle.trigger("click");
    expect(toggle.attributes("aria-expanded")).toBe("false");
    expect(wrapper.find("#delegation-summary-list").exists()).toBe(false);
    wrapper.unmount();
  });

  it("nodes 更新不改变用户选定的展开/收起状态", async () => {
    useAgentsStore().nodes = [node({ id: "a1" })];
    const wrapper = mount(DelegationSummary);
    const toggle = toggleOf(wrapper);

    // 折叠时新增一条 → 仍折叠
    useAgentsStore().nodes = [node({ id: "a1" }), node({ id: "a2", status: "done" })];
    await nextTick();
    expect(toggle.attributes("aria-expanded")).toBe("false");
    expect(toggle.text()).toContain("已派发 2");

    // 展开后再新增 → 仍展开
    await toggle.trigger("click");
    useAgentsStore().nodes = [
      node({ id: "a1" }),
      node({ id: "a2", status: "done" }),
      node({ id: "a3", status: "waiting_user" }),
    ];
    await nextTick();
    expect(toggle.attributes("aria-expanded")).toBe("true");
    expect(wrapper.findAll("#delegation-summary-list li")).toHaveLength(3);
    wrapper.unmount();
  });

  it("同一专家的两个任务算两次派发，计数不合并", async () => {
    const expert = { id: "e1", name: "前端专家" };
    useAgentsStore().nodes = [
      node({ id: "a1", expert, task: "任务一" }),
      node({ id: "a2", expert, task: "任务二", status: "done" }),
    ];
    const wrapper = mount(DelegationSummary);

    const toggle = toggleOf(wrapper);
    expect(toggle.text()).toContain("已派发 2");
    expect(toggle.text()).toContain("执行中 1");
    expect(toggle.text()).toContain("已完成 1");

    await toggle.trigger("click");
    const rows = wrapper.findAll("#delegation-summary-list li");
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.text())).toEqual([
      expect.stringContaining("任务一"),
      expect.stringContaining("任务二"),
    ]);
    wrapper.unmount();
  });

  it("点详情打开右侧 Agents 面板并选中该节点", async () => {
    const agents = useAgentsStore();
    agents.nodes = [node({ id: "a1" })];
    const wrapper = mount(DelegationSummary);

    await toggleOf(wrapper).trigger("click");
    await wrapper.get("#delegation-summary-list li button").trigger("click");

    expect(ensureTab).toHaveBeenCalledWith("agents");
    expect(agents.selectedId).toBe("a1");
    wrapper.unmount();
  });
});
