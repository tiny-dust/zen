import { afterEach, describe, expect, it } from "vitest";

import { dayPolicyNoteOf, isLegalDay, legalDayOf, shanghaiDateKeyOf } from "./legal-days";

/** 以上海时间构造当天中午的时间戳，避免落在日期边界上 */
function atNoon(dateKey: string): number {
  return Date.parse(`${dateKey}T12:00:00+08:00`);
}

const originalTz = process.env.TZ;

afterEach(() => {
  if (originalTz === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = originalTz;
  }
});

describe("legal-days：法定工作日/休息日判定", () => {
  it("普通工作日（2026-12-04 周五）：算工作日，不算休息日", () => {
    const day = legalDayOf(atNoon("2026-12-04"));
    expect(day).toEqual({ dateKey: "2026-12-04", year: 2026, known: true, isWorkday: true });
    expect(isLegalDay(atNoon("2026-12-04"), "workday")).toBe(true);
    expect(isLegalDay(atNoon("2026-12-04"), "restday")).toBe(false);
  });

  it("普通周末（2026-12-05 周六）：算休息日，不算工作日", () => {
    expect(isLegalDay(atNoon("2026-12-05"), "restday")).toBe(true);
    expect(isLegalDay(atNoon("2026-12-05"), "workday")).toBe(false);
  });

  it("调休补班日（周六上班）算工作日", () => {
    // 2026 春节调休：2月14日（周六）、2月28日（周六）上班
    expect(legalDayOf(atNoon("2026-02-14")).isWorkday).toBe(true);
    expect(isLegalDay(atNoon("2026-02-28"), "workday")).toBe(true);
    expect(isLegalDay(atNoon("2026-02-14"), "restday")).toBe(false);
    // 2025 春节调休：1月26日（周日）上班
    expect(isLegalDay(atNoon("2025-01-26"), "workday")).toBe(true);
  });

  it("法定放假日算休息日，即使落在周一至周五", () => {
    // 2026 国庆：10月2日（周五）；2026 春节：2月17日（周二）
    expect(legalDayOf(atNoon("2026-10-02")).isWorkday).toBe(false);
    expect(isLegalDay(atNoon("2026-10-02"), "restday")).toBe(true);
    expect(isLegalDay(atNoon("2026-10-02"), "workday")).toBe(false);
    expect(isLegalDay(atNoon("2026-02-17"), "restday")).toBe(true);
    // 2025 国庆中秋连休 10月1日至8日
    expect(isLegalDay(atNoon("2025-10-08"), "restday")).toBe(true);
  });

  it("跨年边界：2026 年末已知，2027 年初按 2027 年数据判定", () => {
    expect(legalDayOf(atNoon("2026-12-31")).known).toBe(true);
    // 2027 元旦：1月1日（周五）至3日放假
    expect(legalDayOf(atNoon("2027-01-01"))).toMatchObject({ year: 2027, known: true, isWorkday: false });
    expect(isLegalDay(atNoon("2027-01-01"), "restday")).toBe(true);
  });

  it("数据未覆盖的年份：known=false，两种策略都不放行，说明里点名年份", () => {
    const day = legalDayOf(atNoon("2028-03-01"));
    expect(day).toMatchObject({ year: 2028, known: false, isWorkday: null });
    expect(isLegalDay(atNoon("2028-03-01"), "workday")).toBe(false);
    expect(isLegalDay(atNoon("2028-03-01"), "restday")).toBe(false);
    expect(dayPolicyNoteOf(atNoon("2028-03-01"), "workday")).toBe("法定日期数据未覆盖 2028 年");
    expect(dayPolicyNoteOf(atNoon("2028-03-01"), "restday")).toBe("法定日期数据未覆盖 2028 年");
  });

  it("每天策略（all）恒放行，且没有受限说明", () => {
    expect(isLegalDay(atNoon("2028-03-01"), "all")).toBe(true);
    expect(dayPolicyNoteOf(atNoon("2028-03-01"), "all")).toBe(null);
    expect(dayPolicyNoteOf(atNoon("2026-12-05"), "restday")).toBe(null);
    expect(dayPolicyNoteOf(atNoon("2026-12-04"), "workday")).toBe(null);
  });

  it("按上海时区取日期：UTC 深夜对应上海次日", () => {
    // 2026-12-04T16:30Z = 上海 2026-12-05 00:30（周六）
    expect(shanghaiDateKeyOf(Date.parse("2026-12-04T16:30:00Z"))).toBe("2026-12-05");
    expect(isLegalDay(Date.parse("2026-12-04T16:30:00Z"), "restday")).toBe(true);
    // 2026-12-04T15:59Z = 上海 2026-12-04 23:59（周五）
    expect(shanghaiDateKeyOf(Date.parse("2026-12-04T15:59:00Z"))).toBe("2026-12-04");
    expect(isLegalDay(Date.parse("2026-12-04T15:59:00Z"), "workday")).toBe(true);
  });

  it("系统时区不是上海时，判定结果不变", () => {
    const instant = Date.parse("2026-12-04T03:00:00Z"); // 上海 12-04 11:00（周五），洛杉矶仍是 12-03
    for (const tz of ["UTC", "America/Los_Angeles", "Asia/Tokyo"]) {
      process.env.TZ = tz;
      expect(shanghaiDateKeyOf(instant)).toBe("2026-12-04");
      expect(isLegalDay(instant, "workday")).toBe(true);
    }
  });
});
