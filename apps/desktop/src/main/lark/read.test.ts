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

import { fetchMinuteArtifacts, searchMinutes } from "./read";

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
    if (args.includes("+search") || args.includes("+detail")) {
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
  it("纪要 +search 的 CLI 信封 {ok:true, data:{items}} 能取到条目", async () => {
    state.respond = respondByQuery(() =>
      json({
        ok: true,
        data: {
          items: [
            {
              minute_token: "mt_env",
              display_info: "周会\n开始时间: 2026.12.02 10:00:00",
            },
          ],
        },
      }),
    );
    const minutes = await searchMinutes(1, 2);
    expect(minutes.map((item) => item.minuteToken)).toEqual(["mt_env"]);
  });

  it("{ok:false}（exit code 0）不能当成「0 条」：抛 lark_cli_failed", async () => {
    state.respond = respondByQuery(() =>
      json({ ok: false, error: { message: "bad request" } }),
    );
    await expect(searchMinutes(1, 2)).rejects.toThrow("lark_cli_failed");
  });

  it("结构不认识时同样抛错，不谎报成功 0 条", async () => {
    state.respond = respondByQuery(() => json({ foo: 1 }));
    await expect(searchMinutes(1, 2)).rejects.toThrow("lark_unexpected_response");
  });

  it("合法空结果仍是 []：{items:[]} / 直接空数组", async () => {
    state.respond = respondByQuery(() => json({ items: [] }));
    await expect(searchMinutes(1, 2)).resolves.toEqual([]);
    state.respond = respondByQuery(() => json([]));
    await expect(searchMinutes(1, 2)).resolves.toEqual([]);
  });

  it("纪要 +detail 的 CLI 信封被显式解开后取正文", async () => {
    state.respond = respondByQuery(() =>
      json({ ok: true, data: minuteDetail({ summary: "周会总结", todos: [{ content: "跟进" }] }) }),
    );
    const artifacts = await fetchMinuteArtifacts([
      { minuteToken: "mt_1", title: "周会", startedAt: 1 },
    ]);
    expect(artifacts[0]).toMatchObject({ summary: "周会总结", todos: ["跟进"] });
  });

  it("纪要 +detail 返回 {ok:false} 时抛错，不记成「确实没内容」", async () => {
    state.respond = respondByQuery(() => json({ ok: false, error: { message: "denied" } }));
    await expect(
      fetchMinuteArtifacts([{ minuteToken: "mt_1", title: "周会", startedAt: 1 }]),
    ).rejects.toThrow(/lark_/);
  });
});

/** 2026-12-04 实测 `minutes +search` 响应形状（标题/时间/所有者都在自由文本里） */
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
            description: "所有者: Tina Guo\n开始时间: 2026.12.02 19:31:03\n时长: 30 分钟",
          },
        },
      ],
    },
  };
}

describe("真实 CLI 响应（2026-12-04 实测形状）", () => {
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

    await expect(searchMinutes(1, 2)).rejects.toThrow("lark_not_logged_in");
  });

  it("只有无权限错误码 99991672 时也能判成 lark_permission_denied", async () => {
    state.respond = respondByQuery(() => json({ ok: false, error: { code: 99991672 } }));

    await expect(searchMinutes(1, 2)).rejects.toThrow("lark_permission_denied");
  });

  it("error 是字符串时同样抛 lark_cli_failed", async () => {
    state.respond = respondByQuery(() => json({ ok: false, error: "invalid argument: --page-size" }));

    await expect(searchMinutes(1, 2)).rejects.toThrow("lark_cli_failed");
  });
});
