// 群聊讨论独立验收（测试专家）：D1–D9 逐条判定。
// 真实 DiscussionService + 真实 discussion-store（内存 better-sqlite3），模型/专家全部注入假实现，
// 不触网、不读 ~/.zen、不启动 electron。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ExpertProfile } from "@vela/shared";

const db = new Database(":memory:");
db.pragma("foreign_keys = ON");
db.exec(`
  CREATE TABLE chat_sessions (id TEXT PRIMARY KEY);
  CREATE TABLE session_model_messages (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    message_json TEXT NOT NULL,
    PRIMARY KEY (session_id, seq)
  );
  CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL);
`);

vi.mock("./model-db-connection", () => ({ getDb: vi.fn(() => db) }));
// 生产实例的补全/专家来源在这里被挡掉：验收只走注入依赖，且能反证生产路径没被调用
vi.mock("./model-api", () => ({ completeOnce: vi.fn(async () => "生产补全不应被调用") }));
vi.mock("./expert-store", () => ({ loadExperts: vi.fn(async () => []) }));

import * as modelApi from "./model-api";
import { buildMemberSystemPrompt } from "./discussion-prompts";
import { DiscussionService } from "./discussion-service";
import * as store from "./discussion-store";

import type { DiscussionCompletion } from "./discussion-service";

const SESSION_A = "acc-a";
const SESSION_B = "acc-b";

const EXPERTS: ExpertProfile[] = [
  { id: "e1", name: "甲", scope: "架构", instructions: "", model: null, enabled: true },
  { id: "e2", name: "乙", scope: "", instructions: "", model: null, enabled: true },
  { id: "e3", name: "丙", scope: "测试", instructions: "", model: null, enabled: true },
];

const MODULE_DIR = fileURLToPath(new URL("./", import.meta.url));

function isSummaryRequest(input: DiscussionCompletion): boolean {
  return input.system.includes("结构化结论");
}

function speakerOf(system: string): string {
  return /你是「(.+?)」/.exec(system)?.[1] ?? "";
}

function roundOf(prompt: string): number {
  return Number(/现在是第 (\d+) 轮/.exec(prompt)?.[1] ?? 0);
}

function conclusionJson(): string {
  return JSON.stringify({
    consensus: ["先补测试"],
    disagreements: [{ topic: "拆不拆", positions: [{ memberName: "乙", stance: "先不拆" }] }],
    actions: ["写迁移脚本"],
    openQuestions: ["谁验收"],
  });
}

function gate(): { promise: Promise<string>; resolve: (text: string) => void } {
  let resolve!: (text: string) => void;
  const promise = new Promise<string>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitUntil(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("等待超时");
    }
    await flush();
  }
}

interface Harness {
  service: DiscussionService;
  calls: DiscussionCompletion[];
  summaryPrompts: string[];
}

function harness(handler: (input: DiscussionCompletion) => Promise<string>): Harness {
  const calls: DiscussionCompletion[] = [];
  const service = new DiscussionService({
    complete: vi.fn(async (input: DiscussionCompletion) => {
      calls.push(input);
      return handler(input);
    }),
    experts: async () => EXPERTS,
    emit: () => {},
  });
  return {
    service,
    calls,
    get summaryPrompts() {
      return calls.filter(isSummaryRequest).map((call) => call.prompt);
    },
  };
}

function summaryCalls(h: Harness): number {
  return h.calls.filter(isSummaryRequest).length;
}

function create(h: Harness, over: Partial<Parameters<DiscussionService["createDiscussion"]>[0]> = {}) {
  return h.service.createDiscussion({
    sessionId: SESSION_A,
    topic: "登录要不要拆 store",
    memberIds: ["e1", "e2"],
    hostId: "e1",
    rounds: 1,
    ...over,
  });
}

function postCount(): number {
  return (db.prepare("SELECT COUNT(*) AS count FROM discussion_posts").get() as { count: number })
    .count;
}

function taskCount(): number {
  return (db.prepare("SELECT COUNT(*) AS count FROM tasks").get() as { count: number }).count;
}

function modelMessageCount(): number {
  return (
    db.prepare("SELECT COUNT(*) AS count FROM session_model_messages").get() as { count: number }
  ).count;
}

beforeEach(() => {
  store.listActiveDiscussions(); // 懒建表：先碰一次把 discussion 两张表建出来
  db.exec(
    "DELETE FROM discussion_posts; DELETE FROM session_discussions; DELETE FROM session_model_messages; DELETE FROM tasks; DELETE FROM chat_sessions;",
  );
  db.prepare("INSERT INTO chat_sessions (id) VALUES (?)").run(SESSION_A);
  db.prepare("INSERT INTO chat_sessions (id) VALUES (?)").run(SESSION_B);
  vi.clearAllMocks();
});

describe("D1 轮次编排", () => {
  it("3 轮 × 3 成员 + 每轮结论 + 1 次总结，同轮互不可见，轮次上限 5 被强制", async () => {
    const h = harness(async (input) => {
      if (isSummaryRequest(input)) {
        return conclusionJson();
      }
      return `R${roundOf(input.prompt)}-${speakerOf(input.system)}`;
    });
    const discussion = await create(h, {
      memberIds: ["e1", "e2", "e3"],
      rounds: 3,
      topic: "拆不拆 store",
    });
    await h.service.whenSettled(discussion.id);

    expect(h.calls).toHaveLength(3 * 3 + 3 + 1);
    expect(summaryCalls(h)).toBe(1);
    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("completed");
    expect(final.completedRounds).toBe(3);
    expect(final.posts).toHaveLength(9);
    expect([...new Set(final.posts.map((post) => post.round))].sort()).toEqual([1, 2, 3]);
    expect(final.conclusion?.coveredRounds).toBe(3);

    // 同轮成员互相看不到本轮发言：第 N 轮的任何提示都不含本轮的产出
    for (const round of [1, 2, 3]) {
      const roundPrompts = h.calls.filter(
        (call) => call.system.includes("正在参加一场多人讨论") && roundOf(call.prompt) === round,
      );
      expect(roundPrompts).toHaveLength(3);
      for (const call of roundPrompts) {
        for (const name of ["甲", "乙", "丙"]) {
          expect(call.prompt).not.toContain(`R${round}-${name}`);
        }
      }
    }
    // 第 2 轮输入 = 第 1 轮全员发言
    for (const call of h.calls.filter(
      (item) => item.system.includes("正在参加一场多人讨论") && roundOf(item.prompt) === 2,
    )) {
      for (const name of ["甲", "乙", "丙"]) {
        expect(call.prompt).toContain(`R1-${name}`);
      }
    }
    // 第 3 轮输入 = 第 1+2 轮
    for (const call of h.calls.filter(
      (item) => item.system.includes("正在参加一场多人讨论") && roundOf(item.prompt) === 3,
    )) {
      expect(call.prompt).toContain("R1-甲");
      expect(call.prompt).toContain("R2-丙");
    }
    // 上限：6 轮被拒；1 轮仍可用于短讨论。
    await expect(create(h, { rounds: 6 })).rejects.toThrow(/轮次/);
    await expect(create(h, { rounds: 0 })).rejects.toThrow(/轮次/);
    const single = await create(h, {
      sessionId: SESSION_B,
      memberIds: ["e1", "e2", "e3"],
      rounds: 1,
    });
    await h.service.whenSettled(single.id);
    expect(store.getDiscussion(single.id)!.status).toBe("completed");
    expect(new Set(store.getDiscussion(single.id)!.posts.map((post) => post.round))).toEqual(
      new Set([1]),
    );
  });
});

describe("D2 成员失败与整轮失败", () => {
  it("单成员失败本轮继续、结论标注缺席原因", async () => {
    const h = harness(async (input) => {
      if (isSummaryRequest(input)) {
        return conclusionJson();
      }
      if (speakerOf(input.system) === "乙") {
        throw new Error("供应商 429：限流");
      }
      return `R${roundOf(input.prompt)}-${speakerOf(input.system)}`;
    });
    const discussion = await create(h, { memberIds: ["e1", "e2", "e3"], rounds: 2 });
    await h.service.whenSettled(discussion.id);

    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("completed");
    expect(final.completedRounds).toBe(2);
    expect(final.posts).toHaveLength(6);
    const failed = final.posts.filter((post) => post.status === "failed");
    expect(failed).toHaveLength(2);
    expect(failed.every((post) => post.memberId === "e2")).toBe(true);
    expect(final.conclusion?.participation.present.map((item) => item.memberName)).toEqual([
      "甲",
      "丙",
    ]);
    expect(final.conclusion?.participation.absent).toEqual([
      expect.objectContaining({ memberName: "乙", reason: expect.stringContaining("429") }),
    ]);
    expect(summaryCalls(h)).toBe(1);
    // 失败不重试：乙每轮只调一次
    expect(h.calls.filter((call) => speakerOf(call.system) === "乙")).toHaveLength(2);
  });

  it("整轮全员失败 → failed，不产结论也不发总结", async () => {
    const h = harness(async (input) => {
      if (isSummaryRequest(input)) {
        return conclusionJson();
      }
      throw new Error("模型不可用");
    });
    const discussion = await create(h, { rounds: 3 });
    await h.service.whenSettled(discussion.id);

    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("failed");
    expect(final.conclusion).toBeNull();
    expect(final.error).toContain("第 1 轮全部成员发言失败");
    expect(final.posts).toHaveLength(2);
    expect(final.posts.every((post) => post.status === "failed")).toBe(true);
    expect(final.completedRounds).toBe(0);
    expect(summaryCalls(h)).toBe(0);
    expect(h.calls).toHaveLength(2);
  });
});

describe("D3 取消后迟到结果零写入", () => {
  it("发言轮在途时取消：迟到发言不落库、状态仍 cancelled、无结论", async () => {
    const gates: Array<ReturnType<typeof gate>> = [];
    const h = harness((input) => {
      if (isSummaryRequest(input)) {
        return Promise.resolve(conclusionJson());
      }
      const pending = gate();
      gates.push(pending);
      return pending.promise;
    });
    const discussion = await create(h, { rounds: 2 });
    await waitUntil(() => gates.length === 2);

    const cancelled = await h.service.cancelDiscussion(discussion.id);
    expect(cancelled.status).toBe("cancelled");
    // 迟到的首轮结果 + 取消后可能产生的后续调用结果
    for (const pending of gates) {
      pending.resolve("迟到的发言");
    }
    await h.service.whenSettled(discussion.id);
    await flush();
    await flush();

    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("cancelled");
    expect(final.posts).toHaveLength(0);
    expect(postCount()).toBe(0);
    expect(final.conclusion).toBeNull();
    expect(summaryCalls(h)).toBe(0);
    expect(final.generation).toBeGreaterThan(discussion.generation);
    // 再取消一次不改变任何东西
    const again = await h.service.cancelDiscussion(discussion.id);
    expect(again.status).toBe("cancelled");
    expect(postCount()).toBe(0);
  });

  it("总结在途时取消：迟到的总结不写结论、不回退状态", async () => {
    const summaryGate = gate();
    const h = harness((input) => {
      if (isSummaryRequest(input)) {
        return summaryGate.promise;
      }
      return Promise.resolve("发言");
    });
    const discussion = await create(h, { rounds: 1 });
    await waitUntil(() => summaryCalls(h) === 1);
    expect(store.getDiscussion(discussion.id)!.status).toBe("summarizing");

    const cancelled = await h.service.cancelDiscussion(discussion.id);
    expect(cancelled.status).toBe("cancelled");

    summaryGate.resolve(conclusionJson());
    await h.service.whenSettled(discussion.id);
    await flush();

    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("cancelled");
    expect(final.conclusion).toBeNull();
    expect(final.completedRounds).toBe(1);
    expect(final.posts).toHaveLength(2);
  });
});

describe("D4 提前结束并总结", () => {
  it("用已完成发言总结、coveredRounds 正确、在途轮被丢弃、重复点击只产一份结论", async () => {
    const summaryGate = gate();
    const inFlight: Array<ReturnType<typeof gate>> = [];
    const h = harness((input) => {
      if (isSummaryRequest(input)) {
        return summaryGate.promise;
      }
      if (roundOf(input.prompt) >= 2) {
        const pending = gate();
        inFlight.push(pending);
        return pending.promise;
      }
      return Promise.resolve(`R1-${speakerOf(input.system)}`);
    });
    const discussion = await create(h, { rounds: 3 });
    await waitUntil(() => inFlight.length === 2);

    const first = await h.service.finishDiscussion(discussion.id);
    expect(first.status).toBe("summarizing");
    // 重复点击：仍停在 summarizing，不发起第二次总结
    const second = await h.service.finishDiscussion(discussion.id);
    expect(second.status).toBe("summarizing");
    expect(summaryCalls(h)).toBe(1);

    for (const pending of inFlight) {
      pending.resolve("R2-在途发言");
    }
    summaryGate.resolve(conclusionJson());
    await h.service.whenSettled(discussion.id);
    await flush();
    await flush();

    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("summarized_early");
    expect(final.completedRounds).toBe(1);
    expect(final.posts).toHaveLength(2);
    expect(final.posts.every((post) => post.round === 1)).toBe(true);
    expect(final.conclusion?.coveredRounds).toBe(1);
    expect(h.summaryPrompts).toHaveLength(1);
    expect(h.summaryPrompts[0]).toContain("已完成 1 / 3 轮");
    // 第 3 轮从未发起（2 首轮 + 1 轮次结论 + 2 在途 + 1 总结）
    expect(h.calls).toHaveLength(6);
    expect(h.calls.some((call) => !isSummaryRequest(call) && roundOf(call.prompt) === 3)).toBe(
      false,
    );
  });

  it("没有已完成发言时不允许提前结束", async () => {
    const gates: Array<ReturnType<typeof gate>> = [];
    const h = harness(() => {
      const pending = gate();
      gates.push(pending);
      return pending.promise;
    });
    const discussion = await create(h, { rounds: 2 });
    await waitUntil(() => gates.length === 2);
    await expect(h.service.finishDiscussion(discussion.id)).rejects.toThrow(/还没有已完成的发言/);
    await h.service.cancelDiscussion(discussion.id);
    for (const pending of gates) {
      pending.resolve("迟到");
    }
    await h.service.whenSettled(discussion.id);
    expect(store.getDiscussion(discussion.id)!.posts).toHaveLength(0);
  });
});

describe("D5 会话隔离与上下文隔离", () => {
  it("会话 A 的讨论不出现在 B；发言不写 session_model_messages", async () => {
    const h = harness(async (input) =>
      isSummaryRequest(input) ? conclusionJson() : `R${roundOf(input.prompt)}-${speakerOf(input.system)}`,
    );
    const a = await create(h, { sessionId: SESSION_A, topic: "A 的议题", rounds: 2 });
    await h.service.whenSettled(a.id);
    const b = await h.service.createDiscussion({
      sessionId: SESSION_B,
      topic: "B 的议题",
      memberIds: ["e2", "e3"],
      hostId: "e2",
      rounds: 1,
    });
    await h.service.whenSettled(b.id);

    expect(h.service.listDiscussions(SESSION_A).map((item) => item.topic)).toEqual(["A 的议题"]);
    expect(h.service.listDiscussions(SESSION_B).map((item) => item.topic)).toEqual(["B 的议题"]);
    expect(h.service.listDiscussions("acc-none")).toEqual([]);
    // 发言与结论都在自己的两张表里，主会话消息表一行不变
    expect(postCount()).toBe(4 + 2);
    expect(modelMessageCount()).toBe(0);
    // 摘要只含本会话
    const summaries = h.service.listDiscussions(SESSION_A);
    expect(summaries[0]?.sessionId).toBe(SESSION_A);
    expect(summaries[0]?.conclusion?.consensus).toEqual(["先补测试"]);
    expect(store.listActiveDiscussions()).toHaveLength(0);
  });
});

describe("D6 重启遗留", () => {
  it("running → interrupted，不自动重跑、不允许重试总结", async () => {
    const gates: Array<ReturnType<typeof gate>> = [];
    const h = harness((input) => {
      if (isSummaryRequest(input)) {
        return Promise.resolve(conclusionJson());
      }
      const pending = gate();
      gates.push(pending);
      return pending.promise;
    });
    const discussion = await create(h, { rounds: 2 });
    await waitUntil(() => gates.length === 2);
    const callsBefore = h.calls.length;

    expect(store.markInterruptedDiscussions()).toBe(1);
    expect(store.getDiscussion(discussion.id)!.status).toBe("interrupted");

    for (const pending of gates) {
      pending.resolve("迟到发言");
    }
    await h.service.whenSettled(discussion.id);
    await flush();
    await flush();

    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("interrupted");
    expect(final.posts).toHaveLength(0);
    expect(final.conclusion).toBeNull();
    expect(h.calls).toHaveLength(callsBefore); // 不自动重跑、不补总结
    await expect(h.service.retrySummary(discussion.id)).rejects.toThrow(/只有总结失败/);
    await expect(h.service.finishDiscussion(discussion.id)).rejects.toThrow(/只有进行中/);
    expect((await h.service.cancelDiscussion(discussion.id)).status).toBe("interrupted");
  });

  it("summarizing → interrupted，迟到的总结不写结论", async () => {
    const summaryGate = gate();
    const h = harness((input) =>
      isSummaryRequest(input) ? summaryGate.promise : Promise.resolve("发言"),
    );
    const discussion = await create(h, { rounds: 1 });
    await waitUntil(() => summaryCalls(h) === 1);

    expect(store.markInterruptedDiscussions()).toBe(1);
    expect(store.getDiscussion(discussion.id)!.status).toBe("interrupted");

    summaryGate.resolve(conclusionJson());
    await h.service.whenSettled(discussion.id);
    await flush();

    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("interrupted");
    expect(final.conclusion).toBeNull();
    expect(final.posts).toHaveLength(2);
  });
});

describe("D7 零工具调用", () => {
  it("全链路只调 completeOnce：参数只有 system/prompt，生产补全路径未被触发", async () => {
    const h = harness(async (input) => {
      if (isSummaryRequest(input)) {
        return conclusionJson();
      }
      return `R${roundOf(input.prompt)}-${speakerOf(input.system)}`;
    });
    const discussion = await create(h, {
      memberIds: ["e1", "e2", "e3"],
      rounds: 2,
      topic: "零工具验证",
    });
    await h.service.whenSettled(discussion.id);

    expect(h.calls).toHaveLength(2 * 3 + 2 + 1);
    for (const call of h.calls) {
      // 契约上只有提示词：没有 tools / 工具结果 / 会话消息
      expect(Object.keys(call).sort()).toEqual(["prompt", "system"]);
      expect(typeof call.prompt).toBe("string");
      expect(call.prompt).not.toContain("tool_call");
    }
    // 生产装配用的 completeOnce 一次都没被调用（验收跑的是注入依赖）
    expect(vi.mocked(modelApi.completeOnce)).not.toHaveBeenCalled();
    expect(modelMessageCount()).toBe(0);
    // 成员提示词明确禁止工具与审批
    const system = buildMemberSystemPrompt({ id: "e1", name: "甲" });
    expect(system).toContain("不调用工具");
    expect(system).toContain("不请求审批");
  });

  it("讨论模块的依赖面被钉死：只能引 shared/自身/专家/模型，不能引工具、终端、审批、任务", () => {
    const allowed = new Set([
      "@vela/shared",
      "node:crypto",
      "electron",
      "./discussion-concurrency",
      "./discussion-prompts",
      "./discussion-service",
      "./discussion-store",
      "./expert-store",
      "./model-api",
      "./model-db-connection",
      // 只读会话团队列表与状态事件；不引入成员工具执行或终端能力。
      "./session-team-store",
    ]);
    const files = [
      "discussion-service.ts",
      "discussion-store.ts",
      "discussion-prompts.ts",
      "discussion-concurrency.ts",
      "discussion-ipc.ts",
    ];
    for (const file of files) {
      const source = readFileSync(`${MODULE_DIR}${file}`, "utf8");
      const specifiers = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((hit) => hit[1]!);
      for (const specifier of specifiers) {
        expect(allowed.has(specifier), `${file} 引入了未授权依赖 ${specifier}`).toBe(true);
      }
      expect(source).not.toMatch(/\b(tools?|toolCalls?|approval|terminal|pty)\b\s*[:,)]/);
    }
    // 补全选项里没有 tools 字段（唯一的模型出入口）
    const modelApiSource = readFileSync(`${MODULE_DIR}model-api.ts`, "utf8");
    const options = /interface CompleteOnceOptions \{[\s\S]*?\n\}/.exec(modelApiSource)?.[0] ?? "";
    expect(options).toContain("system?");
    expect(options).not.toMatch(/\btools\b/);
  });
});

describe("D8 转任务只预填", () => {
  it("讨论完成/取消都不写任务库：结论只存在于讨论表", async () => {
    const h = harness(async (input) =>
      isSummaryRequest(input) ? conclusionJson() : `R${roundOf(input.prompt)}-${speakerOf(input.system)}`,
    );
    const done = await create(h, { rounds: 1 });
    await h.service.whenSettled(done.id);
    expect(store.getDiscussion(done.id)!.conclusion).not.toBeNull();
    expect(taskCount()).toBe(0);

    const gates: Array<ReturnType<typeof gate>> = [];
    const h2 = harness((input) => {
      if (isSummaryRequest(input)) {
        return Promise.resolve(conclusionJson());
      }
      const pending = gate();
      gates.push(pending);
      return pending.promise;
    });
    const cancelled = await create(h2, { rounds: 2 });
    await waitUntil(() => gates.length === 2);
    await h2.service.cancelDiscussion(cancelled.id);
    for (const pending of gates) {
      pending.resolve("迟到");
    }
    await h2.service.whenSettled(cancelled.id);
    await flush();
    // 取消的讨论没有结论，也没有任何任务落库
    expect(store.getDiscussion(cancelled.id)!.conclusion).toBeNull();
    expect(taskCount()).toBe(0);
  });
});

describe("D9 总结失败与重试", () => {
  it("summary_failed 可重试，成功后清 error、发言不重复", async () => {
    let summaryAttempt = 0;
    const h = harness(async (input) => {
      if (isSummaryRequest(input)) {
        summaryAttempt += 1;
        return summaryAttempt === 1 ? "抱歉，我无法给出结论" : conclusionJson();
      }
      return "发言";
    });
    const discussion = await create(h, { rounds: 2 });
    await h.service.whenSettled(discussion.id);

    const failed = store.getDiscussion(discussion.id)!;
    expect(failed.status).toBe("summary_failed");
    expect(failed.error).toContain("总结未返回可解析的 JSON");
    expect(failed.conclusion).toBeNull();
    expect(failed.posts).toHaveLength(4);
    expect(taskCount()).toBe(0);

    await h.service.retrySummary(discussion.id);
    await h.service.whenSettled(discussion.id);

    const retried = store.getDiscussion(discussion.id)!;
    expect(retried.status).toBe("completed");
    expect(retried.error).toBeUndefined();
    expect(retried.conclusion?.actions).toEqual(["写迁移脚本"]);
    expect(retried.conclusion?.coveredRounds).toBe(2);
    expect(retried.posts).toHaveLength(4); // 重试不重复落发言
    expect(summaryCalls(h)).toBe(2);
    // 成功后再重试被拒
    await expect(h.service.retrySummary(discussion.id)).rejects.toThrow(/只有总结失败/);
  });

  it("重试期间重复点击不会生成第二份总结", async () => {
    const summaryGate = gate();
    let summaryAttempt = 0;
    const h = harness(async (input) => {
      if (isSummaryRequest(input)) {
        summaryAttempt += 1;
        return summaryAttempt === 1 ? "不是 JSON" : summaryGate.promise;
      }
      return "发言";
    });
    const discussion = await create(h, { rounds: 1 });
    await h.service.whenSettled(discussion.id);
    expect(store.getDiscussion(discussion.id)!.status).toBe("summary_failed");

    await h.service.retrySummary(discussion.id);
    expect(store.getDiscussion(discussion.id)!.status).toBe("summarizing");
    await expect(h.service.retrySummary(discussion.id)).rejects.toThrow(/只有总结失败/);
    expect(summaryCalls(h)).toBe(2);

    summaryGate.resolve(conclusionJson());
    await h.service.whenSettled(discussion.id);
    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("completed");
    expect(summaryCalls(h)).toBe(2);
  });
});
