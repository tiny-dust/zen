import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

import DelegateCard from "@/components/chat/DelegateCard.vue";

import type { ToolPart } from "@/components/chat/tool-part";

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
    wrapper.unmount();
  });

  it("工具失败显示失败状态，详情入口打开右侧 Agents 面板", async () => {
    const wrapper = mount(DelegateCard, { props: { part: part({ state: "error", error: "并发已满" }) } });
    expect(wrapper.text()).toContain("失败");
    await wrapper.get(".delegate-detail").trigger("click");
    expect(ensureTab).toHaveBeenCalledWith("agents");
    wrapper.unmount();
  });
});
