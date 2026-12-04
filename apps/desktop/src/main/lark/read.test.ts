import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  cliPath: "/tmp/lark-cli" as string | null,
  respond: (_args: string[]): { stdout?: string; stderr?: string } | Error => ({ stdout: "{}" }),
  calls: [] as string[][],
}));

vi.mock("node:child_process", () => ({
  execFile: (
    _cmd: string,
    args: string[],
    _opts: unknown,
    callback: (err: (Error & { stderr?: string }) | null, value?: { stdout: string; stderr: string }) => void,
  ) => {
    state.calls.push(args);
    const result = state.respond(args);
    if (result instanceof Error) {
      callback(result);
      return;
    }
    callback(null, { stdout: result.stdout ?? "", stderr: result.stderr ?? "" });
  },
}));

vi.mock("./cli", () => ({
  resolveLarkCliPath: () => state.cliPath,
}));

import { searchMinutes, searchMyMessages } from "./read";

function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    message_id: "om_1",
    chat_id: "oc_a",
    chat_name: "项目群",
    sender: { name: "李四" },
    create_time: "1700000000",
    content: "你来补登录模块单测",
    ...overrides,
  };
}

function json(payload: unknown): { stdout: string } {
  return { stdout: JSON.stringify(payload) };
}

/** 只放行预期 query，其余调用直接失败，避免测试偷偷走整群读取 */
function respondByQuery(handler: (args: string[]) => { stdout?: string } | Error) {
  return (args: string[]) => {
    if (args.includes("+messages-search") || args.includes("+search")) {
      return handler(args);
    }
    return new Error(`未预期的 CLI 调用：${args.slice(0, 2).join(" ")}`);
  };
}

beforeEach(() => {
  state.cliPath = "/tmp/lark-cli";
  state.calls = [];
  state.respond = () => ({ stdout: "{}" });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("searchMyMessages：本人发送 + @我", () => {
  it("两次查询按 messageId 去重，字段补齐，且不遍历整群", async () => {
    state.respond = respondByQuery((args) => {
      if (args.includes("--is-at-me")) {
        return json({
          items: [
            message({ message_id: "om_1" }), // 与本人发送重复
            message({ message_id: "om_2", chat_name: "设计群", content: "这个你来跟" }),
          ],
        });
      }
      return json({ items: [message(), message({ message_id: "om_3", content: "我今天补" })] });
    });

    const from = Date.parse("2026-03-24T00:00:00+08:00");
    const to = Date.parse("2026-03-25T23:59:59+08:00");
    const messages = await searchMyMessages("ou_self", from, to);

    expect(messages.map((item) => item.messageId)).toEqual(["om_1", "om_3", "om_2"]);
    expect(messages[2]).toMatchObject({
      chatId: "oc_a",
      chatName: "设计群",
      senderName: "李四",
      sentAt: 1_700_000_000_000,
      text: "这个你来跟",
    });

    // 只有按本人维度的两条查询：--sender 与 --is-at-me，不含 --at-chatter-ids
    expect(state.calls).toHaveLength(2);
    for (const args of state.calls) {
      expect(args.slice(0, 2)).toEqual(["im", "+messages-search"]);
      expect(args).toContain("--chat-type");
      expect(args[args.indexOf("--chat-type") + 1]).toBe("group");
      expect(args).not.toContain("--at-chatter-ids");
      expect(args).not.toContain("+chat-messages-list");
      expect(args).not.toContain("--chat-id");
    }
    const sentCall = state.calls.find((args) => args.includes("--sender"));
    const atMeCall = state.calls.find((args) => args.includes("--is-at-me"));
    expect(sentCall?.[sentCall.indexOf("--sender") + 1]).toBe("ou_self");
    expect(atMeCall).not.toContain("--sender");
  });

  it("时间参数是带本地时区偏移的 ISO8601，不是 epoch 秒", async () => {
    state.respond = respondByQuery(() => json({ items: [] }));
    await searchMyMessages("ou_self", Date.parse("2026-03-24T02:00:00+08:00"), Date.parse("2026-03-24T03:00:00+08:00"));

    const args = state.calls[0] ?? [];
    const start = args[args.indexOf("--start") + 1] ?? "";
    const end = args[args.indexOf("--end") + 1] ?? "";
    expect(start).toMatch(/^2026-03-24T02:00:00[+-]\d{2}:\d{2}$/);
    expect(end).toMatch(/^2026-03-24T03:00:00[+-]\d{2}:\d{2}$/);
  });

  it("缺 scope 的 CLI 报错 → lark_permission_denied，且没有回退到整群读取", async () => {
    state.respond = respondByQuery(() => {
      const error = new Error("command failed") as Error & { stderr?: string };
      error.stderr = "missing scope: im:message:read (99991672)";
      return error;
    });

    await expect(searchMyMessages("ou_self", 1, 2)).rejects.toThrow("lark_permission_denied");
    expect(state.calls.every((args) => args.includes("+messages-search"))).toBe(true);
    expect(state.calls.some((args) => args.includes("--chat-id"))).toBe(false);
  });

  it("登录态失效的 CLI 报错 → lark_not_logged_in", async () => {
    state.respond = respondByQuery(() => new Error("not logged in"));
    await expect(searchMyMessages("ou_self", 1, 2)).rejects.toThrow("lark_not_logged_in");
  });

  it("找不到 lark-cli → lark_cli_missing，不发起子进程", async () => {
    state.cliPath = null;
    await expect(searchMyMessages("ou_self", 1, 2)).rejects.toThrow("lark_cli_missing");
    expect(state.calls).toHaveLength(0);
  });
});

describe("searchMinutes：只查本人，both 去重", () => {
  it("both：owned 与 participated 各查一次，同一 minuteToken 只出现一次", async () => {
    state.respond = respondByQuery((args) => {
      if (args.includes("--owner-ids")) {
        return json({
          items: [
            { minute_token: "mt_1", title: "周会", start_time: "1700000000" },
            { minute_token: "mt_2", title: "评审", start_time: "1700000100" },
          ],
        });
      }
      return json({
        items: [
          { minute_token: "mt_1", title: "周会（参与）", start_time: "1700000000" },
          { minute_token: "mt_3", title: "客户沟通", start_time: "1700000200" },
        ],
      });
    });

    const minutes = await searchMinutes(1, 2, "both");

    expect(minutes.map((item) => item.minuteToken)).toEqual(["mt_1", "mt_2", "mt_3"]);
    expect(minutes[0]?.title).toBe("周会");
    expect(state.calls).toHaveLength(2);
    // 每次查询都必须带本人条件，绝不出现全量拉取
    for (const args of state.calls) {
      expect(args.slice(0, 2)).toEqual(["minutes", "+search"]);
      const identity = args.includes("--owner-ids") || args.includes("--participant-ids");
      expect(identity).toBe(true);
      const flag = args.includes("--owner-ids") ? "--owner-ids" : "--participant-ids";
      expect(args[flag === "--owner-ids" ? args.indexOf("--owner-ids") + 1 : args.indexOf("--participant-ids") + 1]).toBe("me");
      // 时间参数必须是 ISO8601（CLI 不接受 epoch 秒，传错会静默查不到）
      for (const name of ["--start", "--end"]) {
        expect(args[args.indexOf(name) + 1]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
      }
    }
  });

  it("owned：只查一次，不带 participant 条件", async () => {
    state.respond = respondByQuery(() => json({ items: [] }));
    await searchMinutes(1, 2, "owned");
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toContain("--owner-ids");
    expect(state.calls[0]).not.toContain("--participant-ids");
  });

  it("权限不足时同样落到 lark_permission_denied", async () => {
    state.respond = respondByQuery(() => {
      const error = new Error("command failed") as Error & { stderr?: string };
      error.stderr = "permission denied: minutes:read";
      return error;
    });
    await expect(searchMinutes(1, 2, "both")).rejects.toThrow("lark_permission_denied");
  });
});
