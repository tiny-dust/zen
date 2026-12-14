import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LarkChannelMessage } from "@vela/shared";

import { CHANNEL_TTL_MS, createChannelActivityStore } from "./useChannelActivity";

function messageOf(patch: Partial<LarkChannelMessage> = {}): LarkChannelMessage {
  return {
    id: "om_1",
    chatId: "oc_release",
    chatName: "Release Team",
    text: "@Zen 帮我看下这条构建失败",
    at: Date.now(),
    ...patch,
  };
}

describe("channel activity store", () => {
  let store: ReturnType<typeof createChannelActivityStore>;

  beforeEach(() => {
    vi.useFakeTimers();
    store = createChannelActivityStore();
  });

  afterEach(() => {
    store.dismissAll();
    vi.useRealTimers();
  });

  it("无事件时不渲染任何条目", () => {
    expect(store.items.value).toHaveLength(0);
  });

  it("同一 message id 重复推送只显示一次", () => {
    expect(store.push(messageOf())).toBe(true);
    expect(store.push(messageOf())).toBe(false);
    expect(store.items.value).toHaveLength(1);
  });

  it("同群同文本在时间窗内只显示一次（事件重投不同 id）", () => {
    expect(store.push(messageOf({ id: "om_1" }))).toBe(true);
    expect(store.push(messageOf({ id: "om_2" }))).toBe(false);
    // 超出时间窗后同样的文本允许再次提示
    vi.advanceTimersByTime(11_000);
    expect(store.push(messageOf({ id: "om_3" }))).toBe(true);
  });

  it("正文为空的记录被丢弃", () => {
    expect(store.push(messageOf({ text: "   " }))).toBe(false);
    expect(store.items.value).toHaveLength(0);
  });

  it("超过 3 条时保留最新的 3 条", () => {
    for (let index = 0; index < 5; index += 1) {
      store.push(messageOf({ id: `om_${index}`, text: `第 ${index} 条` }));
    }
    expect(store.items.value.map((item) => item.text)).toEqual(["第 2 条", "第 3 条", "第 4 条"]);
  });

  it("到点自动消失", () => {
    store.push(messageOf());
    vi.advanceTimersByTime(CHANNEL_TTL_MS - 1);
    expect(store.items.value).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(store.items.value).toHaveLength(0);
  });

  it("dismiss 单条 / dismissAll 全部", () => {
    store.push(messageOf({ id: "om_1" }));
    store.push(messageOf({ id: "om_2", text: "另一条" }));
    store.dismiss(`oc_release:om_1`);
    expect(store.items.value.map((item) => item.id)).toEqual(["om_2"]);
    store.dismissAll();
    expect(store.items.value).toHaveLength(0);
  });
});
