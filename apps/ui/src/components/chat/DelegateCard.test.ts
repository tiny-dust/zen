import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

import DelegateCard from "@/components/chat/DelegateCard.vue";
import { useAgentsStore } from "@/stores/agents";

import type { ToolPart } from "@/components/chat/tool-part";
import type { AgentNode } from "@/stores/agents";

const ensureTab = vi.hoisted(() => vi.fn());
vi.mock("@/stores/right-panel", () => ({ useRightPanelStore: () => ({ ensureTab }) }));

function part(overrides: Partial<ToolPart> = {}): ToolPart {
  return {
    type: "tool",
    toolCallId: "spawn-1",
    toolName: "spawnAgent",
    state: "ok",
    args: { name: "前端专家", task: "对齐消息列表视觉\n顺带收一下间距" },
    ...overrides,
  };
}

describe("DelegateCard 委派卡", () => {
  it("派发中：显示标题与派发状态，未返回结果时不编造专家行", () => {
    const wrapper = mount(DelegateCard, { props: { part: part({ state: "input-streaming" }) } });
    expect(wrapper.text()).toContain("委派智能体");
    expect(wrapper.text()).toContain("派发中");
    expect(wrapper.text()).toContain("前端专家");
    // 任务摘要只留第一行
    expect(wrapper.text()).toContain("对齐消息列表视觉");
    expect(wrapper.text()).not.toContain("顺带收一下间距");
    expect(wrapper.find(".delegate-expert").exists()).toBe(false);
    // data-state 驱动视觉：派发中按执行中处理
    expect(wrapper.get("[data-delegation-card]").attributes("data-state")).toBe("running");
    wrapper.unmount();
  });

  it("结果里的子 Agent 状态与专家名照实渲染", () => {
    const wrapper = mount(DelegateCard, {
      props: {
        part: part({ output: { id: "a1", name: "前端专家", status: "waiting_user", expert: { id: "e1", name: "前端" } } }),
      },
    });
    expect(wrapper.text()).toContain("等待回答");
    expect(wrapper.find(".delegate-expert").text()).toBe("前端");
    expect(wrapper.get("[data-delegation-card]").attributes("data-state")).toBe("awaiting");
    wrapper.unmount();
  });

  it("没有实时节点时：不显示耗时与模型，无结果则不渲染结果区", () => {
    const wrapper = mount(DelegateCard, {
      props: {
        part: part({
          output: { id: "a1", name: "前端专家", status: "queued", expert: { id: "e1", name: "前端" } },
        }),
      },
    });
    expect(wrapper.find(".delegate-expert").text()).toBe("前端");
    expect(wrapper.get("[data-delegation-card]").attributes("data-state")).toBe("queued");
    expect(wrapper.find(".delegate-duration").exists()).toBe(false);
    expect(wrapper.find(".delegate-model").exists()).toBe(false);
    expect(wrapper.find(".delegate-result").exists()).toBe(false);
    wrapper.unmount();
  });

  it("有实时节点时：实际模型、耗时与结果首行照实渲染，状态跟节点走", () => {
    const startedAt = new Date(2026, 0, 2, 9, 5).getTime();
    const node: AgentNode = {
      id: "a1",
      sessionId: "s1",
      parentId: null,
      name: "前端专家",
      task: "对齐消息列表视觉",
      status: "done",
      dependsOn: [],
      attempts: 1,
      maxAttempts: 2,
      startedAt,
      endedAt: startedAt + 65_000,
      result: "样式已对齐\n窄屏也补了",
      log: [],
      expert: { id: "e1", name: "前端", model: "claude-sonnet-4" },
    };
    useAgentsStore().nodes = [node];

    const wrapper = mount(DelegateCard, {
      props: { part: part({ output: { id: "a1", name: "前端专家", status: "queued" } }) },
    });
    // 状态跟实时节点走：派发时结果是 queued，但节点已完成
    expect(wrapper.text()).toContain("已完成");
    expect(wrapper.get("[data-delegation-card]").attributes("data-state")).toBe("completed");
    expect(wrapper.get(".delegate-model").text()).toBe("claude-sonnet-4");
    expect(wrapper.get(".delegate-duration").text()).toBe("1 分 05 秒");
    // 只显示结果首行，多行以省略号提示详情里有全文
    expect(wrapper.get(".delegate-result-text").text()).toBe("样式已对齐…");
    wrapper.unmount();
  });

  it("工具失败显示失败状态，详情入口打开右侧 Agents 面板", async () => {
    const wrapper = mount(DelegateCard, { props: { part: part({ state: "error", error: "并发已满" }) } });
    expect(wrapper.text()).toContain("失败");
    expect(wrapper.get("[data-delegation-card]").attributes("data-state")).toBe("failed");
    await wrapper.get(".delegate-detail").trigger("click");
    expect(ensureTab).toHaveBeenCalledWith("agents");
    wrapper.unmount();
  });
});
