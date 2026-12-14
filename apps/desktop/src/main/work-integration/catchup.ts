import type { WorkCollectEvent } from "@vela/shared";

import { collectNow } from "./collector";
import type { CollectResult } from "./collector";
import { readScanProgress, writeScanProgress } from "./store";

/**
 * 自动收集 = **一次**项目现状同步。
 *
 * 集成只读飞书项目里「开始/进行中」的需求，这是现状快照而不是时间流：
 * - 读一次就拿到当前全部相关需求，按时间分段补收没有意义；
 * - 恢复查询（停查一段时间后回到时段内）时只同步一次，不重复整理同一份项目快照；
 * - 进度 `coveredUntil` 仍按账号记录，只用来判断「上次成功同步是什么时候」；
 *   失败不推进进度，界面据此显示「仍未同步」。
 *
 * 历史实现按 12 小时分段补收群聊/私聊/纪要窗口，那三类来源已停用，分段逻辑一并移除。
 */

/** 进度落后超过这个时长就认为「还没同步上」（界面显示提示）；成功同步后归零 */
export const SYNC_LAG_THRESHOLD_MS = 12 * 3_600_000;

/**
 * 是否落后太多（界面「正在补收 / 上次同步较久」提示）。
 * 成功同步会写入 now，所以稳态下不会一直提示。
 */
export function isCatchingUp(coveredUntil: number | null, now: number): boolean {
  return coveredUntil !== null && now - coveredUntil > SYNC_LAG_THRESHOLD_MS;
}

/** 供测试注入；生产用真实 collectNow 与进度表 */
export interface SyncDeps {
  collect: (input: { onEvent?: (event: WorkCollectEvent) => void }) => Promise<CollectResult>;
  readProgress: (ownerOpenId: string) => number | null;
  writeProgress: (ownerOpenId: string, coveredUntil: number) => void;
}

const defaultDeps: SyncDeps = {
  collect: ({ onEvent }) =>
    collectNow({ trigger: "auto", ...(onEvent ? { onEvent } : {}) }),
  readProgress: readScanProgress,
  writeProgress: writeScanProgress,
};

export interface SyncResult {
  ok: boolean;
  /** 本轮同步的结束时间；失败时不推进，仍为旧值 */
  coveredUntil: number | null;
  /** 是否落后太多（见 isCatchingUp） */
  catchingUp: boolean;
  /** 失败时的原因码 */
  error?: string;
}

/**
 * 自动收集一个 tick：同步一次项目现状。
 * 成功才推进进度（失败推进就等于假装读过了），失败原因原样返回给界面。
 */
export async function runProjectSync(input: {
  ownerOpenId: string;
  now: number;
  onEvent?: (event: WorkCollectEvent) => void;
  deps?: Partial<SyncDeps>;
}): Promise<SyncResult> {
  const deps: SyncDeps = { ...defaultDeps, ...input.deps };
  const stored = deps.readProgress(input.ownerOpenId);
  const result = await deps.collect({
    ...(input.onEvent ? { onEvent: input.onEvent } : {}),
  });
  if (!result.ok) {
    return {
      ok: false,
      coveredUntil: stored,
      catchingUp: isCatchingUp(stored, input.now),
      error: result.error ?? "sync_failed",
    };
  }
  deps.writeProgress(input.ownerOpenId, input.now);
  return { ok: true, coveredUntil: input.now, catchingUp: false };
}
