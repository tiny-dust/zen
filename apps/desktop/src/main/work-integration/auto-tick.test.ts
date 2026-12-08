import { describe, expect, it, vi } from "vitest";

import type { WorkCollectEvent, WorkDocSource, WorkIntegrationSettings } from "@zen/shared";
import { DEFAULT_WORK_INTEGRATION_SETTINGS } from "@zen/shared";

import { runAutoTick } from "./auto-tick";

const MINUTE = 60_000;

/** 以上海时间写时间点 */
function at(text: string): number {
  return Date.parse(`${text.replace(" ", "T")}:00+08:00`);
}

function settingsOf(patch: Partial<WorkIntegrationSettings> = {}): WorkIntegrationSettings {
  return {
    ...DEFAULT_WORK_INTEGRATION_SETTINGS,
    enabled: true,
    intervalMinutes: 60,
    lookbackMinutes: 60,
    schedule: { frequency: "daily", startTime: "09:00", endTime: "18:00" },
    ...patch,
  };
}

function docSource(patch: Partial<WorkDocSource> = {}): WorkDocSource {
  return {
    id: "l1",
    url: "https://example.feishu.cn/docx/abc",
    label: "需求文档",
    intervalMinutes: 30,
    enabled: true,
    lastScannedAt: null,
    ...patch,
  };
}

/** 依赖全换成计数器：只关心「有没有真的发请求」 */
function spyDeps(owner: string | null = "ou_self") {
  return {
    readOwner: vi.fn(async () => owner),
    collectAuto: vi.fn(
      async (_input: {
        ownerOpenId: string;
        now: number;
        lookbackMinutes: number;
        onEvent?: (event: WorkCollectEvent) => void;
      }) => undefined,
    ),
    scanDocs: vi.fn(
      async (_input: { onEvent?: (event: WorkCollectEvent) => void }) => undefined,
    ),
  };
}

describe("自动收集门禁：查询时段外什么都不做", () => {
  it("时段外：不读飞书、不调模型，也不推进 lastTickAt", async () => {
    const deps = spyDeps();
    const state = { lastTickAt: 0 };
    // 18:00 已过（结束时间不含），间隔早该到了
    const outcome = await runAutoTick({
      now: at("2026-12-04 18:30"),
      settings: settingsOf(),
      state,
      deps,
    });

    expect(outcome).toBe("out_of_window");
    expect(deps.collectAuto).not.toHaveBeenCalled();
    expect(deps.scanDocs).not.toHaveBeenCalled();
    expect(deps.readOwner).not.toHaveBeenCalled();
    // 关键：不推进，否则时段一开还要再等一个 intervalMinutes
    expect(state.lastTickAt).toBe(0);
  });

  it("周末 / 非法定工作日：同样零调用", async () => {
    const deps = spyDeps();
    const state = { lastTickAt: 0 };
    const outcome = await runAutoTick({
      now: at("2026-12-05 10:00"), // 周六
      settings: settingsOf({
        schedule: { frequency: "legal_workday", startTime: "09:00", endTime: "18:00" },
      }),
      state,
      deps,
    });
    expect(outcome).toBe("out_of_window");
    expect(deps.collectAuto).not.toHaveBeenCalled();
    expect(state.lastTickAt).toBe(0);
  });

  it("法定日期数据未覆盖：不收集（不按周末猜测）", async () => {
    const deps = spyDeps();
    const state = { lastTickAt: 0 };
    const outcome = await runAutoTick({
      now: at("2028-03-01 10:00"),
      settings: settingsOf({
        schedule: { frequency: "legal_workday", startTime: "09:00", endTime: "18:00" },
      }),
      state,
      deps,
    });
    expect(outcome).toBe("out_of_window");
    expect(deps.collectAuto).not.toHaveBeenCalled();
    expect(state.lastTickAt).toBe(0);
  });

  it("定时收集未开启：直接返回，不做任何判定", async () => {
    const deps = spyDeps();
    const state = { lastTickAt: 0 };
    const outcome = await runAutoTick({
      now: at("2026-12-04 10:00"),
      settings: settingsOf({ enabled: false }),
      state,
      deps,
    });
    expect(outcome).toBe("disabled");
    expect(deps.collectAuto).not.toHaveBeenCalled();
    expect(state.lastTickAt).toBe(0);
  });
});

describe("自动收集门禁：时段内按 intervalMinutes 执行", () => {
  it("首次到期：跑一轮收集并推进 lastTickAt", async () => {
    const deps = spyDeps();
    const state = { lastTickAt: 0 };
    const now = at("2026-12-04 09:00");

    const outcome = await runAutoTick({ now, settings: settingsOf(), state, deps });

    expect(outcome).toBe("collected");
    expect(deps.collectAuto).toHaveBeenCalledTimes(1);
    expect(deps.collectAuto.mock.calls[0]?.[0]).toMatchObject({
      ownerOpenId: "ou_self",
      now,
      lookbackMinutes: 60,
    });
    expect(state.lastTickAt).toBe(now);
  });

  it("未到间隔：不收集、不推进", async () => {
    const deps = spyDeps();
    const now = at("2026-12-04 09:30");
    const state = { lastTickAt: now - 30 * MINUTE };

    const outcome = await runAutoTick({ now, settings: settingsOf(), state, deps });

    expect(outcome).toBe("not_due");
    expect(deps.collectAuto).not.toHaveBeenCalled();
    expect(state.lastTickAt).toBe(now - 30 * MINUTE);
  });

  it("到间隔后再次执行（每小时一轮）", async () => {
    const deps = spyDeps();
    const first = at("2026-12-04 09:00");
    const state = { lastTickAt: first };

    const outcome = await runAutoTick({
      now: first + 60 * MINUTE,
      settings: settingsOf(),
      state,
      deps,
    });
    expect(outcome).toBe("collected");
    expect(deps.collectAuto).toHaveBeenCalledTimes(1);
    expect(state.lastTickAt).toBe(first + 60 * MINUTE);
  });

  it("整批未到期但文档来源到期：只扫文档，不推进 lastTickAt", async () => {
    const deps = spyDeps();
    const now = at("2026-12-04 09:30");
    const state = { lastTickAt: now - 10 * MINUTE };

    const outcome = await runAutoTick({
      now,
      settings: settingsOf({ docSources: [docSource({ lastScannedAt: null })] }),
      state,
      deps,
    });

    expect(outcome).toBe("scanned_docs");
    expect(deps.scanDocs).toHaveBeenCalledTimes(1);
    expect(deps.collectAuto).not.toHaveBeenCalled();
    expect(state.lastTickAt).toBe(now - 10 * MINUTE);
  });

  it("未登录：不收集、不推进（下次登录后立刻补）", async () => {
    const deps = spyDeps(null);
    const state = { lastTickAt: 0 };

    const outcome = await runAutoTick({
      now: at("2026-12-04 10:00"),
      settings: settingsOf(),
      state,
      deps,
    });

    expect(outcome).toBe("no_owner");
    expect(deps.collectAuto).not.toHaveBeenCalled();
    expect(state.lastTickAt).toBe(0);
  });
});
