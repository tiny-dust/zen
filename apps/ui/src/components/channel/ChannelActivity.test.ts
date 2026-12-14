import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LarkChannelMessage } from "@vela/shared";

import ChannelActivity from "./ChannelActivity.vue";
import { channelActivity } from "./useChannelActivity";

let handler: ((message: LarkChannelMessage) => void) | undefined;
let seq = 0;

function messageOf(chatId: string, text = "@Zen 看下这条构建失败"): LarkChannelMessage {
  seq += 1;
  return {
    id: `om_${seq}`,
    chatId,
    chatName: "Release Team",
    text,
    at: Date.now(),
  };
}

beforeEach(() => {
  channelActivity.dismissAll();
  handler = undefined;
  (window as unknown as { vela: unknown }).vela = {
    lark: {
      onChannelMessage: (next: (message: LarkChannelMessage) => void) => {
        handler = next;
        return () => {
          handler = undefined;
        };
      },
    },
  };
});

afterEach(() => {
  channelActivity.dismissAll();
  delete (window as unknown as { vela?: unknown }).vela;
});

describe("ChannelActivity", () => {
  it("没有事件时不渲染任何卡片", () => {
    const wrapper = mount(ChannelActivity, { attachTo: document.body });
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("收到群消息后展示渠道 + 群名 + 摘要，且落在标题栏下方", async () => {
    const wrapper = mount(ChannelActivity, { attachTo: document.body });
    handler?.(messageOf("oc_release"));
    await wrapper.vm.$nextTick();

    const stack = wrapper.get('[role="status"]');
    expect(stack.attributes("class")).toContain("top-[calc(var(--titlebar-h)+8px)]");
    expect(wrapper.text()).toContain("飞书");
    expect(wrapper.text()).toContain("Release Team");
    expect(wrapper.text()).toContain("@Zen 看下这条构建失败");
    wrapper.unmount();
  });

  it("重复事件只渲染一条", async () => {
    const wrapper = mount(ChannelActivity, { attachTo: document.body });
    const message = messageOf("oc_dup");
    handler?.(message);
    handler?.(message);
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll("[data-channel]")).toHaveLength(1);
    wrapper.unmount();
  });

  it("超过 3 条时只保留最新 3 条", async () => {
    const wrapper = mount(ChannelActivity, { attachTo: document.body });
    for (let index = 0; index < 5; index += 1) {
      handler?.(messageOf(`oc_many_${index}`, `第 ${index} 条`));
    }
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll("[data-channel]")).toHaveLength(3);
    expect(wrapper.text()).not.toContain("第 0 条");
    expect(wrapper.text()).toContain("第 4 条");
    wrapper.unmount();
  });

  it("Esc 关闭全部卡片", async () => {
    const wrapper = mount(ChannelActivity, { attachTo: document.body });
    handler?.(messageOf("oc_esc"));
    await wrapper.vm.$nextTick();
    expect(channelActivity.items.value).toHaveLength(1);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("点关闭按钮移除单条", async () => {
    const wrapper = mount(ChannelActivity, { attachTo: document.body });
    handler?.(messageOf("oc_close"));
    await wrapper.vm.$nextTick();

    await wrapper.get('button[aria-label="关闭渠道提示"]').trigger("click");
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
