import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";

import ToolCallGroup from "./ToolCallGroup.vue";
import ToolCallRow from "./ToolCallRow.vue";
import type { ToolPart } from "./tool-part";

const revealFile = vi.hoisted(() => vi.fn());
vi.mock("@/stores/right-panel", () => ({ useRightPanelStore: () => ({ revealFile }) }));
afterEach(() => vi.clearAllMocks());

const terminal: ToolPart = {
  type: "tool", toolCallId: "terminal", toolName: "runTerminal", state: "ok",
  args: { command: "pnpm test\npnpm build", cwd: "/workspace" }, output: "all checks passed",
};

function visibleDetails(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAll("pre").filter((node) => node.isVisible());
}

describe("ToolCallGroup", () => {
  it("keeps current progress and failures visible while completed records stay collapsed", async () => {
    const wrapper = mount(ToolCallGroup, { props: { tools: [terminal, {
      ...terminal, toolCallId: "live", state: "running", message: "正在执行类型检查",
    }] } });
    expect(wrapper.get(".tool-group-trigger").attributes("aria-expanded")).toBe("false");
    expect(wrapper.text()).toContain("正在执行类型检查");
    expect(wrapper.findAll(".tool-row")).toHaveLength(1);
    expect(visibleDetails(wrapper)).toHaveLength(0);
    await wrapper.setProps({ tools: [terminal, {
      ...terminal, toolCallId: "live", state: "error", error: "类型检查退出：找不到模块",
    }] });
    expect(wrapper.text()).toContain("类型检查退出：找不到模块");
    expect(wrapper.findAll(".tool-row")).toHaveLength(1);
    await wrapper.setProps({ tools: [terminal] });
    expect(wrapper.find(".tool-row").exists()).toBe(false);
    wrapper.unmount();
  });

  it.each(["awaiting-approval", "cancelled", "interrupted", "denied"] as const)("keeps %s tools visible without expanding completed records", (state) => {
    const wrapper = mount(ToolCallGroup, { props: { tools: [terminal, {
      ...terminal, toolCallId: "attention", state, output: undefined,
    }] } });
    expect(wrapper.get(".tool-group-trigger").attributes("aria-expanded")).toBe("false");
    expect(wrapper.get(".tool-row").attributes("data-state")).toBe(state);
    expect(visibleDetails(wrapper)).toHaveLength(0);
    wrapper.unmount();
  });

  it("starts collapsed and exposes terminal output only through nested disclosure", async () => {
    const wrapper = mount(ToolCallGroup, { props: { tools: [terminal] } });
    expect(wrapper.get(".tool-group-trigger").attributes("aria-expanded")).toBe("false");
    expect(wrapper.text()).toContain("执行终端 1");
    expect(visibleDetails(wrapper)).toHaveLength(0);
    await wrapper.get(".tool-group-trigger").trigger("click");
    expect(wrapper.get(".tool-group-trigger").attributes("aria-expanded")).toBe("true");
    expect(visibleDetails(wrapper)).toHaveLength(0);
    await wrapper.get(".tool-action").trigger("click");
    expect(wrapper.get("pre").text()).toBe("all checks passed");
    expect(wrapper.text()).not.toContain("pnpm test");
    expect(wrapper.text()).not.toContain("参数");
    await wrapper.get(".tool-action").trigger("click");
    expect(visibleDetails(wrapper)).toHaveLength(0);
    wrapper.unmount();
  });

  it("merges consecutive delegations into one fan-out and keeps plain tools in place", () => {
    const spawn = (id: string): ToolPart => ({
      type: "tool",
      toolCallId: id,
      toolName: "spawnAgent",
      state: "ok",
      args: { name: `${id} 专家`, task: `任务 ${id}` },
      output: { id, status: "running" },
    });
    const wrapper = mount(ToolCallGroup, {
      props: { tools: [spawn("a"), spawn("b"), terminal, spawn("c")] },
    });
    // 两段连续委派 → 两个扇出，各一个主会话核心；三张专家卡
    expect(wrapper.findAll(".delegation-core")).toHaveLength(2);
    expect(wrapper.findAll("[data-delegation-card]")).toHaveLength(3);
    // 中间的普通工具仍按原位置单独成组
    expect(wrapper.findAll(".tool-group-trigger")).toHaveLength(1);
    wrapper.unmount();
  });

  it("opens only the chosen activity segment across a delegation", async () => {
    const wrapper = mount(ToolCallGroup, { props: { tools: [
      terminal,
      { type: "tool", toolCallId: "delegate", toolName: "spawnAgent", state: "ok", args: { name: "reviewer", task: "review" }, output: { id: "reviewer", status: "running" } },
      { ...terminal, toolCallId: "after-delegation" },
    ] } });
    const triggers = wrapper.findAll(".tool-group-trigger");
    const first = wrapper.get(".tool-group-steps:first-child .tool-group-trigger");
    const last = wrapper.get(".tool-group-steps:last-child .tool-group-trigger");
    await first.trigger("click");
    expect(triggers.map(node => node.attributes("aria-expanded"))).toEqual(["true", "false"]);
    expect(wrapper.findAll(".tool-row")).toHaveLength(1);
    await last.trigger("click");
    await first.trigger("click");
    expect(triggers.map(node => node.attributes("aria-expanded"))).toEqual(["false", "true"]);
    wrapper.unmount();
  });

  it("keeps completion counts in the disclosure description without repeating a status badge", () => {
    const wrapper = mount(ToolCallGroup, { props: { tools: [terminal] } });
    expect(wrapper.get(".tool-group-trigger").attributes("title")).toContain("完成 1");
    expect(wrapper.find('[data-state="ok"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("passes fresh through to delegation cards", () => {
    const wrapper = mount(ToolCallGroup, {
      props: {
        tools: [
          {
            type: "tool",
            toolCallId: "spawn-a",
            toolName: "spawnAgent",
            state: "ok",
            args: { name: "前端专家", task: "对齐视觉" },
            output: { id: "a", status: "running" },
          },
        ],
        fresh: true,
      },
    });
    expect(wrapper.get("[data-delegation-card]").attributes("data-fresh")).toBe("true");
    wrapper.unmount();
  });

  it("keeps the user's disclosure choice while tools stream into the group", async () => {
    const wrapper = mount(ToolCallGroup, { props: { tools: [{ ...terminal, state: "running" }] } });
    await wrapper.get(".tool-group-trigger").trigger("click");
    await wrapper.setProps({ tools: [terminal, { ...terminal, toolCallId: "second", state: "error" }] });
    expect(wrapper.get(".tool-group-trigger").attributes("aria-expanded")).toBe("true");
    expect(wrapper.get(".tool-group-trigger").text()).toContain("失败 1");
    await wrapper.get(".tool-group-trigger").trigger("click");
    await wrapper.setProps({ tools: [terminal] });
    expect(wrapper.get(".tool-group-trigger").attributes("aria-expanded")).toBe("false");
    wrapper.unmount();
  });
});

describe("ToolCallRow", () => {
  it("uses a file link that opens the full path without opening the details", async () => {
    const wrapper = mount(ToolCallRow, { props: { part: {
      type: "tool", toolCallId: "read", toolName: "readFile", state: "ok",
      args: { path: "apps/ui/src/App.vue" }, output: "file contents",
    } } });
    expect(wrapper.get(".file-label").text()).toBe("apps/ui/src/App.vue");
    expect(wrapper.get(".tool-range").text()).toBe("L1");
    expect(wrapper.get(".tool-file-target").attributes("title")).toBe("apps/ui/src/App.vue");
    expect(wrapper.find("button button").exists()).toBe(false);
    await wrapper.get(".tool-file-target").trigger("click");
    expect(revealFile).toHaveBeenCalledWith("apps/ui/src/App.vue");
    expect(wrapper.get(".tool-action").attributes("aria-expanded")).toBe("false");
    wrapper.unmount();
  });
});
