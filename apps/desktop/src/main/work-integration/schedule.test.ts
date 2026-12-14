import { afterEach, describe, expect, it } from "vitest";

import type { WorkSchedule } from "@vela/shared";
import { parseWorkSchedule } from "@vela/shared";

import { minutesOfDayInShanghai, nextWindowStartAfter, scheduleWindowOf } from "./schedule";

/** 以上海时间写时间点，避免用例受运行机器时区影响 */
function atShanghai(text: string): number {
  return Date.parse(`${text.replace(" ", "T")}:00+08:00`);
}

const workHours: WorkSchedule = {
  frequency: "daily",
  startTime: "09:00",
  endTime: "18:00",
};

const originalTz = process.env.TZ;

afterEach(() => {
  if (originalTz === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = originalTz;
  }
});

describe("查询时段：每天 + 起止时间（开始含、结束不含）", () => {
  it("09:00 在时段内，08:59 与 18:00 都在时段外", () => {
    expect(scheduleWindowOf(atShanghai("2026-12-04 09:00"), workHours).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-12-04 17:59"), workHours).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-12-04 08:59"), workHours).inWindow).toBe(false);
    expect(scheduleWindowOf(atShanghai("2026-12-04 18:00"), workHours).inWindow).toBe(false);
    expect(scheduleWindowOf(atShanghai("2026-12-04 23:30"), workHours).inWindow).toBe(false);
  });

  it("下次进入时段：今天还没到 09:00 就是今天，否则是明天 09:00", () => {
    expect(nextWindowStartAfter(atShanghai("2026-12-04 08:00"), workHours)).toBe(
      atShanghai("2026-12-04 09:00"),
    );
    expect(nextWindowStartAfter(atShanghai("2026-12-04 12:00"), workHours)).toBe(
      atShanghai("2026-12-05 09:00"),
    );
    expect(scheduleWindowOf(atShanghai("2026-12-04 20:00"), workHours).nextWindowAt).toBe(
      atShanghai("2026-12-05 09:00"),
    );
  });

  it("默认时段（每天 00:00–23:59）覆盖整天，只有 23:59 这一分钟不在窗口", () => {
    expect(scheduleWindowOf(atShanghai("2026-12-04 00:00")).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-12-04 12:00")).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-12-04 23:58")).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-12-04 23:59")).inWindow).toBe(false);
  });

  it("上海时区按 UTC+8 判分钟：系统时区为 UTC 时结果不变", () => {
    process.env.TZ = "UTC";
    const noon = atShanghai("2026-12-04 12:34");
    expect(minutesOfDayInShanghai(noon)).toBe(12 * 60 + 34);
    expect(scheduleWindowOf(noon, workHours).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-12-04 19:00"), workHours).inWindow).toBe(false);
  });
});

describe("查询时段：每周 / 每月", () => {
  const weekly: WorkSchedule = {
    frequency: "weekly",
    weekdays: [1, 3],
    startTime: "09:00",
    endTime: "18:00",
  };

  it("每周多选：周一、周三命中，周二不命中，下次是周三", () => {
    // 2026-12-07 是周一，12-08 周二，12-09 周三
    expect(scheduleWindowOf(atShanghai("2026-12-07 10:00"), weekly).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-12-08 10:00"), weekly).inWindow).toBe(false);
    expect(scheduleWindowOf(atShanghai("2026-12-09 10:00"), weekly).inWindow).toBe(true);
    // 周二 10:00 之后的下一个窗口是周三 09:00
    expect(scheduleWindowOf(atShanghai("2026-12-08 10:00"), weekly).nextWindowAt).toBe(
      atShanghai("2026-12-09 09:00"),
    );
    // 周日 12-13 → 下一个是周一 12-14
    expect(scheduleWindowOf(atShanghai("2026-12-13 10:00"), weekly).nextWindowAt).toBe(
      atShanghai("2026-12-14 09:00"),
    );
  });

  const monthly: WorkSchedule = {
    frequency: "monthly",
    monthDays: [31],
    startTime: "09:00",
    endTime: "18:00",
  };

  it("每月 31 日：31 日的月份按 31 日，短月按当月最后一天", () => {
    // 2026-01 有 31 天
    expect(scheduleWindowOf(atShanghai("2026-01-31 10:00"), monthly).inWindow).toBe(true);
    // 2026-02 只有 28 天：28 日算「月末」
    expect(scheduleWindowOf(atShanghai("2026-02-28 10:00"), monthly).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-02-27 10:00"), monthly).inWindow).toBe(false);
    // 2026-04 只有 30 天：30 日算「月末」
    expect(scheduleWindowOf(atShanghai("2026-04-30 10:00"), monthly).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-04-29 10:00"), monthly).inWindow).toBe(false);
  });

  it("每月多选：选中 15 与 31，短月不会出现两个窗口", () => {
    const schedule = { ...monthly, monthDays: [15, 31] };
    expect(scheduleWindowOf(atShanghai("2026-02-15 10:00"), schedule).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-02-28 10:00"), schedule).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-02-16 10:00"), schedule).inWindow).toBe(false);
  });
});

describe("查询时段：自然工作日 / 自然休息日", () => {
  const naturalWorkday: WorkSchedule = {
    frequency: "natural_workday",
    startTime: "09:00",
    endTime: "18:00",
  };
  const naturalRestday: WorkSchedule = {
    frequency: "natural_restday",
    startTime: "09:00",
    endTime: "18:00",
  };

  it("自然工作日只看星期几（调休补班的周六不算工作日）", () => {
    // 2026-12-04 周五
    expect(scheduleWindowOf(atShanghai("2026-12-04 10:00"), naturalWorkday).inWindow).toBe(true);
    // 2026-12-05 周六
    expect(scheduleWindowOf(atShanghai("2026-12-05 10:00"), naturalWorkday).inWindow).toBe(false);
    // 2026-02-14 是春节调休补班的周六：自然口径仍然不是工作日
    expect(scheduleWindowOf(atShanghai("2026-02-14 10:00"), naturalWorkday).inWindow).toBe(false);
  });

  it("自然休息日只看周六日（工作日放假不在其内）", () => {
    expect(scheduleWindowOf(atShanghai("2026-12-05 10:00"), naturalRestday).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-12-06 10:00"), naturalRestday).inWindow).toBe(true);
    // 2026-12-04 周五
    expect(scheduleWindowOf(atShanghai("2026-12-04 10:00"), naturalRestday).inWindow).toBe(false);
  });
});

describe("查询时段：法定工作日 / 法定休息日（含调休）", () => {
  const legalWorkday: WorkSchedule = {
    frequency: "legal_workday",
    startTime: "09:00",
    endTime: "18:00",
  };
  const legalRestday: WorkSchedule = {
    frequency: "legal_restday",
    startTime: "09:00",
    endTime: "18:00",
  };

  it("调休补班的周六算法定工作日", () => {
    // 2026-02-14（周六）、2026-02-28（周六）补班
    expect(scheduleWindowOf(atShanghai("2026-02-14 10:00"), legalWorkday).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-02-28 10:00"), legalWorkday).inWindow).toBe(true);
    expect(scheduleWindowOf(atShanghai("2026-02-14 10:00"), legalRestday).inWindow).toBe(false);
  });

  it("法定放假日不算工作日、算休息日（即使是周五）", () => {
    // 2026-10-02 周五，国庆假期
    expect(scheduleWindowOf(atShanghai("2026-10-02 10:00"), legalWorkday).inWindow).toBe(false);
    expect(scheduleWindowOf(atShanghai("2026-10-02 10:00"), legalRestday).inWindow).toBe(true);
  });

  it("下次进入时段跳过假期：国庆期间的法定工作日下次是 10-08 09:00", () => {
    // 2026-10-07 仍是假期（10-01 至 10-07）
    expect(nextWindowStartAfter(atShanghai("2026-10-05 10:00"), legalWorkday)).toBe(
      atShanghai("2026-10-08 09:00"),
    );
  });

  it("跨年：2027 元旦是休息日，法定工作日下次是 2027-01-04", () => {
    // 2027-01-01 周五（放假）至 01-03 周日；01-04 周一上班
    expect(scheduleWindowOf(atShanghai("2027-01-01 10:00"), legalWorkday).inWindow).toBe(false);
    expect(nextWindowStartAfter(atShanghai("2026-12-31 20:00"), legalWorkday)).toBe(
      atShanghai("2027-01-04 09:00"),
    );
  });

  it("法定日期数据未覆盖的年份：不在窗口、给说明、不猜下次时间", () => {
    const state = scheduleWindowOf(atShanghai("2028-03-01 10:00"), legalWorkday);
    expect(state.inWindow).toBe(false);
    expect(state.note).toBe("法定日期数据未覆盖 2028 年");
    expect(state.nextWindowAt).toBeNull();
  });

  it("非枚举频率 / 非法时段：不放行（脏配置 fail-closed）", () => {
    const dirty = { frequency: "sometimes", startTime: "09:00", endTime: "18:00" } as unknown as
      WorkSchedule;
    expect(scheduleWindowOf(atShanghai("2026-12-04 10:00"), dirty).inWindow).toBe(false);

    expect(
      scheduleWindowOf(atShanghai("2026-12-04 10:00"), {
        frequency: "daily",
        startTime: "18:00",
        endTime: "09:00",
      }).inWindow,
    ).toBe(false);
  });
});

describe("查询时段写入校验：非法值一律拒绝并回原因", () => {
  it("合法值：每周/每月去重排序，其余周期丢掉多余字段", () => {
    expect(
      parseWorkSchedule({
        frequency: "weekly",
        weekdays: [5, 1, 5],
        startTime: "09:00",
        endTime: "18:00",
      }),
    ).toEqual({
      ok: true,
      value: { frequency: "weekly", weekdays: [1, 5], startTime: "09:00", endTime: "18:00" },
    });

    expect(
      parseWorkSchedule({
        frequency: "monthly",
        monthDays: [31, 1, 31],
        startTime: "00:00",
        endTime: "23:59",
      }),
    ).toEqual({
      ok: true,
      value: { frequency: "monthly", monthDays: [1, 31], startTime: "00:00", endTime: "23:59" },
    });

    // daily 不需要 weekdays / monthDays：不保留，避免脏字段跟着落盘
    expect(
      parseWorkSchedule({
        frequency: "daily",
        weekdays: [1],
        monthDays: [1],
        startTime: "09:00",
        endTime: "18:00",
      }),
    ).toEqual({
      ok: true,
      value: { frequency: "daily", startTime: "09:00", endTime: "18:00" },
    });
  });

  it("非法输入：回可识别原因，不静默改值", () => {
    expect(parseWorkSchedule(null).ok).toBe(false);
    expect(parseWorkSchedule("09:00-18:00")).toEqual({ ok: false, error: "invalid_input" });
    expect(parseWorkSchedule({ frequency: "sometimes", startTime: "09:00", endTime: "18:00" })).toEqual(
      { ok: false, error: "invalid_frequency" },
    );
    // 格式错 / 结束不晚于开始 / 相等都不接受（只支持同日时段）
    for (const times of [
      { startTime: "9:00", endTime: "18:00" },
      { startTime: "09:00", endTime: "24:00" },
      { startTime: "18:00", endTime: "09:00" },
      { startTime: "09:00", endTime: "09:00" },
    ]) {
      expect(parseWorkSchedule({ frequency: "daily", ...times })).toEqual({
        ok: false,
        error: "invalid_time",
      });
    }
    // 每周 / 每月必须至少选一天，且值在范围内
    for (const weekdays of [[], [0], [8], ["1"]]) {
      expect(
        parseWorkSchedule({ frequency: "weekly", weekdays, startTime: "09:00", endTime: "18:00" }),
      ).toEqual({ ok: false, error: "invalid_weekdays" });
    }
    for (const monthDays of [[], [0], [32], [1.5]]) {
      expect(
        parseWorkSchedule({ frequency: "monthly", monthDays, startTime: "09:00", endTime: "18:00" }),
      ).toEqual({ ok: false, error: "invalid_month_days" });
    }
  });
});
