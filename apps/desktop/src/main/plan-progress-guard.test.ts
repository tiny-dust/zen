import { describe, expect, it } from "vitest";

import {
  NO_PROGRESS_STEP_LIMIT,
  PlanProgressGuard,
  type PlanProgressJudgement,
} from "./plan-progress-guard";

const SID = "plan-session";

function read(guard: PlanProgressGuard, toolCallId: string, path: string, ok = true) {
  guard.observe({
    type: "tool_start",
    sessionId: SID,
    toolCallId,
    toolName: "readFile",
    args: { path },
  });
  guard.observe({
    type: "tool_end",
    sessionId: SID,
    toolCallId,
    toolName: "readFile",
    ok,
    summary: ok ? `${path} 读取成功` : "读取失败",
  });
}

/**
 * 跑完一步：step_start（结算上一步，可能在此触发上限）+ 若干次工具读取。
 * 返回 step_start 时刻的判定。
 */
function feedStep(
  guard: PlanProgressGuard,
  n: number,
  reads: Array<{ path: string; ok?: boolean }> = [],
): PlanProgressJudgement {
  const judgement = guard.observe({ type: "step_start", sessionId: SID, step: n });
  reads.forEach((item, index) => read(guard, `${n}-${index}`, item.path, item.ok ?? true));
  return judgement;
}

describe("PlanProgressGuard", () => {
  it("每步都有新读取：不触发", () => {
    const guard = new PlanProgressGuard();
    for (let i = 1; i <= NO_PROGRESS_STEP_LIMIT * 2; i += 1) {
      expect(feedStep(guard, i, [{ path: `/repo/file-${i}.ts` }])).toBe("continue");
    }
    expect(guard.settle()).toBe("continue");
    expect(guard.triggered).toBe(false);
    expect(guard.noProgressSteps).toBe(0);
  });

  it("连续重复读同一文件到上限即判无进展", () => {
    const guard = new PlanProgressGuard();
    // 第 1 步读一次算新证据；之后每步重复读都累计无进展，第 5 次 step_start 结算到上限
    let judgement: PlanProgressJudgement = "continue";
    for (let i = 1; i <= NO_PROGRESS_STEP_LIMIT + 2; i += 1) {
      judgement = feedStep(guard, i, [{ path: "/repo/auth.ts" }]);
      if (judgement === "give_up") {
        break;
      }
    }
    expect(judgement).toBe("give_up");
    expect(guard.triggered).toBe(true);
    expect(guard.noProgressSteps).toBe(NO_PROGRESS_STEP_LIMIT);
  });

  it("中途拿到新证据就清零", () => {
    const guard = new PlanProgressGuard();
    feedStep(guard, 1, [{ path: "/repo/a.ts" }]);
    feedStep(guard, 2, [{ path: "/repo/a.ts" }]);
    feedStep(guard, 3, [{ path: "/repo/a.ts" }]);
    expect(guard.noProgressSteps).toBe(1);
    feedStep(guard, 4, [{ path: "/repo/b.ts" }]);
    expect(guard.noProgressSteps).toBe(2);
    feedStep(guard, 5);
    expect(guard.noProgressSteps).toBe(0);
    expect(guard.triggered).toBe(false);
  });

  it("整步没有工具调用（在写计划）算进展", () => {
    const guard = new PlanProgressGuard();
    feedStep(guard, 1, [{ path: "/repo/x.ts" }]);
    feedStep(guard, 2, [{ path: "/repo/x.ts" }]);
    feedStep(guard, 3);
    expect(guard.noProgressSteps).toBe(1);
    feedStep(guard, 4);
    expect(guard.noProgressSteps).toBe(0);
  });

  it("失败的调用不算证据，也不计入无进展", () => {
    const guard = new PlanProgressGuard();
    feedStep(guard, 1, [{ path: "/repo/f.ts" }]);
    feedStep(guard, 2, [{ path: "/repo/f.ts", ok: false }]);
    expect(guard.settle()).toBe("continue");
    expect(guard.noProgressSteps).toBe(0);
  });

  it("触发之后不再重复触发：只给一次 give_up，后续事件不改变计数", () => {
    const guard = new PlanProgressGuard();
    let judgement: PlanProgressJudgement = "continue";
    for (let i = 1; i <= NO_PROGRESS_STEP_LIMIT + 2; i += 1) {
      judgement = feedStep(guard, i, [{ path: "/repo/same.ts" }]);
      if (judgement === "give_up") {
        break;
      }
    }
    expect(judgement).toBe("give_up");
    expect(guard.triggered).toBe(true);
    const stepsAtTrigger = guard.noProgressSteps;

    // 触发后继续喂同样的重复读：仍是 give_up，但计数不再累加
    for (let i = 0; i < 3; i += 1) {
      expect(feedStep(guard, 100 + i, [{ path: "/repo/same.ts" }])).toBe("give_up");
    }
    expect(guard.noProgressSteps).toBe(stepsAtTrigger);
    expect(guard.triggered).toBe(true);
  });

  it("settle 结算末步：末步重复也要被判出来", () => {
    const guard = new PlanProgressGuard();
    // 第 1 步是新证据，第 2..LIMIT+1 步全重复：settle 结算最后一步时刚好到上限
    for (let i = 1; i <= NO_PROGRESS_STEP_LIMIT + 1; i += 1) {
      feedStep(guard, i, [{ path: "/repo/same.ts" }]);
    }
    expect(guard.settle()).toBe("give_up");
  });
});
