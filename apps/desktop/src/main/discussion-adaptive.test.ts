import Database from "better-sqlite3";
import { beforeEach, expect, it, vi } from "vitest";
import type { ExpertProfile } from "@vela/shared";

const db = new Database(":memory:");
db.exec("CREATE TABLE chat_sessions (id TEXT PRIMARY KEY)");
vi.mock("./model-db-connection", () => ({ getDb: () => db }));
vi.mock("./model-api", () => ({ completeOnce: vi.fn() }));
vi.mock("./expert-store", () => ({ loadExperts: async () => [] }));
import { DiscussionService } from "./discussion-service";
import { getDiscussion, listActiveDiscussions } from "./discussion-store";
import type { DiscussionCompletion } from "./discussion-service";

const experts: ExpertProfile[] = ["a", "b"].map((id) => ({ id, name: id, scope: id, instructions: "", enabled: true, model: null }));
const input = { sessionId: "s1", topic: "数据更新方案", memberIds: ["a", "b"], hostId: "a", rounds: 5 };
const conclusion = (consensus = ["先验证再发布"]) => JSON.stringify({ consensus, disagreements: [], actions: ["执行验证"], openQuestions: [] });
const round = (reached: boolean, openQuestions: string[] = []) => JSON.stringify({ summary: "本轮判断", consensusReached: reached, consensus: reached ? ["先验证再发布"] : [], disagreements: reached ? [] : ["发布时机未定"], openQuestions });
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function until(check: () => boolean) {
  for (let i = 0; i < 100; i++) { if (check()) return; await pause(); }
  throw new Error("讨论没有进入预期状态");
}
function service(complete: (input: DiscussionCompletion) => Promise<string>) {
  return new DiscussionService({ complete, experts: async () => experts, emit: () => undefined });
}

beforeEach(() => {
  listActiveDiscussions();
  db.exec("DELETE FROM discussion_posts; DELETE FROM session_discussions; DELETE FROM chat_sessions; INSERT INTO chat_sessions VALUES ('s1')");
});

it("首轮明确达成共识即停止，不固定跑满五轮，仍产生最终结论", async () => {
  let memberCalls = 0;
  const run = service(async (request) => {
    if (request.system.includes("阶段判断")) return round(true);
    if (request.system.includes("结构化结论")) return conclusion();
    memberCalls++; return "同意先验证再发布";
  });
  const created = await run.createDiscussion(input);
  await run.whenSettled(created.id);
  const final = getDiscussion(created.id);
  expect(final?.completedRounds).toBe(1);
  expect(memberCalls).toBe(2);
  expect(final?.conclusion?.consensus).toEqual(["先验证再发布"]);
  expect(final?.roundSummaries?.[0]?.consensusReached).toBe(true);
});

it("未达共识继续交流，第三轮收敛后停止", async () => {
  let summaries = 0;
  const run = service(async (request) => {
    if (request.system.includes("阶段判断")) return round(++summaries >= 3);
    if (request.system.includes("结构化结论")) return conclusion();
    return "观点与验证边界";
  });
  const created = await run.createDiscussion(input);
  await run.whenSettled(created.id);
  expect(getDiscussion(created.id)?.completedRounds).toBe(3);
  expect(getDiscussion(created.id)?.roundSummaries).toHaveLength(3);
});

it("阶段判断含未决问题时不能提前停止，最多五轮后仍须给出最终结论", async () => {
  const run = service(async (request) => request.system.includes("阶段判断") ? round(true, ["需确认发布时间"]) : request.system.includes("结构化结论") ? conclusion() : "观点");
  const created = await run.createDiscussion(input);
  await run.whenSettled(created.id);
  expect(getDiscussion(created.id)?.completedRounds).toBe(5);
  expect(getDiscussion(created.id)?.conclusion?.consensus.length).toBeGreaterThan(0);
  await expect(run.createDiscussion({ ...input, rounds: 6 })).rejects.toThrow("轮次");
});

it("只有待办却没有共识不能标为成功，修正总结后可重试", async () => {
  let valid = false;
  const run = service(async (request) => request.system.includes("阶段判断") ? round(true) : request.system.includes("结构化结论") ? conclusion(valid ? ["共同方案"] : []) : "观点");
  const created = await run.createDiscussion({ ...input, rounds: 1 });
  await run.whenSettled(created.id);
  expect(getDiscussion(created.id)?.status).toBe("summary_failed");
  expect(getDiscussion(created.id)?.error).toContain("共识");
  valid = true;
  await run.retrySummary(created.id);
  await run.whenSettled(created.id);
  expect(getDiscussion(created.id)?.conclusion?.consensus).toEqual(["共同方案"]);
});

it("提前结束时旧代运行收尾不能清掉新代总结的等待句柄", async () => {
  let roundCalls = 0;
  let resolveSummary: (value: string) => void = () => undefined;
  const run = service(async (request) => {
    if (request.system.includes("阶段判断")) return round(false);
    if (request.system.includes("结构化结论")) return new Promise((resolve) => { resolveSummary = resolve; });
    if (++roundCalls <= 2) return "首轮观点";
    return new Promise(() => undefined);
  });
  const created = await run.createDiscussion(input);
  await until(() => roundCalls > 2);
  await run.finishDiscussion(created.id);
  await pause();
  let settled = false;
  const pending = run.whenSettled(created.id).then(() => { settled = true; });
  await pause();
  const prematurelySettled = settled;
  resolveSummary(conclusion());
  await pending;
  expect(prematurelySettled).toBe(false);
  expect(getDiscussion(created.id)?.status).toBe("summarized_early");
});
