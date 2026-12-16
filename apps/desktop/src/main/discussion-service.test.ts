// 群聊讨论编排：轮次、并发、失败、取消/提前结束的迟到结果、总结重试与持久化。
// 内存 better-sqlite3 建最小 schema，模型与专家全部注入（不触网、不读 ~/.zen）。
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ExpertProfile } from "@vela/shared";
import { DISCUSSION_POST_MAX_CHARS } from "@vela/shared";

const testDb = new Database(":memory:");
testDb.pragma("foreign_keys = ON");
testDb.exec(`
  CREATE TABLE chat_sessions (id TEXT PRIMARY KEY);
  CREATE TABLE session_model_messages (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    message_json TEXT NOT NULL,
    PRIMARY KEY (session_id, seq)
  );
`);

vi.mock("./model-db-connection", () => ({ getDb: vi.fn(() => testDb) }));
// 生产实例会真实补全/读专家配置：测试只用注入的 deps，这里把它们挡掉避免拉起 electron
vi.mock("./model-api", () => ({ completeOnce: vi.fn() }));
vi.mock("./expert-store", () => ({ loadExperts: vi.fn(async () => []) }));

import * as store from "./discussion-store";
import { DiscussionService, discussions } from "./discussion-service";
import { completeOnce } from "./model-api";

import type { DiscussionCompletion } from "./discussion-service";

const SESSION_A = "sess-a";
const SESSION_B = "sess-b";

function expert(id: string, name: string, overrides: Partial<ExpertProfile> = {}): ExpertProfile {
  return {
    id,
    name,
    scope: "后端实现",
    instructions: "",
    model: null,
    enabled: true,
    ...overrides,
  };
}

const EXPERTS: ExpertProfile[] = [
  expert("a", "甲", { scope: "架构" }),
  expert("b", "乙"),
  expert("c", "丙"),
  expert("off", "禁用专家", { enabled: false }),
];

/** 成员发言提示里一定有这句；主持人总结提示里是 JSON 结构说明 */
function isSummaryRequest(input: DiscussionCompletion): boolean {
  return input.system.includes("结构化结论");
}

function conclusionJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    consensus: ["共识一"],
    disagreements: [{ topic: "要不要拆表", positions: [{ memberName: "乙", stance: "先不拆" }] }],
    actions: ["写迁移脚本"],
    openQuestions: ["谁来验收"],
    ...overrides,
  });
}

/** 让已排队的微任务与定时器跑完（编排是 fire-and-forget） */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 轮询等待条件成立（后台编排进度不可直接 await） */
async function waitUntil(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("等待超时");
    }
    await flush();
  }
}

function harness(
  completeImpl: (input: DiscussionCompletion) => Promise<string>,
  options: { experts?: ExpertProfile[]; concurrency?: number } = {},
) {
  const emitted: string[] = [];
  const complete = vi.fn(completeImpl);
  const service = new DiscussionService({
    complete,
    experts: async () => options.experts ?? EXPERTS,
    emit: (summary) => emitted.push(summary.status),
    ...(options.concurrency ? { memberConcurrency: options.concurrency } : {}),
  });
  return { service, complete, emitted };
}

function seedSession(id: string): void {
  testDb.prepare("INSERT OR IGNORE INTO chat_sessions (id) VALUES (?)").run(id);
}

beforeEach(() => {
  // 建表是懒的：先碰一次 store 把表建出来，再清空
  store.listActiveDiscussions();
  testDb.exec("DELETE FROM discussion_posts; DELETE FROM session_discussions; DELETE FROM session_model_messages;");
  testDb.exec("DELETE FROM chat_sessions;");
  seedSession(SESSION_A);
  seedSession(SESSION_B);
});

describe("createDiscussion 入参校验", () => {
  it("成员人数、主持人归属与专家启用状态都要校验", async () => {
    const { service } = harness(async () => "发言");
    await expect(
      service.createDiscussion({ sessionId: SESSION_A, topic: "议题", memberIds: ["a"], hostId: "a" }),
    ).rejects.toThrow(/2–5 人/);
    await expect(
      service.createDiscussion({ sessionId: SESSION_A, topic: "议题", memberIds: ["a", "b"], hostId: "c" }),
    ).rejects.toThrow(/主持人必须是讨论成员/);
    await expect(
      service.createDiscussion({ sessionId: SESSION_A, topic: "议题", memberIds: ["a", "off"], hostId: "a" }),
    ).rejects.toThrow(/未启用或不存在/);
    await expect(
      service.createDiscussion({ sessionId: SESSION_A, topic: "  ", memberIds: ["a", "b"], hostId: "a" }),
    ).rejects.toThrow(/议题不能为空/);
    await expect(
      service.createDiscussion({ sessionId: SESSION_A, topic: "议题", memberIds: ["a", "b"], hostId: "a", rounds: 6 }),
    ).rejects.toThrow(/轮次/);
    await expect(
      service.createDiscussion({ sessionId: "nope", topic: "议题", memberIds: ["a", "b"], hostId: "a" }),
    ).rejects.toThrow(/会话不存在/);
  });

  it("默认最多5轮，成员快照带专家名（历史不受后续改名影响）", async () => {
    const { service } = harness(async () => "发言");
    const discussion = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "议题",
      memberIds: ["a", "b"],
      hostId: "a",
    });
    expect(discussion.rounds).toBe(5);
    expect(discussion.members.map((member) => member.name)).toEqual(["甲", "乙"]);
    expect(discussion.status).toBe("running");
    await service.cancelDiscussion(discussion.id);
  });
});

describe("轮次编排", () => {
  it("最后一轮专家仍能看到首轮全部成员观点", async () => {
    const experts = ["a", "b", "c", "d", "e"].map((id) => expert(id, id));
    const { service, complete } = harness(async (input) =>
      isSummaryRequest(input) ? conclusionJson() : input.system.includes("你是讨论主持人")
        ? "阶段结论" : `${input.system.match(/「([^」]+)」/)?.[1]}-${"观点".repeat(400)}`,
    { experts });
    const discussion = await service.createDiscussion({ sessionId: SESSION_A, topic: "跨端方案", memberIds: experts.map((item) => item.id), hostId: "a", rounds: 5 });
    await service.whenSettled(discussion.id);
    const lastRound = complete.mock.calls.map(([input]) => input as DiscussionCompletion)
      .filter((input) => input.prompt.includes("现在是第 5 轮"));
    expect(lastRound).toHaveLength(5);
    for (const input of lastRound) for (const name of ["a", "b", "c", "d", "e"]) {
      expect(input.prompt).toContain(`第 1 轮`);
      expect(input.prompt).toContain(`${name}-`);
    }
  });

  it("五轮专家讨论使用各自配置模型，并持久化每轮概览", async () => {
    const custom = [expert("a", "甲", { model: { providerId: "p-a", modelId: "m-a" } }), expert("b", "乙")];
    const { service, complete } = harness(async (input) =>
      isSummaryRequest(input) ? conclusionJson() : input.system.includes("你是讨论主持人") ? "本轮已形成阶段结论" : "明确观点",
    { experts: custom });
    const discussion = await service.createDiscussion({ sessionId: SESSION_A, topic: "方案", memberIds: ["a", "b"], hostId: "a", rounds: 5 });
    await service.whenSettled(discussion.id);
    const final = service.getDiscussion(discussion.id)!;
    expect(final.status).toBe("completed");
    expect(final.roundSummaries).toHaveLength(5);
    expect(final.roundSummaries?.[0]?.summary).toBe("本轮已形成阶段结论");
    expect(final.memberStates?.every((item) => item.status === "done")).toBe(true);
    const calls = complete.mock.calls.map(([input]) => input as DiscussionCompletion);
    expect(calls.filter((call) => call.system.includes("你是「甲」"))).toHaveLength(5);
    expect(calls.filter((call) => call.system.includes("你是「甲」")).every((call) => call.providerId === "p-a" && call.modelId === "m-a")).toBe(true);
    expect(calls.filter((call) => call.system.includes("你是「乙」")).every((call) => !call.providerId && !call.modelId)).toBe(true);
    expect(calls.filter(isSummaryRequest).every((call) => call.providerId === "p-a" && call.modelId === "m-a")).toBe(true);
  });

  it("3 轮 × 3 成员 + 每轮阶段结论 + 1 次总结，第 N 轮只看到前 N-1 轮发言", async () => {
    const { service, complete } = harness(async (input) => {
      if (isSummaryRequest(input)) {
        return conclusionJson();
      }
      const speaker = input.system.slice(0, 40);
      return `观点：${speaker.includes("甲") ? "甲" : speaker.includes("乙") ? "乙" : "丙"}`;
    });
    const discussion = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "要不要拆表",
      memberIds: ["a", "b", "c"],
      hostId: "a",
      rounds: 3,
    });
    await service.whenSettled(discussion.id);

    expect(complete).toHaveBeenCalledTimes(3 * 3 + 3 + 1);
    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("completed");
    expect(final.completedRounds).toBe(3);
    expect(final.posts).toHaveLength(9);
    expect(final.conclusion?.coveredRounds).toBe(3);
    expect(final.conclusion?.consensus).toEqual(["共识一"]);
    expect(final.conclusion?.disagreements[0]?.positions[0]?.memberName).toBe("乙");
    expect(final.conclusion?.participation.absent).toHaveLength(0);

    // 首轮成员互相看不到本轮他人发言：三条首轮提示都不含「前几轮已完成发言」
    const prompts = complete.mock.calls.map((call) => (call[0] as DiscussionCompletion).prompt);
    const firstRound = prompts.filter((prompt) => prompt.includes("现在是第 1 轮"));
    expect(firstRound).toHaveLength(3);
    for (const prompt of firstRound) {
      expect(prompt).not.toContain("前几轮已完成发言");
    }
    // 第 2 轮输入带第 1 轮记录（含成员名），且不含第 2 轮的发言
    const secondRound = prompts.filter((prompt) => prompt.includes("现在是第 2 轮"));
    expect(secondRound).toHaveLength(3);
    for (const prompt of secondRound) {
      expect(prompt).toContain("前几轮已完成发言");
      expect(prompt).toContain("第 1 轮");
    }
  });

  it("超长发言截断并标记 truncated", async () => {
    const { service } = harness(async (input) => {
      if (isSummaryRequest(input)) {
        return conclusionJson();
      }
      return "字".repeat(DISCUSSION_POST_MAX_CHARS + 200);
    });
    const discussion = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "议题",
      memberIds: ["a", "b"],
      hostId: "a",
      rounds: 1,
    });
    await service.whenSettled(discussion.id);
    const posts = store.getDiscussion(discussion.id)!.posts;
    expect(posts.every((post) => post.status === "ok")).toBe(true);
    for (const post of posts) {
      expect(post.truncated).toBe(true);
      expect(Array.from(post.text).length).toBeLessThanOrEqual(DISCUSSION_POST_MAX_CHARS + 1);
    }
  });

  it("单个成员失败只记 failed，本轮继续、不重试", async () => {
    let bCalls = 0;
    const { service, complete } = harness(async (input) => {
      if (isSummaryRequest(input)) {
        return conclusionJson();
      }
      if (input.system.includes("「乙」")) {
        bCalls += 1;
        throw new Error("供应商 429：限流");
      }
      return "有观点";
    });
    const discussion = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "议题",
      memberIds: ["a", "b"],
      hostId: "a",
      rounds: 2,
    });
    await service.whenSettled(discussion.id);

    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("completed");
    expect(final.posts).toHaveLength(4);
    const failed = final.posts.filter((post) => post.status === "failed");
    expect(failed).toHaveLength(2);
    expect(failed.every((post) => post.memberId === "b")).toBe(true);
    expect(failed[0]?.error).toContain("429");
    // 每个已排期轮次只调一次，失败不自动重试
    expect(bCalls).toBe(2);
    expect(complete).toHaveBeenCalledTimes(2 * 2 + 2 + 1);
    // 缺席成员与原因写进结论的参与情况
    expect(final.conclusion?.participation.absent).toEqual([
      expect.objectContaining({ memberName: "乙", reason: expect.stringContaining("429") }),
    ]);
    expect(final.conclusion?.participation.present.map((item) => item.memberName)).toEqual(["甲"]);
  });

  it("整轮全员失败 → 讨论 failed，不产结论、不写总结", async () => {
    const { service, complete } = harness(async (input) => {
      if (isSummaryRequest(input)) {
        return conclusionJson();
      }
      throw new Error("模型不可用");
    });
    const discussion = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "议题",
      memberIds: ["a", "b"],
      hostId: "a",
      rounds: 2,
    });
    await service.whenSettled(discussion.id);

    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("failed");
    expect(final.conclusion).toBeNull();
    expect(final.error).toContain("第 1 轮全部成员发言失败");
    expect(final.posts).toHaveLength(2);
    expect(final.posts.every((post) => post.status === "failed")).toBe(true);
    expect(complete).toHaveBeenCalledTimes(2);
  });
});

describe("取消与提前结束", () => {
  it("取消后迟到的模型结果被丢弃：不补发言、不改状态、不补总结", async () => {
    const gates: Array<(text: string) => void> = [];
    const { service, complete } = harness(
      (input) =>
        new Promise<string>((resolve) => {
          if (isSummaryRequest(input)) {
            resolve(conclusionJson());
            return;
          }
          gates.push(resolve);
        }),
    );
    const discussion = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "议题",
      memberIds: ["a", "b"],
      hostId: "a",
      rounds: 2,
    });
    await waitUntil(() => gates.length === 2);

    const cancelled = await service.cancelDiscussion(discussion.id);
    expect(cancelled.status).toBe("cancelled");

    // 迟到的结果陆续返回
    for (const resolve of gates) {
      resolve("迟到的发言");
    }
    await service.whenSettled(discussion.id);
    await flush();

    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("cancelled");
    expect(final.posts).toHaveLength(0);
    expect(final.conclusion).toBeNull();
    // 只调过两次成员发言，总结一次都没发起
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("取消保留已完成轮次的发言（只读）", async () => {
    let holdSecondRound = false;
    const gates: Array<() => void> = [];
    const { service } = harness((input) => {
      if (isSummaryRequest(input)) {
        return Promise.resolve(conclusionJson());
      }
      if (input.prompt.includes("现在是第 2 轮")) {
        holdSecondRound = true;
        return new Promise<string>((resolve) => gates.push(() => resolve("第二轮")));
      }
      return Promise.resolve("第一轮发言");
    });
    const discussion = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "议题",
      memberIds: ["a", "b"],
      hostId: "a",
      rounds: 2,
    });
    await waitUntil(() => holdSecondRound && gates.length === 2);
    await service.cancelDiscussion(discussion.id);
    for (const release of gates) {
      release();
    }
    await service.whenSettled(discussion.id);
    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("cancelled");
    expect(final.completedRounds).toBe(1);
    expect(final.posts).toHaveLength(2);
    expect(final.posts.every((post) => post.round === 1 && post.status === "ok")).toBe(true);
  });

  it("提前结束用已完成发言总结，状态 summarized_early 并注明覆盖轮次", async () => {
    let round2Started = false;
    const gates: Array<() => void> = [];
    const summaryPrompts: string[] = [];
    const { service } = harness((input) => {
      if (isSummaryRequest(input)) {
        summaryPrompts.push(input.prompt);
        return Promise.resolve(conclusionJson());
      }
      if (input.prompt.includes("现在是第 2 轮")) {
        round2Started = true;
        return new Promise<string>((resolve) => gates.push(() => resolve("第二轮发言")));
      }
      return Promise.resolve("第一轮发言");
    });
    const discussion = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "议题",
      memberIds: ["a", "b"],
      hostId: "a",
      rounds: 3,
    });
    await waitUntil(() => round2Started && gates.length === 2);

    await service.finishDiscussion(discussion.id);
    await service.whenSettled(discussion.id);
    // 在途的第二轮结果迟到：必须被丢弃
    for (const release of gates) {
      release();
    }
    await flush();

    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("summarized_early");
    expect(final.completedRounds).toBe(1);
    expect(final.conclusion?.coveredRounds).toBe(1);
    expect(final.posts).toHaveLength(2);
    expect(summaryPrompts).toHaveLength(1);
    expect(summaryPrompts[0]).toContain("已完成 1 / 3 轮");
    // 提前结束不再推进新轮次（第 3 轮不会发起）
    expect(final.posts.every((post) => post.round === 1)).toBe(true);
  });

  it("没有任何已完成发言时不允许提前结束", async () => {
    const { service } = harness(
      (input) =>
        new Promise<string>((resolve) => {
          if (isSummaryRequest(input)) {
            resolve(conclusionJson());
          }
        }),
    );
    const discussion = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "议题",
      memberIds: ["a", "b"],
      hostId: "a",
      rounds: 2,
    });
    await expect(service.finishDiscussion(discussion.id)).rejects.toThrow(/还没有已完成的发言/);
    await service.cancelDiscussion(discussion.id);
  });
});

describe("总结与重试", () => {
  it("临时角色与主持人继承实际阶段模型，重试复用快照，显式专家优先", async () => {
    const runModel = { providerId: "session", modelId: "act" };
    const dedicated = { providerId: "dedicated", modelId: "explicit" };
    let retry = false;
    const { service, complete } = harness(async input => {
      if (isSummaryRequest(input)) {
        if (!retry) throw new Error("超时");
        return conclusionJson();
      }
      return "发言";
    }, { experts: [expert("b", "乙", { model: dedicated })] });
    const { id } = await service.createDiscussion(
      { sessionId: SESSION_A, topic: "方案", memberIds: ["temp", "b"], hostId: "temp", rounds: 1 },
      [expert("temp", "临时主持")],
      runModel,
    );
    await service.whenSettled(id);
    expect(service.getDiscussion(id)?.status).toBe("summary_failed");
    expect(service.getDiscussion(id)?.members.map(m => m.model)).toEqual([runModel, dedicated]);
    retry = true;
    await service.retrySummary(id);
    await service.whenSettled(id);
    expect(service.getDiscussion(id)?.status).toBe("completed");
    expect(complete.mock.calls.map(([input]) => ({ providerId: input.providerId, modelId: input.modelId })))
      .toEqual([runModel, dedicated, runModel, runModel, runModel]);
  });

  it("总结失败落 summary_failed，重试后回到 completed", async () => {
    let summaryCalls = 0;
    const { service, complete } = harness(async (input) => {
      if (isSummaryRequest(input)) {
        summaryCalls += 1;
        if (summaryCalls === 1) {
          throw new Error("模型返回了不可解析的内容");
        }
        return conclusionJson();
      }
      return "发言";
    });
    const discussion = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "议题",
      memberIds: ["a", "b"],
      hostId: "a",
      rounds: 1,
    });
    await service.whenSettled(discussion.id);

    const failed = store.getDiscussion(discussion.id)!;
    expect(failed.status).toBe("summary_failed");
    expect(failed.error).toContain("不可解析");
    expect(failed.posts).toHaveLength(2);
    expect(failed.conclusion).toBeNull();

    // 只有 summary_failed 允许重试
    await service.retrySummary(discussion.id);
    await service.whenSettled(discussion.id);
    const retried = store.getDiscussion(discussion.id)!;
    expect(retried.status).toBe("completed");
    expect(retried.conclusion?.actions).toEqual(["写迁移脚本"]);
    expect(retried.error).toBeUndefined();
    expect(summaryCalls).toBe(2);
    expect(complete).toHaveBeenCalledTimes(2 + 1 + 2);
  });

  it("已完成的讨论重试总结被拒绝", async () => {
    const { service } = harness(async (input) =>
      isSummaryRequest(input) ? conclusionJson() : "发言",
    );
    const discussion = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "议题",
      memberIds: ["a", "b"],
      hostId: "a",
      rounds: 1,
    });
    await service.whenSettled(discussion.id);
    await expect(service.retrySummary(discussion.id)).rejects.toThrow(/只有总结失败/);
  });
});

describe("重启与隔离", () => {
  it("启动扫描把 running/summarizing 标 interrupted，且不自动重跑", async () => {
    const gates: Array<() => void> = [];
    const { service, complete } = harness(
      (input) =>
        new Promise<string>((resolve) => {
          if (isSummaryRequest(input)) {
            resolve(conclusionJson());
            return;
          }
          gates.push(() => resolve("迟到发言"));
        }),
    );
    const discussion = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "议题",
      memberIds: ["a", "b"],
      hostId: "a",
      rounds: 2,
    });
    await waitUntil(() => gates.length === 2);

    expect(store.markInterruptedDiscussions()).toBe(1);
    const interrupted = store.getDiscussion(discussion.id)!;
    expect(interrupted.status).toBe("interrupted");

    for (const release of gates) {
      release();
    }
    await service.whenSettled(discussion.id);
    await flush();

    const final = store.getDiscussion(discussion.id)!;
    expect(final.status).toBe("interrupted");
    expect(final.posts).toHaveLength(0);
    expect(final.conclusion).toBeNull();
    expect(complete).toHaveBeenCalledTimes(2);
    // 已中断的讨论不接受重试总结
    await expect(service.retrySummary(discussion.id)).rejects.toThrow(/只有总结失败/);
  });

  it("会话隔离：仅阻止同会话重复讨论，其他会话可并行", async () => {
    // 只挂住首轮的两个成员请求，后续轮次与总结立即返回
    const gates: Array<() => void> = [];
    let held = 0;
    const { service } = harness((input) => {
      if (isSummaryRequest(input)) {
        return Promise.resolve(conclusionJson());
      }
      if (held < 2) {
        held += 1;
        return new Promise<string>((resolve) => gates.push(() => resolve("发言")));
      }
      return Promise.resolve("发言");
    });
    const first = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "A 的议题",
      memberIds: ["a", "b"],
      hostId: "a",
    });
    await waitUntil(() => gates.length === 2);

    await expect(
      service.createDiscussion({ sessionId: SESSION_A, topic: "又一个", memberIds: ["a", "b"], hostId: "a" }),
    ).rejects.toThrow(/本会话已有讨论进行中/);
    const parallel = await service.createDiscussion({ sessionId: SESSION_B, topic: "另一个会话", memberIds: ["a", "b"], hostId: "a" });
    await service.whenSettled(parallel.id);

    for (const release of gates) {
      release();
    }
    await service.whenSettled(first.id);

    expect(service.listDiscussions(SESSION_A).map((item) => item.topic)).toEqual(["A 的议题"]);
    expect(service.listDiscussions(SESSION_B).map((item) => item.topic)).toEqual(["另一个会话"]);
    // 上一场结束后可以再开一场（换个会话）
    const second = await service.createDiscussion({
      sessionId: SESSION_B,
      topic: "B 的议题",
      memberIds: ["b", "c"],
      hostId: "b",
      rounds: 1,
    });
    await service.whenSettled(second.id);
    expect(service.listDiscussions(SESSION_B).map((item) => item.topic)).toEqual(["B 的议题", "另一个会话"]);
    expect(service.listDiscussions(SESSION_A)).toHaveLength(1);
  });

  it("发言与结论都不写 session_model_messages（不进主会话上下文）", async () => {
    const { service } = harness(async (input) =>
      isSummaryRequest(input) ? conclusionJson() : "发言",
    );
    const discussion = await service.createDiscussion({
      sessionId: SESSION_A,
      topic: "议题",
      memberIds: ["a", "b"],
      hostId: "a",
      rounds: 1,
    });
    await service.whenSettled(discussion.id);
    const rows = testDb
      .prepare("SELECT COUNT(*) AS count FROM session_model_messages WHERE session_id = ?")
      .get(SESSION_A) as { count: number };
    expect(rows.count).toBe(0);
    // 讨论自己的表里有内容
    expect(store.getDiscussion(discussion.id)!.posts).toHaveLength(2);
  });
});

describe("主持人结构化输出恢复", () => {
  const input = { sessionId: SESSION_A, topic: "只读评审筛选条件，不做实施决策", memberIds: ["a", "b", "c"], hostId: "a", rounds: 3 };
  const members = EXPERTS.map(member => ({ ...member, model: { providerId: "p", modelId: "host" } }));

  it("三轮全部成功但主持人返回空对象时，仅修复总结一次，沿用主持人和原始发言", async () => {
    const attempts: DiscussionCompletion[] = [];
    const { service, complete, emitted } = harness(async request => {
      if (request.system.includes("阶段判断")) return "{}";
      if (!isSummaryRequest(request)) return "高频筛选常驻，需核实实际角色";
      attempts.push(request);
      return attempts.length === 1 ? "{}" : JSON.stringify({
        result: { consensus: "高频筛选常驻", openQuestions: ["主要角色？"], actions: [], disagreements: [] },
      });
    }, { experts: members });
    const { id } = await service.createDiscussion(input);
    await service.whenSettled(id);
    const final = store.getDiscussion(id)!;
    expect(final.status).toBe("completed");
    expect(final.conclusion?.consensus).toEqual(["高频筛选常驻"]);
    expect(final.conclusion?.openQuestions).toEqual(["主要角色？"]);
    expect(final.conclusion?.coveredRounds).toBe(3);
    expect(final.posts).toHaveLength(9);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]?.prompt).toContain("高频筛选常驻，需核实实际角色");
    expect(attempts[1]?.prompt).not.toBe(attempts[0]?.prompt);
    expect(attempts[1]).toMatchObject({ modelId: "host", providerId: "p" });
    expect(complete).toHaveBeenCalledTimes(14);
    expect(emitted).not.toContain("summary_failed");
  });

  it("两次无有效总结仍保留失败与手动重试，不把阶段摘要或待办充当共识", async () => {
    let attempts = 0;
    const { service } = harness(async request => {
      if (!isSummaryRequest(request)) return "会议摘录";
      attempts++;
      if (attempts === 1) return '{"summary":"会议摘录"}';
      if (attempts === 2) return '{"consensus":[],"actions":["核对文档"]}';
      return conclusionJson();
    });
    const { id } = await service.createDiscussion(input);
    await service.whenSettled(id);
    expect(attempts).toBe(2);
    expect(store.getDiscussion(id)).toMatchObject({ status: "summary_failed", conclusion: null });
    await service.retrySummary(id);
    await service.whenSettled(id);
    expect(store.getDiscussion(id)?.posts).toHaveLength(9);
    expect(store.getDiscussion(id)?.status).toBe("completed");
    expect(attempts).toBe(3);
  });

  it("主持人使用 JSON 和最终正文，明确拒绝 response_format 的网关只降级一次", async () => {
    const complete = vi.mocked(completeOnce);
    complete.mockReset().mockImplementation(async (_, options) => {
      if (options?.jsonObject) throw Object.assign(new Error("unsupported response_format"), { status: 400 });
      if (options?.system?.includes("阶段判断")) return '{"summary":"阶段摘要"}';
      if (options?.system?.includes("结构化结论")) return conclusionJson();
      return "发言";
    });
    const { id } = await discussions.createDiscussion({ ...input, rounds: 1 }, members);
    await discussions.whenSettled(id);
    const options = complete.mock.calls.map(([, item]) => item);
    expect(options.every(item => item?.finalTextOnly)).toBe(true);
    expect(options.filter(item => item?.jsonObject)).toHaveLength(1);
    expect(options.filter(item => item?.maxTokens === 4096)).toHaveLength(3);
    expect(options.at(-1)).toMatchObject({ jsonObject: false, providerId: "p", modelId: "host" });
    expect(store.getDiscussion(id)?.status).toBe("completed");
    complete.mockReset();
  });

  it("空正文扩大一次总结预算，限流或认证错误不自动重试", async () => {
    const complete = vi.mocked(completeOnce);
    let code = 0;
    complete.mockReset().mockImplementation(async (_, options) => {
      if (!options?.system?.includes("结构化结论")) return "发言";
      if (code) throw Object.assign(new Error("请求失败"), { status: code });
      if (options.maxTokens === 4096) throw new Error("模型未返回文本内容");
      return conclusionJson();
    });
    for (code of [0, 401, 429]) {
      complete.mockClear();
      const { id } = await discussions.createDiscussion({ ...input, rounds: 1 }, members);
      await discussions.whenSettled(id);
      const attempts = complete.mock.calls.filter(([, item]) => item?.system?.includes("结构化结论"));
      expect(attempts.map(([, item]) => item?.maxTokens)).toEqual(code ? [4096] : [4096, 8192]);
      expect(store.getDiscussion(id)?.status).toBe(code ? "summary_failed" : "completed");
    }
    complete.mockReset();
  });

  it("无共识占位词不能提前收敛，另一场正在讨论时不能并发重试旧场", async () => {
    const { service } = harness(async request => {
      if (request.system.includes("阶段判断")) {
        return JSON.stringify({ summary: "分歧尚存", consensusReached: true, consensus: ["未达成共识"], disagreements: [], openQuestions: [] });
      }
      if (isSummaryRequest(request)) return '{"consensus":"暂无共识"}';
      return "仍有分歧";
    });
    const { id } = await service.createDiscussion(input);
    await service.whenSettled(id);
    expect(store.getDiscussion(id)).toMatchObject({ status: "summary_failed", completedRounds: 3 });
    const other = await service.createDiscussion(input);
    await expect(service.retrySummary(id)).rejects.toThrow("本会话已有讨论进行中");
    await service.whenSettled(other.id);
  });

  it("格式修复期间取消，不写入迟到结论", async () => {
    let finish!: (value: string) => void;
    let attempts = 0;
    const { service } = harness(async request => {
      if (!isSummaryRequest(request)) return "发言";
      if (++attempts === 1) return '{"consensus":[';
      return new Promise<string>(resolve => { finish = resolve; });
    });
    const { id } = await service.createDiscussion(input);
    await waitUntil(() => attempts === 2);
    await service.cancelDiscussion(id);
    finish(conclusionJson());
    await service.whenSettled(id);
    expect(store.getDiscussion(id)).toMatchObject({ status: "cancelled", conclusion: null });
  });
});
