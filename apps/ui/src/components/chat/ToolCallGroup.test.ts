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

  it("merges consecutive delegations into one status line and keeps plain tools in place", () => {
    const spawn = (id: string): ToolPart => ({
      type: "tool",
      toolCallId: id,
      toolName: "spawnAgent",
      state: "ok",
      args: { name: `${id} 专家`, task: `任务 ${id}` },
      output: { id, status: "running" },
    });
    const wrapper = mount(ToolCallGroup, {
      props: { fresh: true, tools: [spawn("a"), spawn("b"), terminal, spawn("c")] },
    });
    expect(wrapper.findAll(".delegation-trigger").map(row => row.text())).toEqual([
      "2 个 Agent 开始工作", "1 个 Agent 开始工作",
    ]);
    expect(wrapper.find(".delegation-item").exists()).toBe(false);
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

  it("announces live delegation changes", () => {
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
    expect(wrapper.get(".delegation-trigger span").attributes("aria-live")).toBe("polite");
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
  it("summarizes a terminal command in compact history and waits for disclosure to show results", async () => {
    const wrapper = mount(ToolCallRow, { props: { part: terminal, compact: true } });
    const trigger = wrapper.get(".tool-action");
    expect(trigger.text()).toContain("已运行");
    expect(trigger.get(".tool-preview").text()).toBe("pnpm test…");
    expect(wrapper.text()).not.toContain("pnpm build");
    expect(wrapper.text()).not.toContain("all checks passed");
    await trigger.trigger("click");
    expect(wrapper.get("pre").text()).toBe("all checks passed");
    await trigger.trigger("click");
    expect(visibleDetails(wrapper)).toHaveLength(0);
    wrapper.unmount();
  });

  it("omits credential arguments and defers failure details while preserving the failed state", async () => {
    const wrapper = mount(ToolCallRow, { props: { compact: true, part: {
      ...terminal, args: { command: "curl -H 'Authorization: Bearer private-value' example.org" },
      summary: "access refused", output: { exitCode: 1, output: "access refused" },
    } } });
    expect(wrapper.get(".tool-row").attributes("data-state")).toBe("error");
    expect(wrapper.text()).toContain("失败");
    expect(wrapper.text()).not.toContain("已运行");
    expect(wrapper.html()).not.toContain("private-value");
    expect(wrapper.html()).not.toContain("access refused");
    await wrapper.get(".tool-action").trigger("click");
    expect(wrapper.text()).toContain("access refused");
    wrapper.unmount();
  });

  it("updates a compact row in place without exposing partial arguments or auto-opening results", async () => {
    const wrapper = mount(ToolCallRow, { props: { compact: true, part: {
      ...terminal, state: "input-streaming", args: { command: "echo partial" }, output: undefined,
    } } });
    expect(wrapper.html()).not.toContain("echo partial");
    await wrapper.setProps({ part: { ...terminal, state: "running", percent: 42, output: undefined } });
    expect(wrapper.text()).toContain("42%");
    expect(wrapper.get(".tool-action").attributes("disabled")).toBeDefined();
    await wrapper.setProps({ part: terminal });
    expect(wrapper.text()).not.toContain("42%");
    expect(wrapper.get(".tool-action").attributes("aria-expanded")).toBe("false");
    expect(wrapper.get(".tool-action").attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  it("shortens compact file links while keeping the path available and the result collapsed", async () => {
    const wrapper = mount(ToolCallRow, { props: { compact: true, part: {
      type: "tool", toolCallId: "read", toolName: "readFile", state: "ok",
      args: { path: "apps/ui/src/App.vue" }, output: "file contents",
    } } });
    expect(wrapper.get(".tool-action").text()).toBe("已读取文件");
    expect(wrapper.get(".file-label").text()).toBe("App.vue");
    expect(wrapper.get(".tool-file-target").attributes("title")).toBe("apps/ui/src/App.vue");
    expect(wrapper.find(".tool-range").exists()).toBe(false);
    await wrapper.get(".tool-file-target").trigger("click");
    expect(revealFile).toHaveBeenCalledWith("apps/ui/src/App.vue");
    expect(wrapper.get(".tool-action").attributes("aria-expanded")).toBe("false");
    wrapper.unmount();
  });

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
