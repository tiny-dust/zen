import { ref } from "vue";
import type { Ref } from "vue";

import type { LarkChannelMessage } from "@vela/shared";

/**
 * 顶部渠道浮层状态（飞书入站群消息）。
 *
 * 数据全部来自主进程 `lark:channel-message`（真实入站事件）：群聊里 @bot 的消息
 * 由 lark-cli 事件流送达，主进程只做展示转发。没有事件就没有卡片——不预置任何演示数据。
 */

/** 浮层条目：key 用于 TransitionGroup 与关闭定位 */
export interface ChannelActivityItem extends LarkChannelMessage {
  key: string;
}

/** 同时最多展示 3 条（新的挤出最旧的） */
const MAX_VISIBLE = 3;
/** 单条自动消失时间 */
export const CHANNEL_TTL_MS = 8000;
/** 同群 + 同文本在此时间窗内视为重复投递 */
const DUPLICATE_WINDOW_MS = 10_000;
/** message_id 去重表上限 */
const SEEN_LIMIT = 400;

export interface ChannelActivityStore {
  items: Ref<ChannelActivityItem[]>;
  push: (message: LarkChannelMessage) => boolean;
  dismiss: (key: string) => void;
  dismissAll: () => void;
}

/** 独立实例（应用内用单例，测试各建一份避免相互污染） */
export function createChannelActivityStore(): ChannelActivityStore {
  const items = ref<ChannelActivityItem[]>([]);
  const seen = new Set<string>();
  const recentByChat = new Map<string, { text: string; at: number }>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  function clearTimer(key: string) {
    const timer = timers.get(key);
    if (timer) {
      clearTimeout(timer);
      timers.delete(key);
    }
  }

  function dismiss(key: string) {
    clearTimer(key);
    items.value = items.value.filter((item) => item.key !== key);
  }

  function dismissAll() {
    for (const key of [...timers.keys()]) {
      clearTimer(key);
    }
    items.value = [];
  }

  /** 首次出现才入列；重复事件（同 id / 同群同文本时间窗内）返回 false */
  function push(message: LarkChannelMessage): boolean {
    const text = message.text.trim();
    if (!text || !message.id) {
      return false;
    }
    if (seen.has(message.id)) {
      return false;
    }
    const now = Date.now();
    const last = recentByChat.get(message.chatId);
    if (last && last.text === text && now - last.at < DUPLICATE_WINDOW_MS) {
      return false;
    }

    seen.add(message.id);
    while (seen.size > SEEN_LIMIT) {
      const oldest = seen.values().next().value;
      if (oldest === undefined) {
        break;
      }
      seen.delete(oldest);
    }
    recentByChat.set(message.chatId, { text, at: now });

    const item: ChannelActivityItem = { ...message, text, key: `${message.chatId}:${message.id}` };
    items.value = [...items.value, item].slice(-MAX_VISIBLE);

    // 被挤出可视区的条目回收定时器
    for (const key of [...timers.keys()]) {
      if (!items.value.some((entry) => entry.key === key)) {
        clearTimer(key);
      }
    }
    timers.set(
      item.key,
      setTimeout(() => dismiss(item.key), CHANNEL_TTL_MS),
    );
    return true;
  }

  return { items, push, dismiss, dismissAll };
}

/** 应用内单例（ChannelActivity.vue 挂载一次即可） */
export const channelActivity = createChannelActivityStore();
