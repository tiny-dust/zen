import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  respond: (_args: string[]): { stdout?: string } | Error => ({ stdout: "{}" }),
}));

vi.mock("node:child_process", () => ({
  execFile: (
    _cmd: string,
    args: string[],
    _opts: unknown,
    callback: (
      err: (Error & { stderr?: string }) | null,
      value?: { stdout: string; stderr: string },
    ) => void,
  ) => {
    const result = state.respond(args);
    if (result instanceof Error) {
      callback(result);
      return;
    }
    callback(null, { stdout: result.stdout ?? "", stderr: "" });
  },
}));

vi.mock("./cli", () => ({ resolveLarkCliPath: () => "/tmp/lark-cli" }));

import { searchDms, searchGroupMentions } from "./read";

/** 只放行消息检索，其余调用直接失败：测试不该碰到整群读取 */
function messagesOnly(records: Record<string, unknown>[]) {
  return (args: string[]) => {
    if (!args.includes("+messages-search")) {
      return new Error(`未预期的 CLI 调用：${args.slice(0, 2).join(" ")}`);
    }
    return { stdout: JSON.stringify({ items: records }) };
  };
}

const SELF = "ou_self";

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    message_id: "om_1",
    chat_id: "oc_dm_1",
    sender: { id: "ou_other", name: "李四" },
    create_time: "1700000000",
    content: "帮忙看下登录模块",
    ...overrides,
  };
}

beforeEach(() => {
  state.respond = () => ({ stdout: "{}" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("来源名：谁私聊我 / 哪个群", () => {
  it("私聊优先用 chat_partner.name", async () => {
    state.respond = messagesOnly([
      record({ chat_partner: { name: "李四" }, sender: { id: "ou_other", name: "李四" } }),
    ]);
    const messages = await searchDms(SELF, 1, 2);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.chatName).toBe("李四");
  });

  it("私聊没有 chat_partner 时用发送者名", async () => {
    state.respond = messagesOnly([record({ sender: { id: "ou_other", name: "王五" } })]);
    const [message] = await searchDms(SELF, 1, 2);
    expect(message!.chatName).toBe("王五");
  });

  it("私聊两个名字都没有：显式「未知私聊对象」，不写 chat_id", async () => {
    state.respond = messagesOnly([record({ sender: { id: "ou_other" } })]);
    const [message] = await searchDms(SELF, 1, 2);
    expect(message!.chatName).toBe("未知私聊对象");
    expect(message!.chatName).not.toMatch(/^(oc|ou)_/);
  });

  it("私聊名字本身是 open_id：同样按未知处理", async () => {
    state.respond = messagesOnly([
      record({ chat_partner: { name: "ou_abcdef" }, sender: { id: "ou_other", name: "ou_abcdef" } }),
    ]);
    const [message] = await searchDms(SELF, 1, 2);
    expect(message!.chatName).toBe("未知私聊对象");
  });

  it("群聊用群名", async () => {
    state.respond = messagesOnly([
      record({ chat_id: "oc_group", chat_name: "项目群", sender: { id: "ou_other", name: "李四" } }),
    ]);
    const [message] = await searchGroupMentions(1, 2);
    expect(message!.chatName).toBe("项目群");
  });

  it("群聊没有群名：显式「未知群聊」，不写 chat_id", async () => {
    state.respond = messagesOnly([record({ chat_id: "oc_group", sender: { id: "ou_other" } })]);
    const [message] = await searchGroupMentions(1, 2);
    expect(message!.chatName).toBe("未知群聊");
    expect(message!.chatName).not.toMatch(/^(oc|ou)_/);
  });

  it("群聊群名被填成 chat_id 时也按未知处理", async () => {
    state.respond = messagesOnly([
      record({ chat_id: "oc_group", chat_name: "oc_9f8e7d", sender: { id: "ou_other" } }),
    ]);
    const [message] = await searchGroupMentions(1, 2);
    expect(message!.chatName).toBe("未知群聊");
  });

  it("一批里任何来源名都不带 oc_/ou_ 前缀", async () => {
    state.respond = messagesOnly([
      record({ message_id: "om_1", chat_id: "oc_dm_1", sender: { id: "ou_other", name: "李四" } }),
      record({ message_id: "om_2", chat_id: "oc_dm_2", sender: { id: "ou_other2" } }),
      record({ message_id: "om_3", chat_id: "oc_dm_3", chat_partner: { name: "ou_x1" } }),
    ]);
    const messages = await searchDms(SELF, 1, 2);
    expect(messages).toHaveLength(3);
    for (const message of messages) {
      expect(message.chatName).not.toMatch(/^(oc|ou)_/);
    }
  });
});
