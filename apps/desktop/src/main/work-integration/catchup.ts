import type { WorkCollectEvent } from "@zen/shared";

import { collectNow } from "./collector";
import type { CollectResult } from "./collector";
import { readScanProgress, writeScanProgress } from "./store";

/**
 * 停查补收：自动收集的窗口是 `[covered_until, now]`，不是固定回看 lookbackMinutes。
 *
 * 规则：
 * - 每段最多 12 小时，单个 tick 最多处理 3 段（剩下的留给下个 tick，界面显示「仍在补收」）；
 * - **只有整段全部成功才推进 covered_until**：读取失败 / 模型失败 / 解析失败都不能推进，
 *   否则那段时间会被永久跳过；
 * - 首次启用（没有进度记录）用 lookbackMinutes 初始化，不无限回溯。
 *
 * 「整段成功」的判定：批 `ok` 为真，且**按时间窗口读取的来源**（群 @我 / 私聊 / 纪要）
 * 没有 failed / denied。这里刻意不把这两类算作阻塞：
 * - 文档来源与窗口无关（各自按 intervalMinutes 读现状快照，进度记在自己的 lastScannedAt）；
 * - 飞书项目也是现状快照读取（未关闭未完成），失败不该把聊天窗口的进度永久卡住。
 * skipped（缺 scope、从未查过）同样不阻塞：否则用户一直不授权某来源时，窗口会永远停在原地
 * 反复重扫、重复调模型。
 */
export const CATCHUP_SEGMENT_MS = 12 * 3_600_000;
export const CATCHUP_MAX_SEGMENTS_PER_TICK = 3;

/** 补收窗口（左闭右开） */
export interface CatchupWindow {
  start: number;
  end: number;
}

/** 按时间窗口读取的来源：它们的失败意味着这段消息可能读不到 */
const WINDOWED_SOURCE_IDS: ReadonlySet<string> = new Set([
  "group_mention",
  "dm",
  "meeting_minutes",
]);

/**
 * 把 [start, end) 切成 ≤maxSegments 段，每段 ≤12h。
 * start >= end（已经补到现在）时返回空数组：本 tick 没有可补的内容。
 */
export function planCatchupWindows(
  start: number,
  end: number,
  maxSegments = CATCHUP_MAX_SEGMENTS_PER_TICK,
): CatchupWindow[] {
  const windows: CatchupWindow[] = [];
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
    return windows;
  }
  let cursor = start;
  for (let i = 0; i < maxSegments && cursor < end; i += 1) {
    const next = Math.min(end, cursor + CATCHUP_SEGMENT_MS);
    windows.push({ start: cursor, end: next });
    cursor = next;
  }
  return windows;
}

/** 整段是否算「完整处理」：批成功且窗口来源没有 failed / denied */
export function isSegmentComplete(result: CollectResult): boolean {
  if (!result.ok) {
    return false;
  }
  return !result.sources.some(
    (source) =>
      WINDOWED_SOURCE_IDS.has(source.id) &&
      (source.status === "failed" || source.status === "denied"),
  );
}

/**
 * 是否还有积压没补完（界面显示「正在补收」）：
 * 落后超过一整段才提示——稳态下落后不超过一个查询间隔，不该一直显示「补收中」。
 */
export function isCatchingUp(coveredUntil: number | null, now: number): boolean {
  return coveredUntil !== null && now - coveredUntil > CATCHUP_SEGMENT_MS;
}

/** 供测试注入；生产用真实 collectNow 与进度表 */
export interface CatchupDeps {
  collect: (input: {
    window: CatchupWindow;
    onEvent?: (event: WorkCollectEvent) => void;
  }) => Promise<CollectResult>;
  readProgress: (ownerOpenId: string) => number | null;
  writeProgress: (ownerOpenId: string, coveredUntil: number) => void;
}

const defaultDeps: CatchupDeps = {
  collect: ({ window, onEvent }) => collectNow({ trigger: "auto", window, ...(onEvent ? { onEvent } : {}) }),
  readProgress: readScanProgress,
  writeProgress: writeScanProgress,
};

export interface CatchupResult {
  ok: boolean;
  /** 本 tick 真正处理成功的段（按时间顺序）；测试与日志用 */
  windows: CatchupWindow[];
  /** 处理结束时的进度；null 表示还没有进度记录 */
  coveredUntil: number | null;
  /** 是否还有剩余积压留给下个 tick */
  catchingUp: boolean;
  /** 第一段失败时的原因码；全成功为 undefined */
  error?: string;
}

/**
 * 自动收集一个 tick：从 covered_until 起分段补收到 now。
 * 失败段不推进进度并立即停止（后面的段留着下次从同一位置继续）。
 */
export async function runCatchupCollect(input: {
  ownerOpenId: string;
  now: number;
  lookbackMinutes: number;
  onEvent?: (event: WorkCollectEvent) => void;
  deps?: Partial<CatchupDeps>;
}): Promise<CatchupResult> {
  const deps: CatchupDeps = { ...defaultDeps, ...input.deps };
  const stored = deps.readProgress(input.ownerOpenId);
  // 首次启用：用回溯窗口初始化，不无限追溯
  const lookbackMs = Math.max(1, input.lookbackMinutes) * 60_000;
  const start = stored ?? input.now - lookbackMs;
  const planned = planCatchupWindows(start, input.now);
  const done: CatchupWindow[] = [];
  let covered = stored;
  let error: string | undefined;

  for (const window of planned) {
    const result = await deps.collect({
      window,
      ...(input.onEvent ? { onEvent: input.onEvent } : {}),
    });
    if (!isSegmentComplete(result)) {
      error = result.error ?? "catchup_incomplete";
      break;
    }
    deps.writeProgress(input.ownerOpenId, window.end);
    covered = window.end;
    done.push(window);
  }

  return {
    ok: error === undefined,
    windows: done,
    coveredUntil: covered,
    catchingUp: isCatchingUp(covered ?? start, input.now),
    ...(error === undefined ? {} : { error }),
  };
}
