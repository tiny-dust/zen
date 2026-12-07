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

/** 跨时区用例会临时改 TZ，每个用例结束后恢复，避免污染后续断言 */
const ORIGINAL_TZ = process.env.TZ;

beforeEach(() => {
  state.cliPath = "/tmp/lark-cli";
  state.calls = [];
  state.respond = () => ({ stdout: "{}" });
});

afterEach(() => {
  if (ORIGINAL_TZ === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = ORIGINAL_TZ;
  }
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

  it("每一条都读失败时上抛，不返回「成功 0 条」", async () => {
    state.respond = () => {
      const error = new Error("command failed") as Error & { stderr?: string };
      error.stderr = "internal server error (500)";
      return error;
    };

    // 单条可以跳过，但「全部都没读到」不能记成「确实没有行动项」
    await expect(fetchMinuteArtifacts(found)).rejects.toThrow("lark_cli_failed");
    expect(state.calls).toHaveLength(2);
  });

  it("检索阶段解析到的所有者会带进 RawMinutes.ownerName", async () => {
    state.respond = () => json(minuteDetail({ summary: "结论" }));

    const artifacts = await fetchMinuteArtifacts([
      { minuteToken: "mt_1", title: "周会", startedAt: 1, ownerName: "Tina Guo" },
    ]);

    expect(artifacts[0]?.ownerName).toBe("Tina Guo");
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

describe("响应形状：能解析才返回数据，解析不了就报错", () => {
  it("CLI 信封 {ok:true, identity, data:{items}} 能取到消息", async () => {
    state.respond = respondByQuery(() =>
      json({ ok: true, identity: "user", data: { items: [message({ message_id: "om_env" })] } }),
    );

    const messages = await searchGroupMentions(1, 2);

    expect(messages.map((item) => item.messageId)).toEqual(["om_env"]);
  });

  it("{ok:false}（exit code 0）不能当成「0 条」：抛 lark_cli_failed", async () => {
    state.respond = respondByQuery(() =>
      json({ ok: false, identity: "user", error: { code: 12345, message: "internal error" } }),
    );

    await expect(searchGroupMentions(1, 2)).rejects.toThrow("lark_cli_failed");
    // 命令失败时立刻停下，不做第二次请求
    expect(state.calls).toHaveLength(1);
  });

  it("结构不认识（{foo:1} / {}）同样抛错，不谎报成功 0 条", async () => {
    state.respond = respondByQuery(() => json({ foo: 1 }));
    await expect(searchGroupMentions(1, 2)).rejects.toThrow("lark_unexpected_response");

    state.calls = [];
    state.respond = respondByQuery(() => json({}));
    await expect(searchDms(SELF, 1, 2)).rejects.toThrow("lark_unexpected_response");
  });

  it("合法空结果仍是 []：{items:[]} / 直接空数组", async () => {
    state.respond = respondByQuery(() => json({ items: [] }));
    await expect(searchGroupMentions(1, 2)).resolves.toEqual([]);

    state.respond = respondByQuery(() => json([]));
    await expect(searchGroupMentions(1, 2)).resolves.toEqual([]);
  });

  it("直接返回数组形状也能解析", async () => {
    state.respond = respondByQuery(() => json([message({ message_id: "om_arr" })]));
    const messages = await searchGroupMentions(1, 2);
    expect(messages.map((item) => item.messageId)).toEqual(["om_arr"]);
  });

  it("create_time 是 ISO8601 字符串时不被静默丢弃", async () => {
    state.respond = respondByQuery(() =>
      json({
        ok: true,
        identity: "user",
        data: {
          items: [
            message({ message_id: "om_iso", create_time: "2026-03-24T10:00:00+08:00" }),
            message({ message_id: "om_epoch", create_time: "1700000000000" }),
            message({ message_id: "om_bad_time", create_time: "昨天下午" }),
          ],
        },
      }),
    );

    const messages = await searchGroupMentions(1, 2);

    // 解析不出时间的条目仍是脏数据，继续丢弃
    expect(messages.map((item) => item.messageId)).toEqual(["om_iso", "om_epoch"]);
    expect(messages[0]?.sentAt).toBe(Date.parse("2026-03-24T10:00:00+08:00"));
    expect(messages[1]?.sentAt).toBe(1_700_000_000_000);
  });

  it("纪要 +detail 的 CLI 信封被显式解开后取正文", async () => {
    state.respond = () =>
      json({
        ok: true,
        identity: "user",
        data: {
          minutes: [
            { minute_token: "mt_1", title: "周会", artifacts: { summary: "结论", todos: [{ content: "补单测" }] } },
          ],
        },
      });

    const artifacts = await fetchMinuteArtifacts([{ minuteToken: "mt_1", title: "周会", startedAt: 1 }]);

    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({ summary: "结论", todos: ["补单测"] });
  });

  it("纪要 +detail 返回 {ok:false} 时抛错，不记成「确实没内容」", async () => {
    state.respond = () => json({ ok: false, identity: "user", error: { code: 20001 } });

    await expect(fetchMinuteArtifacts([{ minuteToken: "mt_1", title: "周会", startedAt: 1 }])).rejects.toThrow(
      "lark_cli_failed",
    );
  });

  it("纪要 +search 的 CLI 信封同样能取到条目", async () => {
    state.respond = respondByQuery(() =>
      json({ ok: true, identity: "user", data: { items: [{ minute_token: "mt_env", title: "评审" }] } }),
    );

    const minutes = await searchMinutes(1, 2);

    expect(minutes.map((item) => item.minuteToken)).toEqual(["mt_env"]);
  });
});

/**
 * 以下 fixture 照抄 2026-12-04 实测的 `lark-cli ... --as user --format json` 输出：
 * - `create_time` 是 `YYYY-MM-DD HH:mm`（+08:00 本地时间，无时区偏移）
 * - `minutes +search` 的条目只有 token / display_info / meta_data，没有 title / start_time
 */
function realMessagesPayload(): Record<string, unknown> {
  return {
    ok: true,
    identity: "user",
    data: {
      has_more: false,
      messages: [
        {
          chat_id: "oc_real",
          chat_name: "项目群",
          chat_type: "group",
          content: "你来补登录模块单测",
          create_time: "2026-12-04 15:54",
          message_id: "om_real",
          msg_type: "text",
          sender: { id: "ou_other", name: "李四" },
        },
      ],
    },
  };
}

function realMinutesSearchPayload(): Record<string, unknown> {
  return {
    ok: true,
    data: {
      has_more: false,
      items: [
        {
          token: "mt_real",
          display_info: "周会\n2 人参与",
          meta_data: {
            app_link: "https://example.feishu.cn/minutes/obcnxxx",
            description: "所有者: Tina Guo 开始时间: 2026.12.02 19:31:03 时长: 28 分 59 秒",
          },
        },
      ],
      page_token: "",
    },
  };
}

describe("真实 CLI 响应（2026-12-04 实测形状）", () => {
  it("im +messages-search：create_time 为 `YYYY-MM-DD HH:mm` 时能收到 1 条（旧实现全丢）", async () => {
    state.respond = respondByQuery(() => json(realMessagesPayload()));

    const messages = await searchGroupMentions(
      Date.parse("2026-12-04T00:00:00+08:00"),
      Date.parse("2026-12-05T00:00:00+08:00"),
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      messageId: "om_real",
      chatId: "oc_real",
      chatName: "项目群",
      senderName: "李四",
      senderId: "ou_other",
      text: "你来补登录模块单测",
      sourceKind: "group_mention",
    });
    expect(messages[0]?.sentAt).toBe(1_796_370_840_000);
  });

  it("minutes +search：标题/开始时间/所有者从 display_info 与 description 兜底", async () => {
    state.respond = respondByQuery(() => json(realMinutesSearchPayload()));

    const minutes = await searchMinutes(1, 2);

    expect(minutes).toEqual([
      {
        minuteToken: "mt_real",
        // display_info 第一行；`2 人参与` 属于第二行
        title: "周会",
        startedAt: Date.parse("2026-12-02T19:31:03+08:00"),
        ownerName: "Tina Guo",
      },
    ]);
  });

  it("minutes +search：display_info/description 缺失时回退 token + 窗口起点", async () => {
    state.respond = respondByQuery(() =>
      json({ ok: true, data: { has_more: false, items: [{ token: "mt_bare" }] } }),
    );

    const minutes = await searchMinutes(111, 222);

    expect(minutes).toEqual([{ minuteToken: "mt_bare", title: "mt_bare", startedAt: 111, ownerName: null }]);
  });

  it("minutes +detail：真实信封 data.minutes[].artifacts 能取到总结与待办", async () => {
    state.respond = () =>
      json({
        ok: true,
        data: {
          minutes: [
            {
              minute_token: "mt_real",
              title: "周会",
              note_id: "note_1",
              artifacts: { summary: "确认登录方案", todos: [{ content: "补单测" }] },
            },
          ],
        },
      });

    const artifacts = await fetchMinuteArtifacts([
      { minuteToken: "mt_real", title: "周会", startedAt: 1, ownerName: "Tina Guo" },
    ]);

    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      minuteToken: "mt_real",
      title: "周会",
      ownerName: "Tina Guo",
      summary: "确认登录方案",
      todos: ["补单测"],
    });
  });
});

describe("时间解析：固定 Asia/Shanghai，不随系统时区漂移", () => {
  const TIME_ZONES = ["UTC", "America/Los_Angeles", "Asia/Tokyo"];

  async function sentAtOf(createTime: string): Promise<number | null> {
    state.respond = respondByQuery(() =>
      json({ ok: true, data: { messages: [message({ message_id: "om_tz", create_time: createTime })] } }),
    );
    const messages = await searchGroupMentions(1, 2);
    return messages[0]?.sentAt ?? null;
  }

  it.each(TIME_ZONES)("TZ=%s 时 `2026-12-04 15:54` 仍是 +08:00 的时刻", async (tz) => {
    process.env.TZ = tz;

    expect(await sentAtOf("2026-12-04 15:54")).toBe(1_796_370_840_000);
    expect(await sentAtOf("2026-12-04 15:54:30")).toBe(1_796_370_870_000);
    expect(await sentAtOf("2026-12-04")).toBe(1_796_313_600_000);
    // 不带偏移的 ISO 变体同样按 +08:00，不交给 Date.parse 按本地时区解释
    expect(await sentAtOf("2026-12-04T15:54")).toBe(1_796_370_840_000);
  });

  it("字段越界的字符串按脏数据丢弃，不交给 Date 自动进位", async () => {
    state.respond = respondByQuery(() =>
      json({
        ok: true,
        data: {
          messages: [
            message({ message_id: "om_bad_day", create_time: "2026-02-31 10:00" }),
            message({ message_id: "om_bad_hour", create_time: "2026-12-04 25:00" }),
            message({ message_id: "om_ok", create_time: "2026-12-04 15:54" }),
          ],
        },
      }),
    );

    const messages = await searchGroupMentions(1, 2);

    expect(messages.map((item) => item.messageId)).toEqual(["om_ok"]);
  });
});

describe("CLI 以 exit 0 返回 {ok:false} 时的错误码归类", () => {
  it("error.message 命中缺 scope → lark_permission_denied", async () => {
    state.respond = respondByQuery(() =>
      json({
        ok: false,
        error: { type: "api", subtype: "permission", message: "missing scope: minutes:minutes.search:read" },
      }),
    );

    await expect(searchMinutes(1, 2)).rejects.toThrow("lark_permission_denied");
  });

  it("error.hint 说明未登录 → lark_not_logged_in", async () => {
    state.respond = respondByQuery(() =>
      json({ ok: false, error: { type: "auth", message: "unexpected failure", hint: "not logged in, run lark-cli auth login" } }),
    );

    await expect(searchGroupMentions(1, 2)).rejects.toThrow("lark_not_logged_in");
  });

  it("只有无权限错误码 99991672 时也能判成 lark_permission_denied", async () => {
    state.respond = respondByQuery(() => json({ ok: false, error: { code: 99991672 } }));

    await expect(searchGroupMentions(1, 2)).rejects.toThrow("lark_permission_denied");
  });

  it("error 是字符串时同样抛 lark_cli_failed", async () => {
    state.respond = respondByQuery(() => json({ ok: false, error: "invalid argument: --page-size" }));

    await expect(searchGroupMentions(1, 2)).rejects.toThrow("lark_cli_failed");
  });
});
