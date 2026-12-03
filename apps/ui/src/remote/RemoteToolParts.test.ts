import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import RemoteToolParts from "./RemoteToolParts.vue";

import type { RemoteToolPart } from "./useRemote";

function tool(overrides: Partial<RemoteToolPart> = {}): RemoteToolPart {
  return { type: "tool", toolCallId: "c1", toolName: "spawnAgent", state: "ok", ...overrides };
}

describe("RemoteToolParts 手机端工具段", () => {
  it("委派卡只显示标题、状态与一行结果", () => {
    const wrapper = mount(RemoteToolParts, {
      props: {
        parts: [tool({
          summary: "子任务已派发",
          delegate: { name: "helper", task: "汇总日志", status: "running", expert: "后端专家" },
        })],
      },
    });
    expect(wrapper.get(".remote-delegate-title").text()).toBe("委派智能体");
    expect(wrapper.get(".remote-delegate-name").text()).toBe("后端专家");
    expect(wrapper.get(".remote-delegate-status").text()).toBe("进行中");
    expect(wrapper.get(".remote-delegate-task").text()).toBe("汇总日志");
    expect(wrapper.get(".remote-delegate-result-text").text()).toBe("子任务已派发");
    // 只有委派段时不出工具摘要行
    expect(wrapper.find(".remote-tool-summary").exists()).toBe(false);
  });

  it("结果只留首行，失败状态用错误语义", () => {
    const wrapper = mount(RemoteToolParts, {
      props: {
        parts: [tool({
          state: "error",
          error: "子 Agent 超时\n详细信息不进手机",
          delegate: { name: "helper", task: "", status: "error", expert: "" },
        })],
      },
    });
    expect(wrapper.get(".remote-delegate-result-text").text()).toBe("子 Agent 超时");
    expect(wrapper.get(".remote-delegate-result-icon").classes()).toContain("is-failed");
    // 空字段整块不渲染
    expect(wrapper.find(".remote-delegate-task").exists()).toBe(false);
  });

  it("没有 parts 时整块不渲染", () => {
    const wrapper = mount(RemoteToolParts, { props: { parts: [] } });
    expect(wrapper.find(".remote-parts").exists()).toBe(false);
  });

  it("工具摘要按真实条数与状态计数", () => {
    const wrapper = mount(RemoteToolParts, {
      props: {
        parts: [
          tool({ toolCallId: "c1", toolName: "readFile", state: "ok" }),
          tool({ toolCallId: "c2", toolName: "readFile", state: "ok" }),
          tool({ toolCallId: "c3", toolName: "writeFile", state: "error" }),
        ],
      },
    });
    expect(wrapper.get(".remote-tool-summary").text()).toContain("工具 3");
    expect(wrapper.get(".remote-tool-summary").text()).toContain("完成 2");
    expect(wrapper.get(".remote-tool-summary").text()).toContain("失败 1");
  });
});
