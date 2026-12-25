import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import QueuedMessages from "@/components/chat/QueuedMessages.vue";

import type { QueuedMessage } from "@/stores/chat-types";

const items = [{ id: "queued-1", text: "重要待发送内容", createdAt: 1, attachments: [] }];

const itemsWithAttachment: QueuedMessage[] = [
  {
    id: "queued-2",
    text: "看这张图",
    createdAt: 2,
    attachments: [{ id: "att-1", name: "截图.png", path: "/tmp/截图.png", size: 10, isImage: true }],
  },
];

function mountQueue(props: { running?: boolean; items?: QueuedMessage[] } = {}) {
  return mount(QueuedMessages, {
    props: { items: props.items ?? items, running: props.running ?? true },
    global: {
      stubs: {
        ConfirmDialog: {
          props: ["open", "title", "description"],
          emits: ["confirm", "update:open"],
          template: '<div v-if="open"><button class="cancel" @click="$emit(\'update:open\', false)">取消</button><button class="confirm" @click="$emit(\'confirm\')">确认</button></div>',
        },
      },
    },
  });
}

it.each([
  ["openai-agents", "OpenAI Agents SDK", "OpenAI Agents SDK · m"],
  ["deepseek-superagent-local", "本地 · Super-agent", "DeepSeek Super-agent · 本地 · m"],
  ["deepseek-superagent", "远端 · Super-agent", "DeepSeek Super-agent · 远端"],
] as const)("%s 展示排队时选定的框架，禁止插入到其他运行中，空闲后可单独发送", async (framework, label, title) => {
  const wrapper = mountQueue({ items: [{ ...items[0]!, selection: {
    framework, runtimeCli: null, providerId: "p", modelId: "m",
  } }] });
  expect(wrapper.get(`[title="${title}"]`).text()).toBe(label);
  expect(mainButton(wrapper).attributes("disabled")).toBeDefined();
  await wrapper.setProps({ running: false });
  expect(mainButton(wrapper).attributes("disabled")).toBeUndefined();
  wrapper.unmount();
});

it("Auto 排队只标明策略，禁止插入当前执行，待空闲才允许发送", async () => {
  const wrapper = mountQueue({ items: [{ ...items[0]!, selection: {
    autoAgent: true, framework: "vela", runtimeCli: null, providerId: "p", modelId: "manual",
  } }] });
  expect(wrapper.get('[title="Auto"]').text()).toBe("Auto");
  expect(wrapper.html()).not.toContain("manual");
  expect(mainButton(wrapper).attributes("disabled")).toBeDefined();
  await wrapper.setProps({ running: false });
  await mainButton(wrapper).trigger("click");
  expect(wrapper.emitted("insert")).toEqual([["queued-1"]]);
  wrapper.unmount();
});

/** 主按钮 = 队列条目里文案为「插入执行 / 发送」的那个操作按钮 */
function mainButton(wrapper: ReturnType<typeof mountQueue>, index = 0) {
  return wrapper.findAll("button").filter((button) =>
    ["插入执行", "发送"].includes(button.text()),
  )[index];
}

describe("QueuedMessages 删除确认", () => {
  it("点删除不立即移除；取消后仍保留消息", async () => {
    const wrapper = mountQueue();
    await wrapper.find('button[aria-label="删除插入消息"]').trigger("click");
    expect(wrapper.emitted("remove")).toBeUndefined();
    await wrapper.find("button.cancel").trigger("click");
    expect(wrapper.find("button.confirm").exists()).toBe(false);
    expect(wrapper.emitted("remove")).toBeUndefined();
  });

  it("确认后只移除选中的仍存在的消息", async () => {
    const wrapper = mountQueue();
    await wrapper.find('button[aria-label="删除插入消息"]').trigger("click");
    await wrapper.find("button.confirm").trigger("click");
    expect(wrapper.emitted("remove")).toEqual([["queued-1"]]);
  });
});

describe("QueuedMessages 运行态", () => {
  it("运行中：主按钮是「插入执行」，头部提示说任务结束后依次发送", () => {
    const wrapper = mountQueue({ running: true });
    const button = mainButton(wrapper);
    expect(button.text()).toContain("插入执行");
    expect(button.attributes("disabled")).toBeUndefined();
    expect(wrapper.text()).toContain("当前任务结束后依次发送");
    expect(wrapper.text()).toContain("等待当前任务结束");
  });

  it("运行中 + 带附件：插入被禁用，仍按队列顺序发送", () => {
    const wrapper = mountQueue({ running: true, items: itemsWithAttachment });
    const button = mainButton(wrapper);
    expect(button.text()).toContain("插入执行");
    expect(button.attributes("disabled")).toBeDefined();
    expect(button.attributes("aria-label")).toBe("带附件的消息不支持插入执行，按队列顺序自动发送");
  });

  it("空闲：主按钮改为「发送」且可点，头部/行内不再谎称任务结束后发送", () => {
    const wrapper = mountQueue({ running: false });
    const button = mainButton(wrapper);
    expect(button.text()).toContain("发送");
    expect(button.attributes("disabled")).toBeUndefined();
    expect(button.attributes("aria-label")).toBe("发送");
    expect(wrapper.text()).toContain("当前任务已结束，下面这些还没发送");
    expect(wrapper.text()).not.toContain("当前任务结束后依次发送");
    expect(wrapper.text()).not.toContain("等待当前任务结束");
  });

  it("空闲 + 带附件：仍可点「发送」，不被禁用", async () => {
    const wrapper = mountQueue({ running: false, items: itemsWithAttachment });
    const button = mainButton(wrapper);
    expect(button.text()).toContain("发送");
    expect(button.attributes("disabled")).toBeUndefined();
    await button.trigger("click");
    expect(wrapper.emitted("insert")).toEqual([["queued-2"]]);
  });

  it("空闲：点「发送」发出的是该条 id（由 store 立即执行）", async () => {
    const wrapper = mountQueue({ running: false });
    await mainButton(wrapper).trigger("click");
    expect(wrapper.emitted("insert")).toEqual([["queued-1"]]);
  });
});
