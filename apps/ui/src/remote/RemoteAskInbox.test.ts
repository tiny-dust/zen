import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import RemoteAskInbox from "./RemoteAskInbox.vue";

const single = {
  askId: "a1",
  sessionId: "s1",
  sessionTitle: "项目讨论",
  question: "部署到哪个环境？",
  options: ["预览环境", "生产环境"],
  allowFreeText: true,
  multiple: false,
};

const multi = {
  askId: "a2",
  sessionId: "s2",
  question: "要改哪些文件？",
  options: ["UI", "API"],
  allowFreeText: false,
  multiple: true,
};

function button(wrapper: ReturnType<typeof mount>, label: string) {
  const target = wrapper.findAll("button").find((item) => item.text() === label);
  if (!target) throw new Error(`Missing button: ${label}`);
  return target;
}

describe("RemoteAskInbox", () => {
  it("空态给出文案", () => {
    const wrapper = mount(RemoteAskInbox, { props: { asks: [], busy: false } });
    expect(wrapper.get(".remote-inbox-empty").text()).toBe("暂无待答问询，Agent 提问时会出现在这里");
  });

  it("渲染会话标题与问题，打开会话与单选各发一次事件", async () => {
    const wrapper = mount(RemoteAskInbox, { props: { asks: [single], busy: false } });
    expect(wrapper.text()).toContain("项目讨论");
    expect(wrapper.text()).toContain("部署到哪个环境？");

    await button(wrapper, "打开会话").trigger("click");
    expect(wrapper.emitted("open")).toEqual([["s1"]]);

    await button(wrapper, "预览环境").trigger("click");
    expect(wrapper.emitted("answer")).toEqual([[{ askId: "a1", answer: "预览环境" }]]);
  });

  it("多选勾选后提交为数组，未选时提交禁用", async () => {
    const wrapper = mount(RemoteAskInbox, { props: { asks: [multi], busy: false } });
    expect(button(wrapper, "提交").attributes("disabled")).toBeDefined();

    await button(wrapper, "UI").trigger("click");
    await button(wrapper, "API").trigger("click");
    expect(wrapper.emitted("answer")).toBeUndefined();
    await button(wrapper, "提交").trigger("click");
    expect(wrapper.emitted("answer")).toEqual([[{ askId: "a2", answer: ["UI", "API"] }]]);
  });

  it("自由输入提交文本回答", async () => {
    const wrapper = mount(RemoteAskInbox, { props: { asks: [single], busy: false } });
    const form = wrapper.get(".remote-inbox-free");
    expect(button(wrapper, "发送").attributes("disabled")).toBeDefined();
    await form.get("input").setValue("  用预览环境  ");
    await form.trigger("submit");
    expect(wrapper.emitted("answer")).toEqual([[{ askId: "a1", answer: "用预览环境" }]]);
  });

  it("busy 时禁用选项与输入", () => {
    const wrapper = mount(RemoteAskInbox, { props: { asks: [single, multi], busy: true } });
    const disabled = wrapper.findAll("button").filter((item) => item.attributes("disabled") !== undefined);
    expect(disabled.length).toBeGreaterThanOrEqual(4);
    expect(wrapper.get(".remote-inbox-free input").attributes("disabled")).toBeDefined();
  });
});
