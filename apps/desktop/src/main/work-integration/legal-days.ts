import type { WorkAccessDayPolicy } from "@vela/shared";

/**
 * 中国大陆法定工作日/休息日判定。
 *
 * 只用国务院办公厅年度放假安排通知里的「放假日」与「调休补班日」，不做任何猜测：
 * - 法定工作日 = 补班日 ∪（周一至周五 且 非放假日）
 * - 法定休息日 = 放假日 ∪（周六周日 且 非补班日）
 * 数据未覆盖的年份一律返回 known:false，由调用方暂停自动收集并提示，
 * 绝不按「周末即休息」的近似口径冒充法定日期。
 *
 * 年度数据来源（人工核对原文）：
 * - 2025：国办发明电〔2024〕12号 https://www.gov.cn/zhengce/content/202411/content_6986382.htm
 * - 2026：国办发明电〔2025〕7号 https://www.gov.cn/zhengce/content/202511/content_7047090.htm
 * - 2027：国办发明电〔2026〕10号 https://www.gov.cn/zhengce/content/202611/content_7085101.htm
 * 新年度通知发布后在此追加一行；转发/摘编版本不作为依据。
 */

/** 判定口径固定按上海时区，不随系统时区漂移 */
const SHANGHAI_TIME_ZONE = "Asia/Shanghai";

const MS_PER_DAY = 86_400_000;

/** 闭区间展开成日期列表（含首尾），仅用于书写年度数据 */
function span(from: string, to: string): string[] {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    throw new Error(`bad date span: ${from}..${to}`);
  }
  const days: string[] = [];
  for (let cursor = start; cursor <= end; cursor += MS_PER_DAY) {
    days.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return days;
}

interface YearLegalDays {
  /** 法定放假日（含与周末连休的日子） */
  holidays: string[];
  /** 调休补班日：本是周末，按通知要上班 */
  makeupWorkdays: string[];
}

const LEGAL_DAYS: Record<number, YearLegalDays> = {
  2025: {
    holidays: [
      // 元旦：1月1日放假1天，不调休
      "2025-01-01",
      // 春节：1月28日至2月4日放假调休，共8天
      ...span("2025-01-28", "2025-02-04"),
      // 清明节：4月4日至6日放假，共3天
      ...span("2025-04-04", "2025-04-06"),
      // 劳动节：5月1日至5日放假调休，共5天
      ...span("2025-05-01", "2025-05-05"),
      // 端午节：5月31日至6月2日放假，共3天
      ...span("2025-05-31", "2025-06-02"),
      // 国庆节、中秋节：10月1日至8日放假调休，共8天
      ...span("2025-10-01", "2025-10-08"),
    ],
    makeupWorkdays: [
      "2025-01-26", // 春节调休（周日上班）
      "2025-02-08", // 春节调休（周六上班）
      "2025-04-27", // 劳动节调休（周日上班）
      "2025-09-28", // 国庆调休（周日上班）
      "2025-10-11", // 国庆调休（周六上班）
    ],
  },
  2026: {
    holidays: [
      // 元旦：1月1日至3日放假调休，共3天
      ...span("2026-01-01", "2026-01-03"),
      // 春节：2月15日至23日放假调休，共9天
      ...span("2026-02-15", "2026-02-23"),
      // 清明节：4月4日至6日放假，共3天
      ...span("2026-04-04", "2026-04-06"),
      // 劳动节：5月1日至5日放假调休，共5天
      ...span("2026-05-01", "2026-05-05"),
      // 端午节：6月19日至21日放假，共3天
      ...span("2026-06-19", "2026-06-21"),
      // 中秋节：9月25日至27日放假，共3天
      ...span("2026-09-25", "2026-09-27"),
      // 国庆节：10月1日至7日放假调休，共7天
      ...span("2026-10-01", "2026-10-07"),
    ],
    makeupWorkdays: [
      "2026-01-04", // 元旦调休（周日上班）
      "2026-02-14", // 春节调休（周六上班）
      "2026-02-28", // 春节调休（周六上班）
      "2026-05-09", // 劳动节调休（周六上班）
      "2026-09-20", // 国庆调休（周日上班）
      "2026-10-10", // 国庆调休（周六上班）
    ],
  },
  2027: {
    holidays: [
      // 元旦：1月1日至3日放假，共3天
      ...span("2027-01-01", "2027-01-03"),
      // 春节：2月5日至13日放假调休，共9天
      ...span("2027-02-05", "2027-02-13"),
      // 清明节：4月3日至5日放假，共3天
      ...span("2027-04-03", "2027-04-05"),
      // 劳动节：5月1日至5日放假调休，共5天
      ...span("2027-05-01", "2027-05-05"),
      // 端午节：6月9日放假，共1天
      "2027-06-09",
      // 中秋节：9月15日放假，共1天
      "2027-09-15",
      // 国庆节：10月1日至7日放假调休，共7天
      ...span("2027-10-01", "2027-10-07"),
    ],
    makeupWorkdays: [
      "2027-01-31", // 春节调休（周日上班）
      "2027-02-14", // 春节调休（周日上班）
      "2027-05-08", // 劳动节调休（周六上班）
      "2027-09-26", // 国庆调休（周日上班）
      "2027-10-09", // 国庆调休（周六上班）
    ],
  },
};

/** 预展开成集合，避免每次判定都线性查找 */
const HOLIDAY_SETS = new Map<number, Set<string>>(
  Object.entries(LEGAL_DAYS).map(([year, data]) => [Number(year), new Set(data.holidays)]),
);
const MAKEUP_WORKDAY_SETS = new Map<number, Set<string>>(
  Object.entries(LEGAL_DAYS).map(([year, data]) => [Number(year), new Set(data.makeupWorkdays)]),
);

/**
 * 上海时区的当天日期（YYYY-MM-DD）。
 * 用 Intl 的 timeZone 取日期，不依赖系统时区，也不做本地时间加减。
 */
export function shanghaiDateKeyOf(now: number | Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: SHANGHAI_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(now));
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

/**
 * 0=周日 … 6=周六；日期键本身已是上海日历日，按 UTC 求星期不会偏移。
 * 导出给 schedule.ts 判 weekly / 自然工作日用，避免两处各写一份换算。
 */
export function weekdayOfDateKey(dateKey: string): number {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1)).getUTCDay();
}

export interface LegalDay {
  /** 上海时区当天日期 YYYY-MM-DD */
  dateKey: string;
  year: number;
  /** 该年份是否有国务院放假安排数据 */
  known: boolean;
  /** 法定口径下这一天是不是工作日；known:false 时为 null */
  isWorkday: boolean | null;
}

/** 判定某一天（按上海时区）在法定口径下的属性 */
export function legalDayOf(now: number | Date): LegalDay {
  const dateKey = shanghaiDateKeyOf(now);
  const year = Number(dateKey.slice(0, 4));
  const holidays = HOLIDAY_SETS.get(year);
  const makeupWorkdays = MAKEUP_WORKDAY_SETS.get(year);
  if (!holidays || !makeupWorkdays) {
    return { dateKey, year, known: false, isWorkday: null };
  }
  if (makeupWorkdays.has(dateKey)) {
    return { dateKey, year, known: true, isWorkday: true };
  }
  if (holidays.has(dateKey)) {
    return { dateKey, year, known: true, isWorkday: false };
  }
  const weekday = weekdayOfDateKey(dateKey);
  return { dateKey, year, known: true, isWorkday: weekday >= 1 && weekday <= 5 };
}

/**
 * 当天是否落在策略允许的日期上：
 * - all：每天都允许（与引入该策略前行为一致）；
 * - workday / restday：只在法定工作日 / 法定休息日允许；
 * - 年份数据未覆盖：返回 false（暂停自动收集，由 dayPolicyNoteOf 说明原因）。
 */
export function isLegalDay(now: number | Date, policy: WorkAccessDayPolicy): boolean {
  if (policy === "all") {
    return true;
  }
  const day = legalDayOf(now);
  if (!day.known || day.isWorkday === null) {
    return false;
  }
  return policy === "workday" ? day.isWorkday : !day.isWorkday;
}

/**
 * 受限说明（不是报错）：目前只有「年度法定日期数据未覆盖」这一种，
 * 其余情况返回 null，界面不渲染提示。
 */
export function dayPolicyNoteOf(now: number | Date, policy: WorkAccessDayPolicy): string | null {
  if (policy === "all") {
    return null;
  }
  const day = legalDayOf(now);
  return day.known ? null : `法定日期数据未覆盖 ${day.year} 年`;
}
