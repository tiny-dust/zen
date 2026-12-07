import { describe, expect, it } from "vitest";

import {
  classifyInsertGuard,
  insertFailureEvents,
  type InsertGuardResult,
  type InsertGuardSession,
} from "./insert-guard";

/** 取拒绝原因码；ok 时给 "ok"，避免在断言里对联合类型直接取 code */
const codeOf = (result: InsertGuardResult) => (result.ok ? "ok" : result.code);

/** 假会话：canInsert 结论 + 运行态快照（与 agent-core canInsert 的判定顺序一致） */
function sessionOf(
  state: { runActive: boolean; waitingApproval: boolean; waitingAskCount: number; inserting: boolean },
  error: string,
): InsertGuardSession {
  return {
    canInsert: () => ({ ok: false, error }),
    getRunState: () => ({ paused: false, ...state }),
  };
}

describe("classifyInsertGuard", () => {
  it("可插入时不带原因码", () => {
    const session: InsertGuardSession = {
      canInsert: () => ({ ok: true }),
      getRunState: () => ({
        runActive: true,
        waitingApproval: false,
        waitingAskCount: 0,
        inserting: false,
      }),
    };
    expect(classifyInsertGuard(session)).toEqual({ ok: true });
  });

  it("已有插入在执行 → insert_in_progress（UI 据此保留队列，不做文案匹配）", () => {
    const result = classifyInsertGuard(
      sessionOf(
        { runActive: true, waitingApproval: false, waitingAskCount: 0, inserting: true },
        "已有插入任务在执行，请等它完成后再插入",
      ),
    );
    expect(result).toEqual({
      ok: false,
      code: "insert_in_progress",
      error: "已有插入任务在执行，请等它完成后再插入",
    });
  });

  it("等审批 / 等提问 / 无运行中任务各给独立原因码", () => {
    const approval = classifyInsertGuard(
      sessionOf(
        { runActive: true, waitingApproval: true, waitingAskCount: 0, inserting: false },
        "正在等待工具审批，暂时不能插入执行",
      ),
    );
    const ask = classifyInsertGuard(
      sessionOf(
        { runActive: true, waitingApproval: false, waitingAskCount: 1, inserting: false },
        "正在等待你回答提问，暂时不能插入执行",
      ),
    );
    const idle = classifyInsertGuard(
      sessionOf(
        { runActive: false, waitingApproval: false, waitingAskCount: 0, inserting: false },
        "当前没有运行中的任务",
      ),
    );
    expect(codeOf(approval)).toBe("waiting_approval");
    expect(codeOf(ask)).toBe("waiting_ask");
    expect(codeOf(idle)).toBe("no_active_run");
  });

  it("canInsert 拒绝但运行态看着正常：给兜底码，不抛错", () => {
    const session: InsertGuardSession = {
      canInsert: () => ({ ok: false }),
      getRunState: () => ({
        runActive: true,
        waitingApproval: false,
        waitingAskCount: 0,
        inserting: false,
      }),
    };
    expect(classifyInsertGuard(session)).toEqual({
      ok: false,
      code: "insert_unavailable",
      error: "insert rejected",
    });
  });
});

describe("insertFailureEvents", () => {
  it("复用 insert_* 协议收尾：error 说明原因 + insert_ended 解除锁定", () => {
    expect(insertFailureEvents("s1", "模型返回 500")).toEqual([
      { type: "error", sessionId: "s1", message: "模型返回 500" },
      { type: "insert_ended", sessionId: "s1", resumed: false },
    ]);
  });
});
