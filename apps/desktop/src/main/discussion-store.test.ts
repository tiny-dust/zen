// 讨论落库：建表、读写、会话级联删除与 generation 守卫（迟到结果在库层被拒绝）。
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Discussion, DiscussionPost } from "@vela/shared";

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

import {
  claimGeneration,
  getDiscussion,
  hasSession,
  insertDiscussion,
  insertPostsGuarded,
  listActiveDiscussions,
  listDiscussions,
  markInterruptedDiscussions,
  updateGuarded,
} from "./discussion-store";

const SESSION = "sess-store";
const OTHER_SESSION = "sess-store-2";

function discussion(overrides: Partial<Discussion> = {}): Discussion {
  return {
    id: "disc-1",
    sessionId: SESSION,
    topic: "要不要拆表",
    status: "running",
    hostId: "a",
    members: [
      { id: "a", name: "甲", role: "架构" },
      { id: "b", name: "乙" },
    ],
    rounds: 2,
    completedRounds: 0,
    generation: 1,
    posts: [],
    roundSummaries: [],
    memberStates: [],
    conclusion: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function post(overrides: Partial<DiscussionPost> = {}): DiscussionPost {
  return {
    id: "post-1",
    round: 1,
    memberId: "a",
    memberName: "甲",
    status: "ok",
    text: "有观点",
    createdAt: 1,
    ...overrides,
  };
}

beforeEach(() => {
  // 建表是懒的；先触碰一次再把数据清空
  listActiveDiscussions();
  testDb.exec("DELETE FROM discussion_posts; DELETE FROM session_discussions; DELETE FROM chat_sessions;");
  testDb.prepare("INSERT INTO chat_sessions (id) VALUES (?), (?)").run(SESSION, OTHER_SESSION);
});

describe("读写", () => {
  it("发起后可按 id 读回，成员快照与结论 JSON 原样往返", () => {
    insertDiscussion(discussion(), 1);
    expect(hasSession(SESSION)).toBe(true);
    expect(getDiscussion("disc-1")?.members).toEqual([
      { id: "a", name: "甲", role: "架构" },
      { id: "b", name: "乙" },
    ]);

    expect(insertPostsGuarded("disc-1", 1, [post()])).toBe(true);
    const conclusion = {
      consensus: ["先不拆"],
      disagreements: [{ topic: "拆表", positions: [{ memberName: "乙", stance: "先不拆" }] }],
      actions: ["补迁移脚本"],
      openQuestions: ["谁验收"],
      participation: { present: [{ memberId: "a", memberName: "甲", posts: 1 }], absent: [] },
      coveredRounds: 1,
      createdAt: 2,
    };
    expect(updateGuarded("disc-1", 1, { status: "summarized_early", conclusion })).toBe(true);

    const stored = getDiscussion("disc-1")!;
    expect(stored.status).toBe("summarized_early");
    expect(stored.posts).toHaveLength(1);
    expect(stored.posts[0]?.text).toBe("有观点");
    expect(stored.conclusion).toEqual(conclusion);
  });

  it("列表按会话隔离、新→旧排序", () => {
    insertDiscussion(discussion({ id: "old", createdAt: 1 }), 1);
    insertDiscussion(discussion({ id: "new", createdAt: 5 }), 5);
    insertDiscussion(discussion({ id: "other", sessionId: OTHER_SESSION }), 2);
    expect(listDiscussions(SESSION).map((item) => item.id)).toEqual(["new", "old"]);
    expect(listDiscussions(OTHER_SESSION).map((item) => item.id)).toEqual(["other"]);
  });

  it("会话删除时讨论与发言一起级联清除", () => {
    insertDiscussion(discussion(), 1);
    expect(insertPostsGuarded("disc-1", 1, [post(), post({ id: "post-2", memberId: "b", memberName: "乙" })])).toBe(true);
    testDb.prepare("DELETE FROM chat_sessions WHERE id = ?").run(SESSION);
    expect(getDiscussion("disc-1")).toBeUndefined();
    const rows = testDb.prepare("SELECT COUNT(*) AS count FROM discussion_posts").get() as { count: number };
    expect(rows.count).toBe(0);
  });
});

describe("generation 守卫", () => {
  it("取消换成新 generation 后，上一代的发言与状态写入都被拒绝", () => {
    insertDiscussion(discussion(), 1);
    expect(claimGeneration("disc-1", 2, "cancelled", 2)).toBe(true);

    // 迟到的一轮发言：不写库
    expect(insertPostsGuarded("disc-1", 1, [post()])).toBe(false);
    // 迟到的状态/结论：不覆盖 cancelled
    expect(updateGuarded("disc-1", 1, { status: "completed", completedRounds: 2 })).toBe(false);
    const stored = getDiscussion("disc-1")!;
    expect(stored.status).toBe("cancelled");
    expect(stored.generation).toBe(2);
    expect(stored.posts).toHaveLength(0);
  });

  it("已终结状态的讨论不再接受写入", () => {
    insertDiscussion(discussion({ status: "completed" }), 1);
    expect(insertPostsGuarded("disc-1", 1, [post()])).toBe(false);
    expect(updateGuarded("disc-1", 1, { status: "running" })).toBe(false);
  });
});

describe("启动扫描", () => {
  it("只把 running/summarizing 标 interrupted，其余状态不动", () => {
    insertDiscussion(discussion({ id: "run", status: "running" }), 1);
    insertDiscussion(discussion({ id: "sum", status: "summarizing" }), 1);
    insertDiscussion(discussion({ id: "done", status: "completed" }), 1);
    insertDiscussion(discussion({ id: "cancel", status: "cancelled" }), 1);

    expect(listActiveDiscussions().map((item) => item.id).sort()).toEqual(["run", "sum"]);
    expect(markInterruptedDiscussions(9)).toBe(2);
    expect(getDiscussion("run")?.status).toBe("interrupted");
    expect(getDiscussion("sum")?.status).toBe("interrupted");
    expect(getDiscussion("done")?.status).toBe("completed");
    expect(getDiscussion("cancel")?.status).toBe("cancelled");
    // 扫描只改状态、不重跑：之后没有任何进行中的讨论
    expect(listActiveDiscussions()).toEqual([]);
  });
});
