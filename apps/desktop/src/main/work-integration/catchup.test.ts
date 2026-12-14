import { describe, expect, it, vi } from "vitest";

import type { WorkCollectEvent, WorkSourceStatus } from "@vela/shared";
import { WORK_PROJECT_NOT_CONFIGURED } from "@vela/shared";

import { isCatchingUp, runProjectSync, SYNC_LAG_THRESHOLD_MS } from "./catchup";
import type { SyncDeps } from "./catchup";
import type { CollectResult } from "./collector";

const HOUR = 3_600_000;

function result(patch: Partial<CollectResult> = {}): CollectResult {
  const sources: WorkSourceStatus[] = [
    { id: "feishu_project", status: "ok", count: 1, reason: null },
  ];
  return { ok: true, itemsNew: 1, itemsMerged: 0, sources, ...patch };
}

/** 计数器依赖：默认成功，可按用例改成失败 */
function deps(init?: { stored?: number | null; outcome?: CollectResult }): {
  deps: SyncDeps;
  collect: ReturnType<typeof vi.fn>;
  writes: Array<{ owner: string; at: number }>;
} {
  const writes: Array<{ owner: string; at: number }> = [];
  const collect = vi.fn(
    async (_input: { onEvent?: (event: WorkCollectEvent) => void }) =>
      init?.outcome ?? result(),
  );
  return {
    writes,
    collect,
    deps: {
      collect,
      readProgress: () => init?.stored ?? null,
      writeProgress: (owner, at) => {
        writes.push({ owner, at });
      },
    },
  };
}

describe("自动收集：一次项目现状同步（不再分段补收）", () => {
  it("成功：只同步一次、推进进度到 now", async () => {
    const now = 1_800_000_000_000;
    const fake = deps({ stored: now - 30 * HOUR });

    const out = await runProjectSync({
      ownerOpenId: "ou_self",
      now,
      deps: fake.deps,
    });

    expect(out.ok).toBe(true);
    expect(out.coveredUntil).toBe(now);
    expect(out.catchingUp).toBe(false);
    // 停查 30 小时也只同步一次，不按时间分段重复整理同一份项目快照
    expect(fake.collect).toHaveBeenCalledTimes(1);
    expect(fake.writes).toEqual([{ owner: "ou_self", at: now }]);
  });

  it("失败：不推进进度、回原因码，界面据此显示未同步", async () => {
    const now = 1_800_000_000_000;
    const stored = now - 20 * HOUR;
    const fake = deps({
      stored,
      outcome: result({ ok: false, error: WORK_PROJECT_NOT_CONFIGURED, itemsNew: 0 }),
    });

    const out = await runProjectSync({ ownerOpenId: "ou_self", now, deps: fake.deps });

    expect(out.ok).toBe(false);
    expect(out.error).toBe(WORK_PROJECT_NOT_CONFIGURED);
    expect(out.coveredUntil).toBe(stored);
    // 落后超过阈值：界面可以提示「上次同步较久」
    expect(out.catchingUp).toBe(true);
    expect(fake.writes).toEqual([]);
  });

  it("收集过程抛错不冒充成功：错误冒泡，不写进度", async () => {
    const now = 1_800_000_000_000;
    const writes: number[] = [];
    const boom: SyncDeps = {
      collect: async () => {
        throw new Error("db_closed");
      },
      readProgress: () => null,
      writeProgress: (_owner, at) => writes.push(at),
    };

    await expect(runProjectSync({ ownerOpenId: "ou_self", now, deps: boom })).rejects.toThrow(
      "db_closed",
    );
    expect(writes).toEqual([]);
  });

  it("事件透传给界面（进度与阶段）", async () => {
    const now = 1_800_000_000_000;
    const onEvent = vi.fn();
    const fake = deps();

    await runProjectSync({ ownerOpenId: "ou_self", now, onEvent, deps: fake.deps });

    expect(fake.collect).toHaveBeenCalledTimes(1);
    expect(fake.collect.mock.calls[0]?.[0]).toMatchObject({ onEvent });
  });
});

describe("进度提示：落后超过阈值才算「还没同步上」", () => {
  it("没有进度记录时不提示（首次启用）", () => {
    expect(isCatchingUp(null, 1_800_000_000_000)).toBe(false);
  });

  it("阈值内不提示，超过阈值才提示", () => {
    const now = 1_800_000_000_000;
    expect(isCatchingUp(now - HOUR, now)).toBe(false);
    expect(isCatchingUp(now - SYNC_LAG_THRESHOLD_MS, now)).toBe(false);
    expect(isCatchingUp(now - SYNC_LAG_THRESHOLD_MS - 1, now)).toBe(true);
  });
});
