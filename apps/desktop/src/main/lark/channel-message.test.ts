import { describe, expect, it, vi } from "vitest";

// gateway.start() 依赖的探测模块：本文件只覆盖群消息展示分支，替身化避免拉起真实子进程
vi.mock("./cli", () => ({ resolveLarkCliPath: () => null }));
vi.mock("./auth", () => ({ readLarkAuthSnapshot: vi.fn(async () => ({ available: false })) }));

import type { LarkChannelMessage } from "@vela/shared";

import {
  buildChannelMessage,
  isChannelDisplayRecord,
  LarkGateway,
  parseChatListNames,
} from "./gateway";
import type { LarkEventRecord } from "./gateway";

/** 群名解析走 Promise 链（then/catch/finally），等一个宏任务再断言 */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function recordOf(patch: Partial<LarkEventRecord> = {}): LarkEventRecord {
  return {
    messageId: "om_1",
    chatId: "oc_release",
    chatType: "group",
    messageType: "text",
    senderId: "ou_other",
    senderType: "user",
    content: "@Zen 看下这条构建失败",
    ...patch,
  };
}

/** lark-cli event consume 的扁平 NDJSON 行（snake_case 字段） */
function lineOf(patch: Partial<LarkEventRecord> = {}): string {
  const record = recordOf(patch);
  return JSON.stringify({
    message_id: record.messageId,
    chat_id: record.chatId,
    chat_type: record.chatType,
    message_type: record.messageType,
    sender_id: record.senderId,
    sender_type: record.senderType,
    content: record.content,
  });
}

describe("渠道浮层准入（纯函数）", () => {
  it("群聊用户消息可展示；私信/系统消息/空正文不展示", () => {
    expect(isChannelDisplayRecord(recordOf())).toBe(true);
    expect(isChannelDisplayRecord(recordOf({ chatType: "p2p" }))).toBe(false);
    expect(isChannelDisplayRecord(recordOf({ messageType: "system" }))).toBe(false);
    expect(isChannelDisplayRecord(recordOf({ senderType: "app" }))).toBe(false);
    expect(isChannelDisplayRecord(recordOf({ content: "   " }))).toBe(false);
  });

  it("群名缺失时退回 null（不臆造）", () => {
    expect(buildChannelMessage(recordOf(), " Release Team ", 1).chatName).toBe("Release Team");
    expect(buildChannelMessage(recordOf(), null, 1).chatName).toBeNull();
    expect(buildChannelMessage(recordOf(), "  ", 1).chatName).toBeNull();
  });

  it("chat-list 输出解析兼容 data.chats 与 chats 两种包裹", () => {
    const names = parseChatListNames({
      data: { chats: [{ chat_id: "oc_a", name: "A 群" }, { chat_id: "oc_b" }] },
    });
    expect([...names.entries()]).toEqual([["oc_a", "A 群"]]);
    expect(parseChatListNames({ chats: [{ chat_id: "oc_c", name: "C 群" }] }).get("oc_c")).toBe(
      "C 群",
    );
    expect(parseChatListNames(null).size).toBe(0);
  });
});

describe("网关群消息 → 展示回调", () => {
  it("群消息只推展示，不进入指令管线、不发消息", async () => {
    const received: LarkChannelMessage[] = [];
    const onChannelMessage = vi.fn((message: LarkChannelMessage) => received.push(message));
    const sendMessage = vi.fn(async () => "om_reply");
    const startChat = vi.fn(async () => ({ ok: true, sessionId: "s1" }));
    const gateway = new LarkGateway({
      listSessions: () => [],
      resolveAsk: () => false,
      onStateChange: () => undefined,
      sendMessage,
      startChat,
      onChannelMessage,
      listChatNames: async () => new Map([["oc_release", "Release Team"]]),
    });
    const internal = gateway as unknown as {
      cliPath: string;
      allowedOpenId: string;
      handleEventLine: (line: string) => void;
    };
    internal.cliPath = "lark-cli-stub";
    internal.allowedOpenId = "ou_allowed";

    internal.handleEventLine(lineOf());
    await flush();

    expect(onChannelMessage).toHaveBeenCalledTimes(1);
    expect(received[0]).toMatchObject({
      id: "om_1",
      chatId: "oc_release",
      chatName: "Release Team",
      text: "@Zen 看下这条构建失败",
    });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(startChat).not.toHaveBeenCalled();
  });

  it("同一 message_id 重投只推一次", async () => {
    const onChannelMessage = vi.fn();
    const gateway = new LarkGateway({
      listSessions: () => [],
      resolveAsk: () => false,
      onStateChange: () => undefined,
      onChannelMessage,
    });
    const internal = gateway as unknown as {
      handleEventLine: (line: string) => void;
    };
    const line = lineOf();
    internal.handleEventLine(line);
    internal.handleEventLine(line);
    await flush();
    expect(onChannelMessage).toHaveBeenCalledTimes(1);
  });
});
