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

import { fetchMinuteArtifacts, searchDms, searchGroupMentions, searchMinutes } from "./read";

const SELF = "ou_self";

function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    message_id: "om_1",
    chat_id: "oc_a",
    chat_name: "项目群",
    sender: { id: "ou_other", name: "李四" },
    create_time: "1700000000",
    content: "你来补登录模块单测",
    ...overrides,
  };
}

function json(payload: unknown): { stdout: string } {
  return { stdout: JSON.stringify(payload) };
}

/**
 * `minutes +detail` 的真实输出形状（lark-meeting/references/lark-minutes-detail.md）：
 * `{ minutes: [{ minute_token, title, note_id, artifacts: { summary, todos } }] }`。
 */
function minuteDetail(
  artifacts?: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    minutes: [
      {
        minute_token: "mt_1",
        title: "周会",
        ...(artifacts ? { artifacts } : {}),
        ...overrides,
      },
    ],
  };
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

describe("searchGroupMentions：只收明确 @ 我", () => {
  it("单次查询，只带 --is-at-me，不查本人发送、不用 --at-chatter-ids", async () => {
    state.respond = respondByQuery(() =>
      json({
        items: [
          message({ message_id: "om_1" }),
          message({ message_id: "om_2", chat_name: "设计群", content: "这个你来跟" }),
          // 缺 message_id 的脏数据要被丢掉
          message({ message_id: undefined }),
        ],
      }),
    );

    const from = Date.parse("2026-03-24T00:00:00+08:00");
    const to = Date.parse("2026-03-25T23:59:59+08:00");
    const messages = await searchGroupMentions(from, to);

    expect(messages.map((item) => item.messageId)).toEqual(["om_1", "om_2"]);
    expect(messages[1]).toMatchObject({
      chatId: "oc_a",
      chatName: "设计群",
      senderName: "李四",
      senderId: "ou_other",
      sentAt: 1_700_000_000_000,
      text: "这个你来跟",
      sourceKind: "group_mention",
    });

    expect(state.calls).toHaveLength(1);
    const args = state.calls[0] ?? [];
    expect(args.slice(0, 2)).toEqual(["im", "+messages-search"]);
    expect(args[args.indexOf("--chat-type") + 1]).toBe("group");
    expect(args).toContain("--is-at-me");
    // 本人发送的普通群消息不属于「@我」，不再查询
    expect(args).not.toContain("--sender");
    // --at-chatter-ids 会把 @所有人 也算进来
    expect(args).not.toContain("--at-chatter-ids");
    expect(args).not.toContain("--chat-id");
    expect(args).not.toContain("+chat-messages-list");
  });

  it("时间参数是带本地时区偏移的 ISO8601，不是 epoch 秒", async () => {
    state.respond = respondByQuery(() => json({ items: [] }));
    await searchGroupMentions(Date.parse("2026-03-24T02:00:00+08:00"), Date.parse("2026-03-24T03:00:00+08:00"));

    const args = state.calls[0] ?? [];
    expect(args[args.indexOf("--start") + 1]).toMatch(/^2026-03-24T02:00:00[+-]\d{2}:\d{2}$/);
    expect(args[args.indexOf("--end") + 1]).toMatch(/^2026-03-24T03:00:00[+-]\d{2}:\d{2}$/);
  });
});

describe("searchDms：只收别人发给我", () => {
  it("查 p2p 并剔除本人发送；来源名用对方名字", async () => {
    state.respond = respondByQuery(() =>
      json({
        items: [
          message({ message_id: "om_in", chat_partner: { id: "ou_other", name: "李四" }, chat_name: undefined }),
          message({
            message_id: "om_out",
            sender: { id: SELF, name: "我" },
            chat_partner: { id: "ou_other", name: "李四" },
            chat_name: undefined,
          }),
        ],
      }),
    );

    const dms = await searchDms(SELF, 1, 2);

    // 本人发出的回复不算「私聊我」
    expect(dms.map((item) => item.messageId)).toEqual(["om_in"]);
    expect(dms[0]).toMatchObject({ sourceKind: "dm", chatName: "李四", senderId: "ou_other" });

    const args = state.calls[0] ?? [];
    expect(args[args.indexOf("--chat-type") + 1]).toBe("p2p");
    expect(args).not.toContain("--sender");
    expect(args).not.toContain("--is-at-me");
  });

  it("没有发送者 id 时剔除该条，不按名字猜方向", async () => {
    state.respond = respondByQuery(() =>
      json({
        items: [message({ message_id: "om_x", sender: { name: "我" }, chat_name: undefined })],
      }),
    );
    const dms = await searchDms(SELF, 1, 2);
    expect(dms).toEqual([]);
  });

  it("发送者 id 是空字符串时同样剔除", async () => {
    state.respond = respondByQuery(() =>
      json({
        items: [message({ message_id: "om_x", sender: { id: "  ", name: "我" }, chat_name: undefined })],
      }),
    );
    const dms = await searchDms(SELF, 1, 2);
    expect(dms).toEqual([]);
  });

  it("发送者 id 等于本人时剔除（自己发的不算私聊我）", async () => {
    state.respond = respondByQuery(() =>
      json({
        items: [message({ message_id: "om_x", sender: { id: SELF, name: "我" }, chat_name: undefined })],
      }),
    );
    const dms = await searchDms(SELF, 1, 2);
    expect(dms).toEqual([]);
  });

  it("发送者 id 是别人时保留（方向判定回归）", async () => {
    state.respond = respondByQuery(() =>
      json({
        items: [message({ message_id: "om_in", sender: { id: "ou_other", name: "李四" }, chat_name: undefined })],
      }),
    );
    const dms = await searchDms(SELF, 1, 2);
    expect(dms.map((item) => item.messageId)).toEqual(["om_in"]);
    expect(dms[0]?.senderId).toBe("ou_other");
  });
});

describe("errors", () => {
  it("缺 scope 的 CLI 报错 → lark_permission_denied，且没有回退到整群读取", async () => {
    state.respond = respondByQuery(() => {
      const error = new Error("command failed") as Error & { stderr?: string };
      error.stderr = "missing scope: search:message (99991672)";
      return error;
    });

    await expect(searchGroupMentions(1, 2)).rejects.toThrow("lark_permission_denied");
    expect(state.calls.every((args) => args.includes("+messages-search"))).toBe(true);
    expect(state.calls.some((args) => args.includes("--chat-id"))).toBe(false);
  });

  it("登录态失效的 CLI 报错 → lark_not_logged_in", async () => {
    state.respond = respondByQuery(() => new Error("not logged in"));
    await expect(searchGroupMentions(1, 2)).rejects.toThrow("lark_not_logged_in");
  });

  it("找不到 lark-cli → lark_cli_missing，不发起子进程", async () => {
    state.cliPath = null;
    await expect(searchGroupMentions(1, 2)).rejects.toThrow("lark_cli_missing");
    expect(state.calls).toHaveLength(0);
  });
});

describe("searchMinutes：只按参会关系查", () => {
  it("只查 --participant-ids me，不查 owner（拥有妙记不等于参会）", async () => {
    state.respond = respondByQuery(() =>
      json({
        items: [
          { minute_token: "mt_1", title: "周会", start_time: "1700000000" },
          { minute_token: "mt_1", title: "周会（重复）", start_time: "1700000000" },
          { minute_token: "mt_2", title: "评审", start_time: "1700000100" },
        ],
      }),
    );

    const minutes = await searchMinutes(1, 2);

    expect(minutes.map((item) => item.minuteToken)).toEqual(["mt_1", "mt_2"]);
    expect(minutes[0]?.title).toBe("周会");

    expect(state.calls).toHaveLength(1);
    const args = state.calls[0] ?? [];
    expect(args.slice(0, 2)).toEqual(["minutes", "+search"]);
    expect(args).toContain("--participant-ids");
    expect(args[args.indexOf("--participant-ids") + 1]).toBe("me");
    expect(args).not.toContain("--owner-ids");
    // 该命令没有 --page-all，必须显式给页大小（默认 15 会截断）
    expect(args[args.indexOf("--page-size") + 1]).toBe("30");
    expect(args).not.toContain("--page-all");
    for (const name of ["--start", "--end"]) {
      expect(args[args.indexOf(name) + 1]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    }
  });

  it("用 --page-token 翻页取完，跨页重复的 token 去重", async () => {
    state.respond = respondByQuery((args) => {
      const token = args.includes("--page-token") ? args[args.indexOf("--page-token") + 1] : null;
      if (token === "p2") {
        return json({
          items: [
            { minute_token: "mt_1", title: "周会（重复）", start_time: "1700000000" },
            { minute_token: "mt_3", title: "复盘", start_time: "1700000200" },
          ],
          has_more: false,
        });
      }
      return json({
        items: [
          { minute_token: "mt_1", title: "周会", start_time: "1700000000" },
          { minute_token: "mt_2", title: "评审", start_time: "1700000100" },
        ],
        has_more: true,
        page_token: "p2",
      });
    });

    const minutes = await searchMinutes(1, 2);

    expect(minutes.map((item) => item.minuteToken)).toEqual(["mt_1", "mt_2", "mt_3"]);
    expect(minutes[0]?.title).toBe("周会");

    expect(state.calls).toHaveLength(2);
    expect(state.calls[0]).not.toContain("--page-token");
    const second = state.calls[1] ?? [];
    expect(second[second.indexOf("--page-token") + 1]).toBe("p2");
    // 每一页都保持同一套过滤：参会者是 me，且从不带 --owner-ids
    for (const pageArgs of state.calls) {
      expect(pageArgs[pageArgs.indexOf("--participant-ids") + 1]).toBe("me");
      expect(pageArgs[pageArgs.indexOf("--page-size") + 1]).toBe("30");
      expect(pageArgs).not.toContain("--owner-ids");
    }
  });

  it("服务端一直返回 has_more 时最多翻 5 页就停", async () => {
    state.respond = respondByQuery((args) => {
      const token = args.includes("--page-token") ? args[args.indexOf("--page-token") + 1] : null;
      const page = Number((token ?? "p0").slice(1)) + 1;
      return json({
        items: [{ minute_token: `mt_${page}`, title: `第${page}页`, start_time: "1700000000" }],
        has_more: true,
        page_token: `p${page}`,
      });
    });

    const minutes = await searchMinutes(1, 2);

    expect(state.calls).toHaveLength(5);
    expect(minutes.map((item) => item.minuteToken)).toEqual(["mt_1", "mt_2", "mt_3", "mt_4", "mt_5"]);
  });

  it("服务端重复返回同一 page-token 时停止，不反复请求同一页", async () => {
    state.respond = respondByQuery((args) => {
      const token = args.includes("--page-token") ? args[args.indexOf("--page-token") + 1] : null;
      return json({
        items: [{ minute_token: token ? "mt_2" : "mt_1", title: "页", start_time: "1700000000" }],
        has_more: true,
        // 游标不前进：没有这条护栏就会一直打到页数上限
        page_token: "same",
      });
    });

    const minutes = await searchMinutes(1, 2);

    expect(state.calls).toHaveLength(2);
    expect(minutes.map((item) => item.minuteToken)).toEqual(["mt_1", "mt_2"]);
  });

  it("权限不足时同样落到 lark_permission_denied", async () => {
    state.respond = respondByQuery(() => {
      const error = new Error("command failed") as Error & { stderr?: string };
      error.stderr = "permission denied: minutes:read";
      return error;
    });
    await expect(searchMinutes(1, 2)).rejects.toThrow("lark_permission_denied");
  });
});

describe("fetchMinuteArtifacts：读正文的错误不能吞", () => {
  const found = [
    { minuteToken: "mt_1", title: "周会", startedAt: 1 },
    { minuteToken: "mt_2", title: "评审", startedAt: 2 },
  ];

  it("缺 artifacts scope → lark_permission_denied（不是「成功 0 条」）", async () => {
    state.respond = () => {
      const error = new Error("command failed") as Error & { stderr?: string };
      error.stderr = "missing scope: minutes:minutes.artifacts:read (99991672)";
      return error;
    };

    await expect(fetchMinuteArtifacts(found)).rejects.toThrow("lark_permission_denied");
    // 第一条就确定无权，不再继续打后续条目
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]?.slice(0, 2)).toEqual(["minutes", "+detail"]);
  });

  it("登录态失效同样上抛 lark_not_logged_in", async () => {
    state.respond = () => new Error("not logged in");
    await expect(fetchMinuteArtifacts(found)).rejects.toThrow("lark_not_logged_in");
  });

  it("单条超时只跳过该条，其余条目照常返回", async () => {
    state.respond = (args) => {
      const token = args[args.indexOf("--minute-tokens") + 1];
      if (token === "mt_1") {
        const error = new Error("Command failed: ETIMEDOUT") as Error & { killed?: boolean };
        error.killed = true;
        return error;
      }
      return json(minuteDetail({ summary: "结论", todos: [{ content: "跟进登录模块", is_done: false }] }));
    };

    const artifacts = await fetchMinuteArtifacts(found);

    expect(artifacts.map((item) => item.minuteToken)).toEqual(["mt_2"]);
    expect(artifacts[0]).toMatchObject({
      title: "评审",
      startedAt: 2,
      summary: "结论",
      todos: ["跟进登录模块"],
    });
    expect(state.calls).toHaveLength(2);
    // 只取总结与待办：逐字稿体积大且会落盘，章节/关键词不需要
    for (const call of state.calls) {
      expect(call.slice(0, 2)).toEqual(["minutes", "+detail"]);
      expect(call).toContain("--summary");
      expect(call).toContain("--todo");
      for (const flag of ["--transcript", "--chapter", "--keyword", "--wait-ready"]) {
        expect(call).not.toContain(flag);
      }
    }
  });

  it("单条 5xx 也算单条失败，不拖垮整批", async () => {
    state.respond = (args) => {
      const token = args[args.indexOf("--minute-tokens") + 1];
      if (token === "mt_1") {
        const error = new Error("command failed") as Error & { stderr?: string };
        error.stderr = "internal server error (500)";
        return error;
      }
      return json(minuteDetail({ summary: "结论" }));
    };

    const artifacts = await fetchMinuteArtifacts(found);
    expect(artifacts.map((item) => item.minuteToken)).toEqual(["mt_2"]);
    expect(artifacts[0]?.summary).toBe("结论");
    expect(artifacts[0]?.todos).toEqual([]);
  });

  it("产物在 artifacts 下：summary 是字符串，todos 取每条 content", async () => {
    state.respond = () =>
      json(
        minuteDetail({
          summary: "已确认登录方案",
          todos: [
            { todo_id: "1", content: "补单测", is_done: false },
            { todo_id: "2", content: "更新文档", is_done: true },
            { todo_id: "3", content: "   ", is_done: false },
          ],
          chapters: [{ title: "章节" }],
        }),
      );

    const artifacts = await fetchMinuteArtifacts([{ minuteToken: "mt_1", title: "周会", startedAt: 1 }]);

    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      minuteToken: "mt_1",
      title: "周会",
      ownerName: null,
      startedAt: 1,
      summary: "已确认登录方案",
      // 空白 content 被丢掉；章节不属于总结/待办，不带进结果
      todos: ["补单测", "更新文档"],
    });
  });

  it("顶层空对象或只有 title：视为确实没内容，跳过不报错", async () => {
    state.respond = (args) => {
      const token = args[args.indexOf("--minute-tokens") + 1];
      // mt_1：顶层空对象；mt_2：有标题但没请求到任何产物
      return json(token === "mt_1" ? {} : minuteDetail(undefined, { title: "评审" }));
    };

    const artifacts = await fetchMinuteArtifacts(found);

    expect(artifacts).toEqual([]);
    expect(state.calls).toHaveLength(2);
  });

  it("顶层是陌生形状（{foo:1}）→ lark_unexpected_response，不伪装成「成功 0 条」", async () => {
    state.respond = () => json({ foo: 1 });

    await expect(fetchMinuteArtifacts(found)).rejects.toThrow("lark_unexpected_response");
    // 形状不认识时立刻停下，不再继续打后续条目
    expect(state.calls).toHaveLength(1);
  });

  it("minutes 是空数组时跳过，不报错", async () => {
    state.respond = () => json({ minutes: [] });

    const artifacts = await fetchMinuteArtifacts([{ minuteToken: "mt_1", title: "周会", startedAt: 1 }]);

    expect(artifacts).toEqual([]);
  });

  it("minutes 存在但不是数组（字符串）→ lark_unexpected_response", async () => {
    state.respond = () => json({ minutes: "oops" });

    await expect(fetchMinuteArtifacts(found)).rejects.toThrow("lark_unexpected_response");
    // 键名命中白名单也不能当合法响应，立刻停下
    expect(state.calls).toHaveLength(1);
  });

  it("minutes 存在但不是数组（对象/null）同样上抛", async () => {
    state.respond = () => json({ minutes: { minute_token: "mt_1" } });
    await expect(fetchMinuteArtifacts(found)).rejects.toThrow("lark_unexpected_response");

    state.calls = [];
    state.respond = () => json({ minutes: null });
    await expect(fetchMinuteArtifacts(found)).rejects.toThrow("lark_unexpected_response");
    expect(state.calls).toHaveLength(1);
  });

  it("minutes 首元素无已知字段（{foo:1}）→ lark_unexpected_response", async () => {
    state.respond = () => json({ minutes: [{ foo: 1 }] });

    await expect(fetchMinuteArtifacts(found)).rejects.toThrow("lark_unexpected_response");
    expect(state.calls).toHaveLength(1);
  });

  it("minutes 首元素是空对象时视为没内容，返回 [] 不报错", async () => {
    state.respond = () => json({ minutes: [{}] });

    const artifacts = await fetchMinuteArtifacts([{ minuteToken: "mt_1", title: "周会", startedAt: 1 }]);

    expect(artifacts).toEqual([]);
  });

  it("minutes 首元素含 artifacts：正常解析 summary 与 todos（回归）", async () => {
    state.respond = () =>
      json({ minutes: [{ artifacts: { summary: "结论", todos: [{ content: "补单测" }, "更新文档"] } }] });

    const artifacts = await fetchMinuteArtifacts([{ minuteToken: "mt_1", title: "周会", startedAt: 1 }]);

    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({ title: "周会", summary: "结论", todos: ["补单测", "更新文档"] });
  });
});
