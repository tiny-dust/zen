import type { WorkSchedule } from "@vela/shared";
import { DEFAULT_WORK_SCHEDULE, scheduleMinutesOf } from "@vela/shared";

import { legalDayOf, shanghaiDateKeyOf, weekdayOfDateKey } from "./legal-days";

/**
 * 自动查询时段判定（按**上海时区**，不随电脑时区漂移）。
 *
 * - 日期：按 frequency 命中（每天 / 每周几 / 每月几号 / 自然工作日 / 自然休息日 / 法定工作日 / 法定休息日）；
 * - 时间：开始时间包含、结束时间不包含，只支持同日时段（endTime > startTime 由校验保证）；
 * - 法定工作日/休息日：用 legal-days.ts 的国务院放假安排数据；年份未覆盖时返回
 *   inWindow:false + note 说明，绝不按「周末即休息」的近似口径冒充。
 *
 * 上海自 1991 年后无夏令时，固定 UTC+8；这里用偏移换算而不是 Date 的本地时区方法。
 */
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;
const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
/** 向后找「下一次进入时段」的最大天数：覆盖 weekly/monthly 与长假，超出按无法确定处理 */
const MAX_LOOKAHEAD_DAYS = 400;

export interface ScheduleWindowState {
  /** 当前是否在查询时段内（不在时段内不读飞书、不调模型） */
  inWindow: boolean;
  /** 下一次进入查询时段的开始时间戳；无法确定时为 null */
  nextWindowAt: number | null;
  /** 受限说明（例如「法定日期数据未覆盖 2026 年」） */
  note: string | null;
}

/** 上海时区当天的分钟数（0-1439） */
export function minutesOfDayInShanghai(now: number | Date): number {
  const ms = typeof now === "number" ? now : now.getTime();
  return Math.floor((((ms + SHANGHAI_OFFSET_MS) % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY / MS_PER_MINUTE);
}

/** 上海时区的「日期键 + 当天分钟数」→ 时间戳 */
function epochAtShanghai(dateKey: string, minutesOfDay: number): number {
  const [year, month, day] = dateKey.split("-").map(Number);
  const midnightUtc = Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1);
  return midnightUtc + minutesOfDay * MS_PER_MINUTE - SHANGHAI_OFFSET_MS;
}

function shiftDateKey(dateKey: string, days: number): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  const cursor = Date.UTC(year ?? 1970, (month ?? 1) - 1, (day ?? 1) + days);
  return new Date(cursor).toISOString().slice(0, 10);
}

/** 该月的天数（28-31） */
function daysInMonthOf(dateKey: string): number {
  const [year, month] = dateKey.split("-").map(Number);
  // 下个月的第 0 天 = 本月最后一天
  return new Date(Date.UTC(year ?? 1970, month ?? 1, 0)).getUTCDate();
}

/**
 * 日期是否命中配置：
 * - true / false：能判定；
 * - null：法定数据未覆盖该年，判不了（调用方给 note 并暂停）。
 */
function dateMatchesSchedule(dateKey: string, schedule: WorkSchedule): boolean | null {
  switch (schedule.frequency) {
    case "daily":
      return true;
    case "weekly": {
      // 库里的 weekdays 用 1-7（周一=1）；weekdayOfDateKey 是 0=周日
      const weekday = weekdayOfDateKey(dateKey) || 7;
      return (schedule.weekdays ?? []).includes(weekday);
    }
    case "monthly": {
      const day = Number(dateKey.slice(8, 10));
      const lastDay = daysInMonthOf(dateKey);
      // 短月按当月最后一天执行：选 31 日在 30 天的月份落到 30 日
      return (schedule.monthDays ?? []).some((value) => Math.min(value, lastDay) === day);
    }
    case "natural_workday": {
      const weekday = weekdayOfDateKey(dateKey);
      return weekday >= 1 && weekday <= 5;
    }
    case "natural_restday": {
      const weekday = weekdayOfDateKey(dateKey);
      return weekday === 0 || weekday === 6;
    }
    case "legal_workday":
    case "legal_restday": {
      // 用当天中午取判定，避免落在日期边界上
      const legal = legalDayOf(epochAtShanghai(dateKey, 12 * 60));
      if (!legal.known || legal.isWorkday === null) {
        return null;
      }
      return schedule.frequency === "legal_workday" ? legal.isWorkday : !legal.isWorkday;
    }
    default:
      return false;
  }
}

/** 某个开始时间是否落在允许的日期上；null = 法定数据缺失、无法确定 */
function windowStartAt(dateKey: string, schedule: WorkSchedule): number | null {
  if (dateMatchesSchedule(dateKey, schedule) !== true) {
    return null;
  }
  const startMinutes = scheduleMinutesOf(schedule.startTime);
  return startMinutes === null ? null : epochAtShanghai(dateKey, startMinutes);
}

/**
 * 下一次进入查询时段的开始时间（严格晚于 now）。
 * 从今天起向后找：今天还没到开始时间就是今天，否则往后的第一个命中日期。
 * 法定数据缺失导致无法判断时返回 null（不猜）。
 */
export function nextWindowStartAfter(now: number | Date, schedule: WorkSchedule): number | null {
  const ms = typeof now === "number" ? now : now.getTime();
  const todayKey = shanghaiDateKeyOf(ms);
  for (let offset = 0; offset <= MAX_LOOKAHEAD_DAYS; offset += 1) {
    const dateKey = shiftDateKey(todayKey, offset);
    const matched = dateMatchesSchedule(dateKey, schedule);
    // 某一天法定数据缺失就停在这里：再往后同样不可判定，不猜一个时间骗界面
    if (matched === null) {
      return null;
    }
    const startAt = windowStartAt(dateKey, schedule);
    if (startAt !== null && startAt > ms) {
      return startAt;
    }
  }
  return null;
}

/**
 * 当前是否在查询时段内，以及「下次进入时段」与受限说明。
 * 时段外不推进 lastTickAt、不读飞书、不调模型（见 auto-tick.ts）。
 */
export function scheduleWindowOf(
  now: number | Date,
  schedule?: WorkSchedule | null,
): ScheduleWindowState {
  const effective = schedule ?? DEFAULT_WORK_SCHEDULE;
  const ms = typeof now === "number" ? now : now.getTime();
  const dateKey = shanghaiDateKeyOf(ms);
  const matched = dateMatchesSchedule(dateKey, effective);
  if (matched === null) {
    const year = Number(dateKey.slice(0, 4));
    return { inWindow: false, nextWindowAt: null, note: `法定日期数据未覆盖 ${year} 年` };
  }
  const startMinutes = scheduleMinutesOf(effective.startTime);
  const endMinutes = scheduleMinutesOf(effective.endTime);
  if (startMinutes === null || endMinutes === null || endMinutes <= startMinutes) {
    // 非法时段（未经校验的脏配置）：不放行，也不猜下次时间
    return { inWindow: false, nextWindowAt: null, note: null };
  }
  const minutesOfDay = minutesOfDayInShanghai(ms);
  // 开始含、结束不含
  const inWindow = matched && minutesOfDay >= startMinutes && minutesOfDay < endMinutes;
  return {
    inWindow,
    nextWindowAt: nextWindowStartAfter(ms, effective),
    note: null,
  };
}
