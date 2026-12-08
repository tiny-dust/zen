import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkIntegrationSettings, WorkSourceStatus } from "@zen/shared";
import { DEFAULT_WORK_INTEGRATION_SETTINGS } from "@zen/shared";

const HOUR = 3_600_000;

const state = vi.hoisted(() => ({
  db: null as Database.Database | null,
  settings: null as WorkIntegrationSettings | null,
  searchGroupMentions: async (_from: number, _to: number): Promise<unknown[]> => [],
  searchDms: async (_selfOpenId: string, _from: number, _to: number): Promise<unknown[]> => [],
  searchMinutes: async (_from: number, _to: number): Promise<unknown[]> => [],
  // 默认模型返回空 items
  extract: async (
    _prompt: string,
    _options: { maxTokens: number },
  ): Promise<{ text: string; finishReason: string }> => ({
    text: '{"items":[]}',
    finishReason: "stop",
  }),
}));

vi.mock("../model-db-connection", () => ({ getDb: () => state.db }));
vi.mock("../lark/auth", () => ({
  readLarkAuthSnapshot: async () => ({
    cliInstalled: true,
    available: true,
    version: "1.0.100",
    appId: null,
    brand: "feishu",
    botReady: true,
    userOpenId: "ou_self",
    userName: "张三",
    userAvatarUrl: null,
    userScopes: ["search:message"],
  }),
}));
vi.mock("../lark/read", () => ({
  searchGroupMentions: (from: number, to: number) => state.searchGroupMentions(from, to),
  searchDms: (selfOpenId: string, from: number, to: number) =>
    state.searchDms(selfOpenId, from, to),
  searchMinutes: (from: number, to: number) => state.searchMinutes(from, to),
  fetchMinuteArtifacts: async () => [],
  readFeishuDoc: async () => ({ token: "docx1", title: null, content: "" }),
  SOURCE_UNSUPPORTED: "link_unsupported",
}));
vi.mock("../model-api", () => ({
  completeOnce: async () => '{"items":[]}',
  completeOnceWithUsage: (prompt: string, options: { maxTokens: number }) =>
    state.extract(prompt, options),
  describeCompletionTarget: async () => ({
    providerId: "tars",
    providerName: "tars",
    modelId: "C3KFV3DW/claude-fable-5-2",
  }),
}));
vi.mock("./settings", () => ({
  readWorkIntegrationSettings: () => state.settings,
  writeWorkIntegrationSettings: (patch: Partial<WorkIntegrationSettings>) => ({
    ...(state.settings as WorkIntegrationSettings),
    ...patch,
  }),
  markDocSourceScanned: () => undefined,
}));

import type { CollectResult } from "./collector";
import {
  CATCHUP_MAX_SEGMENTS_PER_TICK,
  CATCHUP_SEGMENT_MS,
  isSegmentComplete,
  planCatchupWindows,
  runCatchupCollect,
} from "./catchup";
import {
  ensureWorkIntegrationTables,
  readScanProgress,
  resetWorkIntegrationTablesForTest,
  writeScanProgress,
} from "./store";

/** 以上海时间写时间点：补收用例都用真实时间戳，断言更好读 */
function at(text: string): number {
  return Date.parse(`${text.replace(" ", "T")}:00+08:00`);
}

function baseSettings(patch: Partial<WorkIntegrationSettings> = {}): WorkIntegrationSettings {
  return { ...DEFAULT_WORK_INTEGRATION_SETTINGS, lookbackMinutes: 60, enabled: true, ...patch };
}

function okResult(sources: WorkSourceStatus[] = []): CollectResult {
  return { ok: true, itemsNew: 0, itemsMerged: 0, sources };
}

function source(
  id: WorkSourceStatus["id"],
  status: WorkSourceStatus["status"],
): WorkSourceStatus {
  return { id, status, count: 0, reason: status === "ok" ? null : "e" };
}

/** 注入用的假收集：带参数类型，才能断言每次发的窗口 */
type CollectInput = { window: { start: number; end: number } };

function collectSpy(next: () => CollectResult = () => okResult([source("group_mention", "ok")])) {
  return vi.fn(async (_input: CollectInput) => next());
}

beforeEach(() => {
  state.db = new Database(":memory:");
  state.settings = baseSettings();
  state.searchGroupMentions = async () => [];
  state.searchDms = async () => [];
  state.searchMinutes = async () => [];
  state.extract = async () => ({ text: '{"items":[]}', finishReason: "stop" });
  resetWorkIntegrationTablesForTest();
  ensureWorkIntegrationTables();
});

afterEach(() => {
  state.db?.close();
  state.db = null;
  vi.restoreAllMocks();
});

describe("planCatchupWindows：分段规则", () => {
  it("每段 ≤12 小时，单 tick 最多 3 段", () => {
    const start = at("2026-12-04 18:00");
    const end = at("2026-12-07 09:00");
    const windows = planCatchupWindows(start, end);
    expect(windows).toHaveLength(CATCHUP_MAX_SEGMENTS_PER_TICK);
    expect(windows[0]).toEqual({ start, end: start + CATCHUP_SEGMENT_MS });
    for (const window of windows) {
      expect(window.end - window.start).toBeLessThanOrEqual(CATCHUP_SEGMENT_MS);
    }
    // 段与段首尾相接，不重叠
    expect(windows[1]?.start).toBe(windows[0]?.end);
    expect(windows[2]?.start).toBe(windows[1]?.end);
  });

  it("窗口不足 12 小时：只切一段；start >= end 时为空", () => {
    const start = at("2026-12-04 18:00");
    expect(planCatchupWindows(start, start + HOUR)).toEqual([{ start, end: start + HOUR }]);
    expect(planCatchupWindows(start, start)).toEqual([]);
    expect(planCatchupWindows(start, start - HOUR)).toEqual([]);
  });

  it("整段成功才算完整：批失败 / 窗口来源 failed 或 denied 都不算", () => {
    expect(isSegmentComplete(okResult([source("group_mention", "ok")]))).toBe(true);
    expect(isSegmentComplete({ ...okResult(), ok: false })).toBe(false);
    expect(isSegmentComplete(okResult([source("group_mention", "failed")]))).toBe(false);
    expect(isSegmentComplete(okResult([source("dm", "denied")]))).toBe(false);
    // 文档 / 项目 / 跳过的来源不阻塞窗口进度
    expect(
      isSegmentComplete(
        okResult([
          source("group_mention", "ok"),
          source("meeting_minutes", "skipped"),
          source("link:l1", "failed"),
          source("feishu_project", "failed"),
        ]),
      ),
    ).toBe(true);
  });
});

describe("runCatchupCollect：窗口来自进度，不再是固定回看", () => {
  it("首次启用：用 lookbackMinutes 初始化，不无限回溯", async () => {
    const now = at("2026-12-04 18:00");
    const collect = collectSpy();
    const result = await runCatchupCollect({
      ownerOpenId: "ou_self",
      now,
      lookbackMinutes: 60,
      deps: { collect },
    });

    expect(collect).toHaveBeenCalledTimes(1);
    expect(collect.mock.calls[0]?.[0]).toEqual({ window: { start: now - HOUR, end: now } });
    expect(readScanProgress("ou_self")).toBe(now);
    expect(result.coveredUntil).toBe(now);
  });

  it("周五 18:00 处理到、周一 09:00 恢复：从周五 18:00 起分 3 段，剩余留给下个 tick", async () => {
    const covered = at("2026-12-04 18:00");
    writeScanProgress("ou_self", covered);
    const now = at("2026-12-07 09:00");

    const collect = collectSpy();
    const first = await runCatchupCollect({
      ownerOpenId: "ou_self",
      now,
      lookbackMinutes: 60,
      deps: { collect },
    });

    // 窗口从进度开始，不是 now - 60 分钟
    expect(collect.mock.calls.map((call) => call[0].window)).toEqual([
      { start: covered, end: covered + 12 * HOUR },
      { start: covered + 12 * HOUR, end: covered + 24 * HOUR },
      { start: covered + 24 * HOUR, end: covered + 36 * HOUR },
    ]);
    expect(first.windows).toHaveLength(3);
    expect(first.coveredUntil).toBe(covered + 36 * HOUR);
    // 还有 27 小时没补完
    expect(first.catchingUp).toBe(true);
    expect(readScanProgress("ou_self")).toBe(covered + 36 * HOUR);

    // 下个 tick 从上次停的地方继续，不再重扫已处理的部分
    const second = await runCatchupCollect({
      ownerOpenId: "ou_self",
      now,
      lookbackMinutes: 60,
      deps: {
        collect: async ({ window }) => {
          expect(window.start).toBeGreaterThanOrEqual(covered + 36 * HOUR);
          return okResult([source("group_mention", "ok")]);
        },
      },
    });
    expect(second.windows.map((window) => window.end)).toEqual([
      covered + 48 * HOUR,
      covered + 60 * HOUR,
      now,
    ]);
    expect(second.coveredUntil).toBe(now);
    expect(second.catchingUp).toBe(false);
  });

  it("进度已经补到现在：不发起任何收集", async () => {
    const now = at("2026-12-04 18:00");
    writeScanProgress("ou_self", now);
    const collect = vi.fn(async () => okResult());
    const result = await runCatchupCollect({
      ownerOpenId: "ou_self",
      now,
      lookbackMinutes: 60,
      deps: { collect },
    });
    expect(collect).not.toHaveBeenCalled();
    expect(result.windows).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.catchingUp).toBe(false);
  });
});

describe("runCatchupCollect：失败不推进 covered_until", () => {
  const covered = at("2026-12-04 18:00");
  const now = at("2026-12-05 06:00");

  beforeEach(() => {
    writeScanProgress("ou_self", covered);
  });

  it("模型 / 解析失败（批 ok=false）：进度不变，后续段不再处理", async () => {
    const collect = vi.fn(async () => ({
      ok: false,
      error: "extract_failed:timeout",
      itemsNew: 0,
      itemsMerged: 0,
      sources: [source("group_mention", "ok")],
    }));
    const result = await runCatchupCollect({
      ownerOpenId: "ou_self",
      now,
      lookbackMinutes: 60,
      deps: { collect },
    });
    expect(collect).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("extract_failed:timeout");
    expect(result.windows).toEqual([]);
    expect(readScanProgress("ou_self")).toBe(covered);
  });

  it("读取失败（窗口来源 failed）：进度不变", async () => {
    const result = await runCatchupCollect({
      ownerOpenId: "ou_self",
      now,
      lookbackMinutes: 60,
      deps: {
        collect: async () => ({
          ok: true,
          itemsNew: 0,
          itemsMerged: 0,
          sources: [source("group_mention", "failed")],
        }),
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("catchup_incomplete");
    expect(readScanProgress("ou_self")).toBe(covered);
  });

  it("权限被拒（denied）同样不推进", async () => {
    const result = await runCatchupCollect({
      ownerOpenId: "ou_self",
      now,
      lookbackMinutes: 60,
      deps: {
        collect: async () => ({
          ok: true,
          itemsNew: 0,
          itemsMerged: 0,
          sources: [source("meeting_minutes", "denied")],
        }),
      },
    });
    expect(result.ok).toBe(false);
    expect(readScanProgress("ou_self")).toBe(covered);
  });

  it("中途某段失败：只推进到上一段末尾", async () => {
    let call = 0;
    const result = await runCatchupCollect({
      ownerOpenId: "ou_self",
      now: covered + 30 * HOUR,
      lookbackMinutes: 60,
      deps: {
        collect: async () => {
          call += 1;
          return call === 1 ? okResult([source("group_mention", "ok")]) : { ...okResult(), ok: false };
        },
      },
    });
    expect(result.windows).toHaveLength(1);
    expect(readScanProgress("ou_self")).toBe(covered + 12 * HOUR);
  });
});

describe("runCatchupCollect：真实收集流程的失败不推进进度", () => {
  const covered = at("2026-12-04 18:00");
  const now = at("2026-12-04 20:00");

  beforeEach(() => {
    writeScanProgress("ou_self", covered);
  });

  it("读取失败（lark 抛错）：进度不变", async () => {
    state.searchGroupMentions = async () => {
      throw new Error("lark cli failed");
    };
    const result = await runCatchupCollect({ ownerOpenId: "ou_self", now, lookbackMinutes: 60 });
    if (result.ok) {
      throw new Error(`预期失败，实际 ${JSON.stringify(result)}`);
    }
    expect(result.ok).toBe(false);
    expect(readScanProgress("ou_self")).toBe(covered);
  });

  it("模型失败（HTTP 400）：进度不变", async () => {
    state.searchGroupMentions = async () => [
      {
        messageId: "om_1",
        chatId: "oc_a",
        chatName: "项目群",
        senderName: "李四",
        senderId: "ou_other",
        sentAt: covered + HOUR,
        text: "帮我看下这个大屏的数据口径",
        sourceKind: "group_mention",
      },
    ];
    state.extract = async () => {
      throw Object.assign(new Error("HTTP 400"), { status: 400 });
    };
    const result = await runCatchupCollect({ ownerOpenId: "ou_self", now, lookbackMinutes: 60 });
    if (result.ok) {
      throw new Error(`预期失败，实际 ${JSON.stringify(result)}`);
    }
    expect(result.error).toBe("extract_failed:http_400");
    expect(readScanProgress("ou_self")).toBe(covered);
  });

  it("解析失败（模型没按 JSON 输出）：进度不变", async () => {
    state.searchGroupMentions = async () => [
      {
        messageId: "om_1",
        chatId: "oc_a",
        chatName: "项目群",
        senderName: "李四",
        senderId: "ou_other",
        sentAt: covered + HOUR,
        text: "帮我看下这个大屏的数据口径",
        sourceKind: "group_mention",
      },
    ];
    state.extract = async () => ({ text: "我不知道该整理成什么", finishReason: "stop" });
    const result = await runCatchupCollect({ ownerOpenId: "ou_self", now, lookbackMinutes: 60 });
    if (result.ok) {
      throw new Error(`预期失败，实际 ${JSON.stringify(result)}`);
    }
    expect(result.error).toBe("extract_no_json");
    expect(readScanProgress("ou_self")).toBe(covered);
  });

  it("没有新消息（成功 0 条）：算完整处理，推进进度", async () => {
    const result = await runCatchupCollect({ ownerOpenId: "ou_self", now, lookbackMinutes: 60 });
    expect(result.ok).toBe(true);
    expect(result.windows).toEqual([{ start: covered, end: now }]);
    expect(readScanProgress("ou_self")).toBe(now);
  });
});

describe("runCatchupCollect：手动收集不受影响", () => {
  it("手动「立即收集」不读也不写补收进度（固定回看窗口）", async () => {
    const covered = at("2026-12-04 18:00");
    writeScanProgress("ou_self", covered);
    const { collectNow } = await import("./collector");
    const { listRuns } = await import("./store");

    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(at("2026-12-04 21:00"));
    try {
      const result = await collectNow({
        trigger: "manual",
        deps: {
          searchGroupMentions: vi.fn(async (from: number, to: number) => {
            // 手动收集仍按 lookbackMinutes 回看，而不是从 covered_until 开始
            expect(from).toBe(at("2026-12-04 20:00"));
            expect(to).toBe(at("2026-12-04 21:00"));
            return [];
          }),
        },
      });
      expect(result.ok).toBe(true);
      expect(listRuns("ou_self")[0]?.trigger).toBe("manual");
      // 进度没被手动收集推进
      expect(readScanProgress("ou_self")).toBe(covered);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
