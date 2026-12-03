// 建议回复：过滤规则、触发条件与轮次校验。
// 这里只测生成侧的纯逻辑与协调器（模型与界面语言都注入），不触网、不读设置。
import { describe, expect, it, vi } from "vitest";

vi.mock("./model-api", () => ({ completeOnce: vi.fn() }));
vi.mock("./i18n", () => ({ currentLocale: vi.fn(async () => "zh-CN") }));

import {
  REPLY_SUGGESTION_HARD_LIMIT,
  REPLY_SUGGESTION_MAX_CHARS,
  ReplySuggestionCoordinator,
  buildReplySuggestionPrompt,
  sanitizeReplySuggestion,
  shouldRequestReplySuggestion,
} from "./reply-suggestion";

/** 让已排队的 Promise 回调跑完（生成是 fire-and-forget，没有可 await 的句柄） */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("sanitizeReplySuggestion", () => {
  it("正常一句祈使句原样保留", () => {
    expect(sanitizeReplySuggestion("补一个回归测试再修这个问题")).toBe("补一个回归测试再修这个问题");
  });

  it("多行只取第一行，去掉列表符号与包裹引号", () => {
    expect(sanitizeReplySuggestion("- 「先跑一遍现有的测试」\n然后再说别的")).toBe("先跑一遍现有的测试");
    expect(sanitizeReplySuggestion("1. 补上错误分支的断言")).toBe("补上错误分支的断言");
  });

  it("空文本、纯空白、占位「无建议」一律丢弃", () => {
    expect(sanitizeReplySuggestion("")).toBeNull();
    expect(sanitizeReplySuggestion("  \n\t ")).toBeNull();
    expect(sanitizeReplySuggestion("<none>")).toBeNull();
    expect(sanitizeReplySuggestion("NONE")).toBeNull();
    expect(sanitizeReplySuggestion(undefined)).toBeNull();
  });

  it("超过硬上限视为失败，超过目标长度则截断到目标长度内", () => {
    expect(sanitizeReplySuggestion("字".repeat(REPLY_SUGGESTION_HARD_LIMIT + 1))).toBeNull();
    const long = "先补一个回归测试".repeat(8); // 64 字：未到硬上限，截到 40 字内
    const trimmed = sanitizeReplySuggestion(long);
    expect(trimmed).not.toBeNull();
    expect(Array.from(trimmed ?? "").length).toBeLessThanOrEqual(REPLY_SUGGESTION_MAX_CHARS);
  });

  it("危险动作与命令词一律丢弃", () => {
    const dangerous = [
      "先 rm -rf node_modules 再重装",
      "git push 一下看 CI",
      "把工作区 git reset --hard 回到上一版",
      "pnpm add vitest 再补测试",
      "npm install 之后重跑",
      "批量删除旧日志文件",
      "把结论发送给群里",
      "运行 `git diff` 看改动",
    ];
    for (const text of dangerous) {
      expect(sanitizeReplySuggestion(text), text).toBeNull();
    }
  });
});

describe("shouldRequestReplySuggestion", () => {
  it("只有 done(stop) 且有正文才生成", () => {
    expect(shouldRequestReplySuggestion({ doneReason: "stop", assistantText: "改好了" })).toBe(true);
    for (const reason of ["cancelled", "error", "max_steps", undefined] as const) {
      expect(shouldRequestReplySuggestion({ doneReason: reason, assistantText: "改好了" }), String(reason)).toBe(false);
    }
    expect(shouldRequestReplySuggestion({ doneReason: "stop", assistantText: "   " })).toBe(false);
  });

  it("外部 CLI 会话不生成", () => {
    expect(
      shouldRequestReplySuggestion({ doneReason: "stop", assistantText: "改好了", runtimeCli: "claude" }),
    ).toBe(false);
  });
});

describe("buildReplySuggestionPrompt", () => {
  it("按语言给不同指令，并把用户消息与回复尾部带上", () => {
    const zh = buildReplySuggestionPrompt({ userText: "修一下登录", assistantText: "已修好" }, "zh");
    expect(zh.prompt).toContain("不超过 40 个字符");
    expect(zh.prompt).toContain("修一下登录");
    expect(zh.prompt).toContain("已修好");

    const en = buildReplySuggestionPrompt({ userText: "fix login", assistantText: "done" }, "en");
    expect(en.prompt).toContain("at most 40 characters");
    expect(en.system).toMatch(/suggest the next chat message/i);
  });
});

describe("ReplySuggestionCoordinator", () => {
  function createCoordinator(output: string | (() => Promise<string>) = "补一个回归测试") {
    const complete = vi.fn(
      typeof output === "function" ? output : async () => output,
    );
    const coordinator = new ReplySuggestionCoordinator({
      complete,
      locale: async () => "zh",
    });
    return { coordinator, complete };
  }

  const requestOf = (sessionId: string, roundId: string) => ({
    sessionId,
    roundId,
    userText: "修一下登录",
    assistantText: "已修好",
    emit: vi.fn(),
  });

  it("同一轮正常回调一条建议（事件带 sessionId / roundId / text）", async () => {
    const { coordinator } = createCoordinator();
    const roundId = coordinator.beginRound("s1");
    const request = requestOf("s1", roundId);
    coordinator.request(request);
    await flush();
    expect(request.emit).toHaveBeenCalledWith({
      type: "reply_suggestion",
      sessionId: "s1",
      roundId,
      text: "补一个回归测试",
    });
  });

  it("每轮最多一条：重复请求不再调模型", async () => {
    const { coordinator, complete } = createCoordinator();
    const roundId = coordinator.beginRound("s1");
    coordinator.request(requestOf("s1", roundId));
    await flush();
    coordinator.request(requestOf("s1", roundId));
    await flush();
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("roundId 不是当前轮（之前那次发送）直接丢弃，不调模型", async () => {
    const { coordinator, complete } = createCoordinator();
    const stale = coordinator.beginRound("s1");
    coordinator.beginRound("s1");
    coordinator.request(requestOf("s1", stale));
    await flush();
    expect(complete).not.toHaveBeenCalled();
  });

  it("回调迟到：期间有新 send（beginRound）则丢弃结果", async () => {
    let resolveComplete: ((text: string) => void) | undefined;
    const { coordinator } = createCoordinator(
      () =>
        new Promise<string>((resolve) => {
          resolveComplete = resolve;
        }),
    );
    const roundId = coordinator.beginRound("s1");
    const request = requestOf("s1", roundId);
    coordinator.request(request);
    await flush();

    coordinator.beginRound("s1"); // 用户又发了一条
    resolveComplete?.("补一个回归测试");
    await flush();
    expect(request.emit).not.toHaveBeenCalled();
  });

  it("模型失败 / 输出不安全 / 输出为空：静默丢弃，不抛错", async () => {
    const cases: Array<() => Promise<string>> = [
      () => Promise.reject(new Error("请求超时（8 秒）")),
      async () => "先 git push 一下",
      async () => "   ",
    ];
    for (const complete of cases) {
      const { coordinator } = createCoordinator(complete);
      const roundId = coordinator.beginRound("s1");
      const request = requestOf("s1", roundId);
      expect(() => coordinator.request(request)).not.toThrow();
      await flush();
      expect(request.emit).not.toHaveBeenCalled();
    }
  });

  it("不同会话互不影响", async () => {
    const { coordinator } = createCoordinator();
    const roundA = coordinator.beginRound("a");
    coordinator.beginRound("b");
    const request = requestOf("a", roundA);
    coordinator.request(request);
    await flush();
    // a 自己的轮次没被 b 顶掉
    expect(request.emit).toHaveBeenCalledTimes(1);
  });
});
