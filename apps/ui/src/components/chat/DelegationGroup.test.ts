import { mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import DelegationGroup from "@/components/chat/DelegationGroup.vue";
import { useAgentsStore } from "@/stores/agents";

import type { AgentNode } from "@/stores/agents";
import type { ToolPart } from "./tool-part";

const ensureTab = vi.hoisted(() => vi.fn());
vi.mock("@/stores/right-panel", () => ({ useRightPanelStore: () => ({ ensureTab }) }));

afterEach(() => {
  vi.clearAllMocks();
  useAgentsStore().nodes = [];
});

function delegate(id: string, status = "running"): ToolPart {
  return {
    type: "tool",
    toolCallId: `spawn-${id}`,
    toolName: "spawnAgent",
    state: "ok",
    args: { name: `${id} 专家`, task: `处理 ${id}` },
    output: { id, status },
  };
}

function node(id: string, status: AgentNode["status"]): AgentNode {
  return {
    id,
    sessionId: "s1",
    parentId: null,
    name: `${id} 专家`,
    task: `处理 ${id}`,
    status,
    dependsOn: [],
    attempts: 1,
    maxAttempts: 1,
    log: [],
  };
}

describe("DelegationGroup 委派摘要", () => {
  it("连续派发默认仅显示总数与状态，展开可以定位子任务，原始任务始终不进入摘要", async () => {
    const wrapper = mount(DelegationGroup, { props: { fresh: true, parts: [delegate("a"), delegate("b")] } });
    const trigger = wrapper.get(".delegation-trigger");
    expect(wrapper.text()).toBe("2 个 Agent 开始工作");
    expect(trigger.attributes("aria-expanded")).toBe("false");
    expect(wrapper.find("canvas").exists()).toBe(false);
    expect(wrapper.find(".delegation-item").exists()).toBe(false);
    await trigger.trigger("click");
    expect(wrapper.emitted("review")).toHaveLength(1);
    const rows = wrapper.findAll(".delegation-item");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.text()).toContain("a 专家");
    expect(wrapper.text()).not.toContain("处理 a");
    useAgentsStore().nodes = [node("b", "running")];
    await nextTick();
    await rows[1]!.trigger("click");
    expect(useAgentsStore().selectedId).toBe("b");
    expect(ensureTab).toHaveBeenCalledWith("agents");
    await trigger.trigger("click");
    expect(trigger.attributes("aria-expanded")).toBe("false");
    wrapper.unmount();
  });

  it("历史回执不当作仍在执行，无实时节点时不打开空面板", async () => {
    const wrapper = mount(DelegationGroup, { props: { parts: [delegate("a"), delegate("b", "queued")] } });
    expect(wrapper.text()).toBe("2 个 Agent 已派发");
    await wrapper.get(".delegation-trigger").trigger("click");
    expect(wrapper.get(".delegation-item").attributes("disabled")).toBeDefined();
    const parts = ["a", "b"].map(id => ({ ...delegate(id), output: { started: false, reason: "请回答待定问题" } }));
    await wrapper.setProps({ parts });
    expect(wrapper.text().split("请回答待定问题")).toHaveLength(2);
    wrapper.unmount();
  });

  it("实时状态覆盖派发快照，保留用户展开选择，等待回答和失败可见", async () => {
    const wrapper = mount(DelegationGroup, { props: { fresh: true, parts: [delegate("a"), delegate("b", "queued")] } });
    const trigger = wrapper.get(".delegation-trigger");
    expect(trigger.text()).toContain("1 个排队中");
    await trigger.trigger("click");
    const agents = useAgentsStore();
    agents.nodes = [node("a", "done"), node("b", "waiting_user")];
    await nextTick();
    expect(trigger.text()).toBe("2 个 Agent · 1 个等待回答 · 1 个已完成");
    expect(trigger.attributes("aria-expanded")).toBe("true");
    agents.nodes = [node("a", "done"), node("b", "error")];
    await nextTick();
    expect(trigger.text()).toContain("1 个失败");
    agents.nodes = [node("a", "done"), node("b", "done")];
    await nextTick();
    expect(trigger.text()).toBe("2 个 Agent 已完成");
    wrapper.unmount();
  });

  it("派发请求执行中、未通过讨论决策或回执缺状态时，不宣称已开始或已完成", async () => {
    const part = delegate("a");
    const wrapper = mount(DelegationGroup, { props: { fresh: true, parts: [{ ...part, state: "running", output: undefined }] } });
    expect(wrapper.text()).toBe("1 个 Agent 派发中");
    await wrapper.setProps({ parts: [{ ...part, output: { started: false } }] });
    expect(wrapper.text()).toBe("1 个 Agent 未启动");
    await wrapper.get(".delegation-trigger").trigger("click");
    expect(wrapper.get(".delegation-item").attributes("disabled")).toBeDefined();
    await wrapper.setProps({ parts: [{ ...part, output: { id: "a" } }] });
    expect(wrapper.get(".delegation-trigger").text()).toBe("1 个 Agent 已派发");
    wrapper.unmount();
  });
});
