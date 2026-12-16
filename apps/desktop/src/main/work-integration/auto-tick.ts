import type { WorkCollectEvent, WorkIntegrationSettings } from "@vela/shared";

import { scheduleWindowOf } from "./schedule";
import type { ScheduleWindowState } from "./schedule";

/**
 * 自动收集的 tick 门禁（定时器 30 秒一跳）。
 *
 * 顺序固定：开关 → 查询时段 → 是否到期 → 真的发请求。
 * 查询时段外**什么都不做**：不读飞书项目、不调模型，也不推进 `lastTickAt`
 * （否则时段一开就要再等一个 intervalMinutes）。手动「立即收集」不走这里。
 *
 * 收集内容只有「飞书项目工单现状快照」：项目是快照读取，按时间分段补收没有意义，
 * 因此一个 tick 只同步一次（见 catchup.ts）；文档来源也不再单独扫描（只作推进材料）。
 *
 * 为什么不用 webhook：飞书项目的 Webhook 需要在项目自动化流程里配置接收地址，
 * 由服务端 POST 到可公网访问的 HTTPS 端点（6s 超时、最多重试 3 次），且 meegle CLI
 * 不提供事件订阅；桌面端没有稳定公网入口，因此继续按周期轮询工单现状。
 */
export type AutoTickOutcome =
  | "disabled" // 定时收集未开启
  | "out_of_window" // 不在查询时段（或法定数据未覆盖）：不发请求、不推进 lastTickAt
  | "not_due" // 在时段内但还没到间隔
  | "no_owner" // 没有已登录的飞书账号：不读飞书、不推进 lastTickAt
  | "collected"; // 跑了一轮项目现状同步

export interface AutoTickDeps {
  /** 当前已授权的飞书账号；null 表示未登录 */
  readOwner: () => Promise<string | null>;
  /** 自动收集：一次项目现状同步（项目是现状快照，不需要时间窗口） */
  collectAuto: (input: {
    ownerOpenId: string;
    now: number;
    onEvent?: (event: WorkCollectEvent) => void;
  }) => Promise<unknown>;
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
  const due = now - state.lastTickAt >= settings.intervalMinutes * 60_000;
  if (!due) {
    return "not_due";
  }
  const owner = await deps.readOwner();
  if (!owner) {
    return "no_owner";
  }
  // 先推进 lastTickAt 再 await：避免上一轮还没结束就被下一跳重入
  state.lastTickAt = now;
  await deps.collectAuto({
    ownerOpenId: owner,
    now,
    ...(input.onEvent ? { onEvent: input.onEvent } : {}),
  });
  return "collected";
}
