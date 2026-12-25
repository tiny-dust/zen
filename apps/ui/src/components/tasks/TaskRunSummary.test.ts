import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { expect, it } from "vitest";
import TaskRunSummary from "./TaskRunSummary.vue";

it("按本次记录显示实际模型，区分未上报和零用量，不重复计入缓存", async () => {
  setActivePinia(createPinia());
  const wrapper = mount(TaskRunSummary, { props: {
    selection: { framework: "deep-agents", model: "a/model", providerId: "deleted" },
    usage: { inputTokens: 0, outputTokens: 0 },
  } });
  expect(wrapper.text()).toContain("Deep Agents · deleted · a/model");
  expect(wrapper.text()).toContain("用量未返回");
  await wrapper.setProps({ usage: { reported: true, inputTokens: 12, outputTokens: 0, cachedInputTokens: 6 } });
  expect(wrapper.text()).toContain("输入 12 / 输出 0");
  expect(wrapper.text()).toContain("缓存命中 6");
  wrapper.unmount();
});
