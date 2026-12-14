// askUser 提问卡：优先级徽标 / 多问询暂存 + 自动跳下一题 / 统一提交 / 单问询即时回答。
import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

import AskUserCard from "@/components/chat/AskUserCard.vue";
import { useChatStore } from "@/stores/chat";

import type { AskUserOptionPriority, AskUserQuestionEvent } from "@vela/shared";

const resolveAsk = vi.fn().mockResolvedValue({ ok: true });

function askOf(
  askId: string,
  question: string,
  level: AskUserOptionPriority = "neutral",
): AskUserQuestionEvent {
  return {
    askId,
    toolCallId: `tc-${askId}`,
    question,
    options: [
      { label: "选项 A", priority: level },
      { label: "选项 B", priority: "avoid" },
    ],
    allowFreeText: true,
  };
}

function store() {
  return useChatStore();
}

beforeEach(() => {
  resolveAsk.mockClear();
  vi.stubGlobal("vela", { agent: { resolveAsk } });
  const chat = store();
  chat.pendingAsks = [];
  chat.askAnswers = {};
});

describe("AskUserCard", () => {
  it("展示模型给出的推荐优先级徽标", () => {
    const chat = store();
    chat.pendingAsks = [askOf("a1", "先做哪个？", "strong")];
    const wrapper = mount(AskUserCard);
    expect(wrapper.text()).toContain("强烈推荐");
    expect(wrapper.text()).toContain("先做哪个？");
  });

  it("多问询：答一题只暂存并跳到下一题，全部答完才能统一提交", async () => {
    const chat = store();
    chat.pendingAsks = [askOf("a1", "第一问", "strong"), askOf("a2", "第二问", "neutral")];
    const wrapper = mount(AskUserCard);

    // 第一题选 A：只暂存，不写回主进程
    await wrapper.findAll('[role="option"]')[0]!.trigger("click");
    await flushPromises();
    expect(resolveAsk).not.toHaveBeenCalled();
    expect(chat.askAnswers).toEqual({ a1: "选项 A" });
    // 自动切到第二题
    expect(wrapper.text()).toContain("第二问");
    expect(wrapper.text()).toContain("1/2 已答");
    // 返回上一题可见暂存答案（可重选覆盖）
    await wrapper.find('[aria-label="上一问"]').trigger("click");
    expect(wrapper.text()).toContain("已答：选项 A");
    await wrapper.find('[aria-label="下一问"]').trigger("click");

    // 只答了一题：提交按钮不可用
    const submitAll = () =>
      wrapper.findAll("button").find((item) => item.text().includes("提交全部回答"))!;
    expect(submitAll().attributes("disabled")).toBeDefined();

    // 答完第二题：按钮变为可提交，点击后逐题写回
    await wrapper.findAll('[role="option"]')[0]!.trigger("click");
    await flushPromises();
    expect(chat.askAnswers).toEqual({ a1: "选项 A", a2: "选项 A" });
    expect(submitAll().attributes("disabled")).toBeUndefined();
    await submitAll().trigger("click");
    await flushPromises();
    expect(resolveAsk).toHaveBeenCalledTimes(2);
    expect(resolveAsk).toHaveBeenNthCalledWith(1, expect.any(String), { askId: "a1", answer: "选项 A" });
    expect(resolveAsk).toHaveBeenNthCalledWith(2, expect.any(String), { askId: "a2", answer: "选项 A" });
  });

  it("自由回答：中文输入法确认词时 Enter 不提交，结束后 Enter 才提交", async () => {
    const chat = store();
    chat.pendingAsks = [askOf("a1", "自由回答")];
    const wrapper = mount(AskUserCard);
    const input = wrapper.find('input[aria-label="自由回答"]');
    await input.setValue("中文");
    await input.trigger("keydown", { key: "Enter", isComposing: true });
    await flushPromises();
    expect(resolveAsk).not.toHaveBeenCalled();
    expect(chat.pendingAsks).toHaveLength(1);

    await input.trigger("keydown", { key: "Enter", keyCode: 229 });
    await flushPromises();
    expect(resolveAsk).not.toHaveBeenCalled();

    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(resolveAsk).toHaveBeenCalledOnce();
    expect(resolveAsk).toHaveBeenCalledWith(expect.any(String), { askId: "a1", answer: "中文" });
    wrapper.unmount();
  });

  it("拖选选项文字不勾选，键盘激活和单击仍可切换勾选", async () => {
    store().pendingAsks = [{ ...askOf("a1", "多选问询"), multiSelect: true }];
    const wrapper = mount(AskUserCard, { attachTo: document.body });
    const option = wrapper.get('[role="option"]');
    const selection = window.getSelection();

    try {
      selection?.selectAllChildren(option.get("[data-select-text]").element);
      expect(selection?.toString()).toBe("选项 A");
      await option.trigger("click", { detail: 1 });
      expect(option.attributes("aria-selected")).toBe("false");

      await option.trigger("click", { detail: 0 });
      expect(option.attributes("aria-selected")).toBe("true");

      await option.trigger("mousedown", { button: 0 });
      await option.trigger("click", { detail: 1 });
      expect(option.attributes("aria-selected")).toBe("false");
      expect(resolveAsk).not.toHaveBeenCalled();
    } finally {
      selection?.removeAllRanges();
      wrapper.unmount();
    }
  });

  it("单问询：点选项即回答，无统一提交栏", async () => {
    const chat = store();
    chat.pendingAsks = [askOf("a1", "只此一问", "neutral")];
    const wrapper = mount(AskUserCard);
    expect(wrapper.text()).not.toContain("提交全部回答");

    await wrapper.findAll('[role="option"]')[1]!.trigger("click");
    await flushPromises();
    expect(resolveAsk).toHaveBeenCalledTimes(1);
    expect(resolveAsk).toHaveBeenCalledWith(expect.any(String), {
      askId: "a1",
      answer: "选项 B",
    });
    expect(chat.pendingAsks).toHaveLength(0);
  });

  it("不同来源的问询互相独立：答完 A 立即投递，B 的题与草稿原样保留", async () => {
    const chat = store();
    chat.pendingAsks = [
      { ...askOf("a1", "UI 专家的问询"), sourceSessionId: "s1::ui", agentName: "UI/UX 专家" },
      { ...askOf("a2", "后端的问询"), sourceSessionId: "s1::be", agentName: "后端专家" },
      { ...askOf("a3", "前端的问询"), sourceSessionId: "s1::fe", agentName: "前端专家" },
    ];
    const wrapper = mount(AskUserCard);
    // 来源各 1 题：没有「提交全部回答」栏，点选项立即投递
    expect(wrapper.text()).not.toContain("提交全部回答");

    await wrapper.findAll('[role="option"]')[0]!.trigger("click");
    await flushPromises();
    expect(resolveAsk).toHaveBeenCalledTimes(1);
    expect(resolveAsk).toHaveBeenCalledWith(expect.any(String), {
      askId: "a1",
      answer: "选项 A",
    });
    // 别的来源的题仍在队列里
    expect(chat.pendingAsks.map((item) => item.askId)).toEqual(["a2", "a3"]);
    expect(wrapper.text()).toContain("后端的问询");

    // 第二题填一半，切到下一题再切回：草稿仍在，也没有被顺手投递
    await wrapper.find('input[aria-label="自由回答"]').setValue("半截草稿");
    await wrapper.find('[aria-label="第 2 问"]').trigger("click");
    expect(wrapper.text()).toContain("前端的问询");
    await wrapper.find('[aria-label="第 1 问"]').trigger("click");
    expect(wrapper.text()).toContain("后端的问询");
    const input = wrapper.find('input[aria-label="自由回答"]').element as HTMLInputElement;
    expect(input.value).toBe("半截草稿");
    expect(resolveAsk).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("同来源多题：答一题只暂存，提交全部才按题序投递", async () => {
    const chat = store();
    chat.pendingAsks = [
      { ...askOf("a1", "UI 第一问"), sourceSessionId: "s1::ui", agentName: "UI/UX 专家" },
      { ...askOf("a2", "UI 第二问"), sourceSessionId: "s1::ui", agentName: "UI/UX 专家" },
      { ...askOf("b1", "后端唯一一问"), sourceSessionId: "s1::be", agentName: "后端专家" },
    ];
    const wrapper = mount(AskUserCard);
    await wrapper.findAll('[role="option"]')[0]!.trigger("click");
    await flushPromises();
    // 本来源还有一题未答：只暂存
    expect(resolveAsk).not.toHaveBeenCalled();
    expect(chat.askAnswers).toEqual({ a1: "选项 A" });
    expect(wrapper.text()).toContain("UI 第二问");

    const submitAll = () =>
      wrapper.findAll("button").find((item) => item.text().includes("提交全部回答"))!;
    expect(submitAll().attributes("disabled")).toBeDefined();

    await wrapper.findAll('[role="option"]')[0]!.trigger("click");
    await flushPromises();
    expect(chat.askAnswers).toEqual({ a1: "选项 A", a2: "选项 A" });
    // 只按本来源的进度显示
    expect(submitAll().text()).toContain("2/2");
    expect(submitAll().attributes("disabled")).toBeUndefined();

    await submitAll().trigger("click");
    await flushPromises();
    expect(resolveAsk).toHaveBeenCalledTimes(2);
    expect(resolveAsk).toHaveBeenNthCalledWith(1, expect.any(String), { askId: "a1", answer: "选项 A" });
    expect(resolveAsk).toHaveBeenNthCalledWith(2, expect.any(String), { askId: "a2", answer: "选项 A" });
    // 后端那一题不在本来源的提交范围内
    expect(chat.pendingAsks.map((item) => item.askId)).toEqual(["b1"]);
    wrapper.unmount();
  });

  it("投递失败：题目与答案回填，卡片可再次提交", async () => {
    const chat = store();
    chat.pendingAsks = [
      { ...askOf("a1", "唯一一问"), sourceSessionId: "s1::ui", agentName: "UI/UX 专家" },
    ];
    resolveAsk.mockRejectedValueOnce(new Error("IPC 断了"));
    const wrapper = mount(AskUserCard);

    await wrapper.findAll('[role="option"]')[0]!.trigger("click");
    await flushPromises();
    expect(chat.pendingAsks.map((item) => item.askId)).toEqual(["a1"]);
    expect(chat.askAnswers).toEqual({ a1: "选项 A" });
    expect(wrapper.text()).toContain("唯一一问");

    // 再点一次即可重试，答案不被吞掉
    await wrapper.findAll('[role="option"]')[0]!.trigger("click");
    await flushPromises();
    expect(resolveAsk).toHaveBeenCalledTimes(2);
    expect(chat.pendingAsks).toHaveLength(0);
    wrapper.unmount();
  });
});
