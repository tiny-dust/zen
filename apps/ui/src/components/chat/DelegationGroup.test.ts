import { mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import DelegationGroup from "@/components/chat/DelegationGroup.vue";
import { useAgentsStore } from "@/stores/agents";

import type { AgentNode } from "@/stores/agents";
import type { ToolPart } from "./tool-part";

// 粒子引擎换成可断言的替身：只验证组件何时该画、何时该停
const dispatch = vi.fn();
const converge = vi.fn();
const setStates = vi.fn();
const wake = vi.fn();
const dispose = vi.fn();
let reduced = false;

vi.mock("@/components/chat/delegation-particles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/chat/delegation-particles")>();
  return {
    ...actual,
    reducedMotion: () => reduced,
    DelegationParticles: class {
      dispatch = dispatch;
      converge = converge;
      setStates = setStates;
      wake = wake;
      dispose = dispose;
    },
  };
});

afterEach(() => {
  vi.clearAllMocks();
  reduced = false;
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

describe("DelegationGroup 委派扇出", () => {
  it("多个委派共享一个主会话核心节点", () => {
    const wrapper = mount(DelegationGroup, { props: { parts: [delegate("a"), delegate("b")] } });
    expect(wrapper.findAll(".delegation-core")).toHaveLength(1);
    expect(wrapper.findAll("[data-delegation-card]")).toHaveLength(2);
    expect(wrapper.get(".delegation-fanout").attributes("data-single")).toBeUndefined();
    expect(wrapper.get(".delegation-fanout").attributes("aria-label")).toBe("委派给 2 个智能体");
    wrapper.unmount();
  });

  it("单个委派标 data-single，仍只有一个核心节点", () => {
    const wrapper = mount(DelegationGroup, { props: { parts: [delegate("a")] } });
    expect(wrapper.findAll(".delegation-core")).toHaveLength(1);
    expect(wrapper.findAll("[data-delegation-card]")).toHaveLength(1);
    expect(wrapper.get(".delegation-fanout").attributes("data-single")).toBe("true");
    // 单条没有汇总文案
    expect(wrapper.text()).not.toContain("个执行中");
    wrapper.unmount();
  });

  it("历史记录（fresh=false）不重播派发动画", () => {
    const wrapper = mount(DelegationGroup, {
      props: { parts: [delegate("a"), delegate("b")], fresh: false },
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(wrapper.get(".delegation-caller").attributes("data-flash")).toBeUndefined();
    // 状态仍然同步给画布，只是不放粒子
    expect(setStates).toHaveBeenCalled();
    wrapper.unmount();
  });

  it("流式新派发（fresh=true）逐条 outward 并闪光", async () => {
    const wrapper = mount(DelegationGroup, { props: { parts: [delegate("a"), delegate("b")], fresh: true } });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith([0, 1]);
    // 闪光在挂载后置位，等一次渲染刷新生效
    await nextTick();
    expect(wrapper.get(".delegation-caller").attributes("data-flash")).toBe("true");
    // 卡片同样带 fresh 标记，让新卡入场
    expect(wrapper.get("[data-delegation-card]").attributes("data-fresh")).toBe("true");
    wrapper.unmount();
  });

  it("fresh=true 之后再加入卡片只派发新的一条", async () => {
    const wrapper = mount(DelegationGroup, { props: { parts: [delegate("a")], fresh: true } });
    dispatch.mockClear();
    await wrapper.setProps({ parts: [delegate("a"), delegate("b")] });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith([1]);
    wrapper.unmount();
  });

  it("减少动态偏好下不启动派发粒子与闪光", () => {
    reduced = true;
    const wrapper = mount(DelegationGroup, { props: { parts: [delegate("a")], fresh: true } });
    expect(dispatch).not.toHaveBeenCalled();
    expect(wrapper.get(".delegation-caller").attributes("data-flash")).toBeUndefined();
    wrapper.unmount();
  });

  it("全部结束后向核心回流一次", async () => {
    useAgentsStore().nodes = [node("a", "running"), node("b", "running")];
    const wrapper = mount(DelegationGroup, {
      props: { parts: [delegate("a"), delegate("b")], fresh: false },
    });
    expect(wrapper.get(".delegation-caller").attributes("data-mood")).toBe("running");

    useAgentsStore().nodes = [node("a", "done"), node("b", "done")];
    await nextTick();
    expect(wrapper.get(".delegation-caller").attributes("data-mood")).toBe("completed");
    expect(converge).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("多委派状态摘要只数真实状态", () => {
    useAgentsStore().nodes = [node("a", "running"), node("b", "done")];
    const wrapper = mount(DelegationGroup, {
      props: { parts: [delegate("a"), delegate("b")], fresh: false },
    });
    expect(wrapper.get(".delegation-caller").text()).toContain("1 个执行中");
    expect(wrapper.get(".delegation-caller").text()).toContain("1 个已完成");
    wrapper.unmount();
  });

  it("卸载时释放画布引擎", () => {
    const wrapper = mount(DelegationGroup, { props: { parts: [delegate("a")] } });
    wrapper.unmount();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
