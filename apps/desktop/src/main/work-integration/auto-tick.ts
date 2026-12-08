import type { WorkCollectEvent, WorkIntegrationSettings } from "@zen/shared";

import { scheduleWindowOf } from "./schedule";
import type { ScheduleWindowState } from "./schedule";
import { isDocSourceDue } from "./sources";

/**
 * 自动收集的 tick 门禁（定时器 30 秒一跳）。
 *
 * 顺序固定：开关 → 查询时段 → 是否到期 → 真的发请求。
 * 查询时段外**什么都不做**：不读飞书、不调模型，也不推进 `lastTickAt`
 * （否则时段一开就要再等一个 intervalMinutes）。手动「立即收集」不走这里。
 */
export type AutoTickOutcome =
  | "disabled" // 定时收集未开启
  | "out_of_window" // 不在查询时段（或法定数据未覆盖）：不发请求、不推进 lastTickAt
  | "not_due" // 在时段内但还没到间隔 / 文档来源都未到期
  | "no_owner" // 没有已登录的飞书账号：不读飞书、不推进 lastTickAt
  | "collected" // 跑了一轮自动收集（可能是多段补收）
  | "scanned_docs"; // 只扫了到期的文档来源

export interface AutoTickDeps {
  /** 当前已授权的飞书账号；null 表示未登录 */
  readOwner: () => Promise<string | null>;
  /** 自动收集（含停查补收分段）；lookbackMinutes 只用于首次启用的窗口初始化 */
  collectAuto: (input: {
    ownerOpenId: string;
    now: number;
    lookbackMinutes: number;
    onEvent?: (event: WorkCollectEvent) => void;
  }) => Promise<unknown>;
  /** 只扫到期文档来源 */
  scanDocs: (input: { onEvent?: (event: WorkCollectEvent) => void }) => Promise<unknown>;
}

export interface AutoTickInput {
  now: number;
  settings: WorkIntegrationSettings;
  /** 模块级状态：只在这里推进（时段外 / 未登录 / 未到期都不动） */
  state: { lastTickAt: number };
  deps: AutoTickDeps;
  onEvent?: (event: WorkCollectEvent) => void;
  /** 测试可注入已算好的时段状态；生产用 scheduleWindowOf 现算 */
  windowState?: ScheduleWindowState;
}

/** 本次 tick 的时段判定结果（界面与测试也用它） */
export function autoTickWindow(
  now: number,
  settings: WorkIntegrationSettings,
): ScheduleWindowState {
  return scheduleWindowOf(now, settings.schedule);
}

export async function runAutoTick(input: AutoTickInput): Promise<AutoTickOutcome> {
  const { now, settings, state, deps } = input;
  if (!settings.enabled) {
    return "disabled";
  }
  const windowState = input.windowState ?? autoTickWindow(now, settings);
  // 不在查询时段：不读飞书、不调模型，也不推进 lastTickAt
  if (!windowState.inWindow) {
    return "out_of_window";
  }
  const batchDue = now - state.lastTickAt >= settings.intervalMinutes * 60_000;
  const docsDue = (settings.docSources ?? []).some((source) => isDocSourceDue(source, now));
  if (!batchDue && !docsDue) {
    return "not_due";
  }
  const owner = await deps.readOwner();
  if (!owner) {
    return "no_owner";
  }
  if (batchDue) {
    // 先推进 lastTickAt 再 await：避免上一轮还没结束就被下一跳重入
    state.lastTickAt = now;
    await deps.collectAuto({
      ownerOpenId: owner,
      now,
      lookbackMinutes: settings.lookbackMinutes,
      ...(input.onEvent ? { onEvent: input.onEvent } : {}),
    });
    return "collected";
  }
  // 文档来源各按自己的 intervalMinutes 到期；不必等整批间隔
  await deps.scanDocs(input.onEvent ? { onEvent: input.onEvent } : {});
  return "scanned_docs";
}
