import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkIntegrationSettings } from "@vela/shared";
import { DEFAULT_WORK_INTEGRATION_SETTINGS } from "@vela/shared";

const state = vi.hoisted(() => ({
  db: null as Database.Database | null,
  settings: null as WorkIntegrationSettings | null,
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
  searchGroupMentions: async () => [],
  searchDms: async () => [],
  searchMinutes: async () => [],
  fetchMinuteArtifacts: async () => [],
  readFeishuDoc: async () => ({ token: "docx1", title: null, content: "" }),
  SOURCE_UNSUPPORTED: "link_unsupported",
}));
vi.mock("../model-api", () => ({
  completeOnce: async () => '{"items":[]}',
  completeOnceWithUsage: async () => ({ text: '{"items":[]}', finishReason: "stop" }),
  // 失败日志的模型标识；真实实现读 model-db 里的全局选择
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

import { classifyExtractFailure, collectNow } from "./collector";
import type { ProjectWorkItem } from "./project";
import { OUTBOUND_TOTAL_MAX_CHARS_MANY } from "./extract";
import {
  ensureWorkIntegrationTables,
  listItems,
  listRuns,
  resetWorkIntegrationTablesForTest,
} from "./store";

function baseSettings(patch: Partial<WorkIntegrationSettings> = {}): WorkIntegrationSettings {
  return { ...DEFAULT_WORK_INTEGRATION_SETTINGS, lookbackMinutes: 60, projectKey: "proj_a", ...patch };
}

/**
 * 一条项目需求材料。标题带 `#i#` marker，用来断言「编号 → 来源」的映射没错位；
 * updatedAt 递增，最新的一条是编号最大的（预算截断时保留最新的）。
 */
function projectItemAt(index: number, updatedAt: number): ProjectWorkItem {
  return {
    projectKey: "proj_a",
    typeKey: "issue",
    id: String(index),
    title: `#${index}#${"啊".repeat(160)}`,
    kind: "requirement",
    status: "进行中",
    relations: ["owner"],
    ownerSummary: "张三",
    updatedAt,
    url: `https://project.feishu.cn/proj_a/issue/detail/${index}`,
  };
}

/** 项目来源的读取注入：固定返回这批需求（不再有群聊/私聊/纪要） */
function projectRead(items: ProjectWorkItem[]) {
  return vi.fn(async (projectKey: string) => {
    expect(projectKey).toBe("proj_a");
    return items;
  });
}

/** 项目工单来源键：projectKey|typeKey|id */
function projectSourceId(index: number): string {
  return `proj_a|issue|${index}`;
}

/** 模型侧「按材料编号回指」：从 prompt 里找出带 marker 的那条材料的编号 */
function indexOfMarker(prompt: string, marker: string): number {
  const line = prompt
    .split("\n")
    .find((text) => text.startsWith("[") && text.includes(marker));
  const matched = line ? /^\[(\d+)\]/.exec(line) : null;
  if (!matched) {
    throw new Error(`prompt 里找不到材料 ${marker}`);
  }
  return Number(matched[1]);
}

/** 一条只回指某条材料的两字段草稿（其余字段用合法值） */
function draftJson(index: number, title: string): string {
  return JSON.stringify({
    items: [
      {
        title,
        goal: title,
        ownerSelf: true,
        ownerName: null,
        dueAt: null,
        projectHint: null,
        sourceIndexes: [index],
        kind: "code",
        intentClear: true,
      },
    ],
  });
}

function abortError(): Error {
  const error = new Error("请求超时（120 秒）：模型未响应，请稍后重试");
  error.name = "AbortError";
  return error;
}

/** 带状态码的 HTTP 错误：与 model-api 的 httpStatusError 同形 */
function httpError(status: number, message = `HTTP ${status}`): Error {
  return Object.assign(new Error(message), { status });
}

/** 假退避：记录调用参数，不真的等 2 秒 */
function fakeSleep() {
  return vi.fn((_ms: number) => Promise.resolve());
}

beforeEach(() => {
  state.db = new Database(":memory:");
  state.settings = baseSettings();
  resetWorkIntegrationTablesForTest();
  ensureWorkIntegrationTables();
});

afterEach(() => {
  state.db?.close();
  state.db = null;
  vi.restoreAllMocks();
});

describe("collector：整理调用失败的分类与降载重试", () => {
  it("超时（AbortError）：退避后降载重试一次成功，run 仍记 extract_failed:timeout", async () => {
    const sleep = fakeSleep();
    const messages = [0, 1, 2, 3, 4].map((i) => projectItemAt(i, 1_000 + i));
    const extract = vi
      .fn()
      // 第一次：超时
      .mockRejectedValueOnce(abortError())
      // 第二次（降载）：按缩小后的材料编号回指最新那条
      .mockImplementationOnce(async (prompt: string) => ({
        text: draftJson(indexOfMarker(prompt, "#4#"), "补齐登录模块单测"),
        finishReason: "stop",
      }));

    const result = await collectNow({
      trigger: "manual",
      deps: { readProjectWorkItems: projectRead(messages), extract, sleep },
    });

    expect(result.ok).toBe(true);
    expect(extract).toHaveBeenCalledTimes(2);
    // 首次不带 timeoutMs（用默认 120s），降载重试显式放宽到 180s
    expect(extract.mock.calls[0]?.[1]).toEqual({
      maxTokens: expect.any(Number),
    });
    expect(extract.mock.calls[1]?.[1]).toMatchObject({ timeoutMs: 180_000 });
    // 降载后的材料更小
    const firstPrompt = extract.mock.calls[0]?.[0] as string;
    const secondPrompt = extract.mock.calls[1]?.[0] as string;
    expect(secondPrompt.length).toBeLessThan(firstPrompt.length);
    // 超时同样走 2 秒退避（只退避一次）
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(2_000);

    const run = listRuns("ou_self")[0];
    expect(run?.ok).toBe(true);
    // 成功批次也要留下第一次失败的原因码，方便解释「这次为什么少整理了一些」
    expect(run?.error).toBe("extract_failed:timeout");
    const items = listItems({ ownerOpenId: "ou_self" });
    // 基础工单全部入库；模型只补充整理，不决定是否入库
    expect(items).toHaveLength(5);
    const enriched = items.find((item) => item.sources[0]?.sourceId === projectSourceId(4));
    expect(enriched?.goal).toBe("补齐登录模块单测");
    expect(enriched?.status).toBe("todo");
  });

  it("两次都超时：最终 extract_failed:timeout，不写半截任务", async () => {
    const sleep = fakeSleep();
    const messages = [0, 1, 2].map((i) => projectItemAt(i, 1_000 + i));
    const extract = vi.fn().mockRejectedValue(abortError());

    const result = await collectNow({
      trigger: "manual",
      deps: { readProjectWorkItems: projectRead(messages), extract, sleep },
    });

    // 只重试一次，不循环
    expect(extract).toHaveBeenCalledTimes(2);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("extract_failed:timeout");
    const run = listRuns("ou_self")[0];
    expect(run?.ok).toBe(false);
    expect(run?.error).toBe("extract_failed:timeout");
    // 只读项目需求：消息统计口径恒为 0；整理失败但基础工单保留为待确认
    expect(run?.messagesScanned).toBe(0);
    const items = listItems({ ownerOpenId: "ou_self" });
    expect(items).toHaveLength(3);
    expect(items.every((item) => item.status === "pending_confirm")).toBe(true);
    expect(items.every((item) => item.kind === null)).toBe(true);
  });

  it("非超时错误（HTTP 400）：不退避、不降载重试，直接落 extract_failed:http_400", async () => {
    const sleep = fakeSleep();
    const messages = [0, 1].map((i) => projectItemAt(i, 1_000 + i));
    const badRequest = Object.assign(new Error("invalid request"), { status: 400 });
    const extract = vi.fn().mockRejectedValue(badRequest);

    const result = await collectNow({
      trigger: "manual",
      deps: { readProjectWorkItems: projectRead(messages), extract, sleep },
    });

    expect(extract).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(result.error).toBe("extract_failed:http_400");
    expect(listRuns("ou_self")[0]?.error).toBe("extract_failed:http_400");
    expect(listItems({ ownerOpenId: "ou_self" })).toHaveLength(2);
  });

  it("材料 120 条：预算降到 16000，保留最新材料且 sourceIndexes 仍映射到正确来源", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const messages = Array.from({ length: 120 }, (_, i) => projectItemAt(i, 1_000 + i));
    const extract = vi.fn(async (prompt: string) => ({
      text: draftJson(indexOfMarker(prompt, "#119#"), "补齐登录模块单测"),
      finishReason: "stop",
    }));

    const result = await collectNow({
      trigger: "manual",
      deps: { readProjectWorkItems: projectRead(messages), extract },
    });

    expect(result.ok).toBe(true);
    const prompt = extract.mock.calls[0]?.[0] as string;
    expect(prompt).toContain("#119#");
    // 130 条材料早已超预算：最旧的不会被发出去
    expect(prompt).not.toContain("#0#");
    // 出境体积按条数前置换算到更紧的预算（日志里也留了实际体积与条数）
    const volumeLog = info.mock.calls
      .map((call) => String(call[0]))
      .find((line) => line.includes("整理材料 首次"));
    expect(volumeLog).toContain("materials=120");
    expect(volumeLog).toContain(`出境预算=${OUTBOUND_TOTAL_MAX_CHARS_MANY}`);
    expect(volumeLog).toMatch(/promptChars=\d+/);

    const items = listItems({ ownerOpenId: "ou_self" });
    // 120 条基础工单全部入库；模型只返回 1 条也不影响其余 119 条
    expect(items).toHaveLength(120);
    // 编号截断后仍映射回最新那条，不挂到别的来源上
    const enriched = items.find((item) => item.sources[0]?.sourceId === projectSourceId(119));
    expect(enriched?.goal).toBe("补齐登录模块单测");
    expect(enriched?.status).toBe("todo");
  });

  it("降载重试后材料编号重排：sourceIndexes 仍映射回最新那条消息", async () => {
    const sleep = fakeSleep();
    const messages = Array.from({ length: 40 }, (_, i) => projectItemAt(i, 1_000 + i));
    const extract = vi
      .fn()
      .mockRejectedValueOnce(abortError())
      .mockImplementationOnce(async (prompt: string) => ({
        text: draftJson(indexOfMarker(prompt, "#39#"), "补齐登录模块单测"),
        finishReason: "stop",
      }));

    await collectNow({
      trigger: "manual",
      deps: { readProjectWorkItems: projectRead(messages), extract, sleep },
    });

    const items = listItems({ ownerOpenId: "ou_self" });
    expect(items).toHaveLength(40);
    const enriched = items.find((item) => item.sources[0]?.sourceId === projectSourceId(39));
    expect(enriched?.sources[0]?.sourceName).toContain("#39#");
    expect(enriched?.goal).toBe("补齐登录模块单测");
  });

  it("错误明细不含材料正文与凭据（脱敏后只进日志）", async () => {
    const failure = classifyExtractFailure(
      new Error("调用失败 sk-abcdefghijklmnopqrstuvwxyz 路径 /Users/reynold/secret/repo 密码：hunter2secret"),
    );
    expect(failure.code).toBe("unknown");
    expect(failure.detail).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
    expect(failure.detail).not.toContain("/Users/reynold");
    expect(failure.detail).not.toContain("hunter2secret");
    // 落库的原因码只有分类码，不带任何材料内容
    const messages = [projectItemAt(0, 1_000)];
    await collectNow({
      trigger: "manual",
      deps: {
        readProjectWorkItems: projectRead(messages),
        extract: vi.fn().mockRejectedValue(new Error("model down sk-abcdefghijklmnopqrstuvwxyz")),
      },
    });
    const run = listRuns("ou_self")[0];
    expect(run?.error).toBe("extract_failed:unknown");
    expect(run?.error).not.toContain("sk-");
  });
});

describe("collector：5xx 有界重试与失败日志", () => {
  it("重试矩阵：408/502/503/504 可重试，400/401/403/429 不重试", () => {
    for (const status of [408, 502, 503, 504]) {
      expect(classifyExtractFailure(httpError(status)).retryable).toBe(true);
    }
    for (const status of [400, 401, 403, 429]) {
      const failure = classifyExtractFailure(httpError(status));
      expect(failure.retryable).toBe(false);
      expect(failure.status).toBe(status);
      expect(failure.code).toBe(`http_${status}`);
    }
    // 超时没有 HTTP 状态码
    expect(classifyExtractFailure(abortError())).toMatchObject({
      code: "timeout",
      status: null,
      retryable: true,
    });
  });

  it("502：退避 2 秒后用降载材料 + 180s 重试，第二次成功则 ok", async () => {
    const sleep = fakeSleep();
    const messages = [0, 1, 2, 3, 4].map((i) => projectItemAt(i, 1_000 + i));
    const extract = vi
      .fn()
      .mockRejectedValueOnce(httpError(502, "HTTP 502 Bad Gateway"))
      .mockImplementationOnce(async (prompt: string) => ({
        text: draftJson(indexOfMarker(prompt, "#4#"), "补齐登录模块单测"),
        finishReason: "stop",
      }));

    const result = await collectNow({
      trigger: "manual",
      deps: { readProjectWorkItems: projectRead(messages), extract, sleep },
    });

    expect(result.ok).toBe(true);
    expect(extract).toHaveBeenCalledTimes(2);
    // 第一次：原材料 + 原预算；第二次：降载 + 180s
    expect(extract.mock.calls[0]?.[1]).toEqual({ maxTokens: expect.any(Number) });
    expect(extract.mock.calls[1]?.[1]).toMatchObject({ timeoutMs: 180_000 });
    expect((extract.mock.calls[1]?.[0] as string).length).toBeLessThan(
      (extract.mock.calls[0]?.[0] as string).length,
    );
    // 退避 2 秒，且发生在两次调用之间
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(2_000);
    expect(sleep.mock.invocationCallOrder[0]!).toBeLessThan(
      extract.mock.invocationCallOrder[1]!,
    );
    // 成功批次仍保留第一次的失败码，便于解释少整理的条目
    expect(listRuns("ou_self")[0]?.error).toBe("extract_failed:http_502");
    expect(listItems({ ownerOpenId: "ou_self" })).toHaveLength(5);
  });

  it("两次 502：只调 2 次，落 extract_failed:http_502，日志带 provider/model/status/attempt", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sleep = fakeSleep();
    const messages = [0, 1, 2].map((i) => projectItemAt(i, 1_000 + i));
    const extract = vi.fn().mockRejectedValue(httpError(502, "HTTP 502 Bad Gateway"));

    const result = await collectNow({
      trigger: "manual",
      deps: { readProjectWorkItems: projectRead(messages), extract, sleep },
    });

    // 只重试一次，不循环
    expect(extract).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("extract_failed:http_502");
    const run = listRuns("ou_self")[0];
    expect(run?.ok).toBe(false);
    expect(run?.error).toBe("extract_failed:http_502");
    expect(run?.messagesScanned).toBe(0);
    expect(listItems({ ownerOpenId: "ou_self" })).toHaveLength(3);

    const lines = warn.mock.calls.map((call) => String(call[0]));
    const first = lines.find((line) => line.includes("attempt=1"));
    const second = lines.find((line) => line.includes("attempt=2"));
    expect(first).toContain("code=extract_failed:http_502");
    expect(first).toContain("httpStatus=502");
    expect(first).toContain("provider=tars");
    expect(first).toContain("model=C3KFV3DW/claude-fable-5-2");
    expect(first).toContain("materials=3");
    expect(first).toMatch(/promptChars=\d+/);
    expect(second).toContain("httpStatus=502");
    // 第二次打的是降载后的材料
    expect(second).toMatch(/materials=[12]\b/);
    // 可执行的下一步单独一行
    expect(
      lines.some((line) => line.includes("建议") && line.includes("extract_failed:http_502")),
    ).toBe(true);
  });

  it("429 限流：不重试也不降载，落 extract_failed:http_429", async () => {
    const sleep = fakeSleep();
    const extract = vi.fn().mockRejectedValue(httpError(429, "rate limit exceeded"));

    const result = await collectNow({
      trigger: "manual",
      deps: {
        readProjectWorkItems: projectRead([projectItemAt(0, 1_000)]),
        extract,
        sleep,
      },
    });

    expect(extract).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(result.error).toBe("extract_failed:http_429");
    expect(listRuns("ou_self")[0]?.error).toBe("extract_failed:http_429");
    expect(listItems({ ownerOpenId: "ou_self" })).toHaveLength(1);
  });

  it("失败日志不含密钥、提示词与聊天正文", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sleep = fakeSleep();
    // 聊天正文带 marker；错误消息里塞一个假 key
    const messages = [projectItemAt(0, 1_000)];
    const extract = vi
      .fn()
      .mockRejectedValue(httpError(502, "HTTP 502 sk-abcdefghijklmnopqrstuvwxyz"));

    await collectNow({
      trigger: "manual",
      deps: { readProjectWorkItems: projectRead(messages), extract, sleep },
    });

    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
    // 聊天正文（#"0"# + 长文本）不进日志
    expect(logged).not.toContain("#0#");
    expect(logged).not.toContain("啊");
    // 落库原因码也只有分类码
    expect(listRuns("ou_self")[0]?.error).toBe("extract_failed:http_502");
  });
});

describe("collector：设置里的「整理用模型」覆盖全局默认", () => {
  const override = { providerId: "tars-b", modelId: "gpt-6.1-sol" };

  it("设置后请求带 providerId/modelId，失败日志里的 provider/model 是覆盖值", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    state.settings = baseSettings({ extractModel: override });
    const extract = vi.fn().mockRejectedValue(httpError(400, "invalid request"));
    // 失败日志的模型标识由 deps.describeModel 提供：这里断言它收到的是覆盖值
    const describeModel = vi.fn(async () => ({
      providerId: override.providerId,
      providerName: "tars-b",
      modelId: override.modelId,
    }));

    const result = await collectNow({
      trigger: "manual",
      deps: {
        readProjectWorkItems: projectRead([projectItemAt(0, 1_000)]),
        extract,
        describeModel,
      },
    });

    expect(result.error).toBe("extract_failed:http_400");
    // 覆盖值一路传到整理调用（不传 undefined，也不退回全局默认）
    expect(extract.mock.calls[0]?.[1]).toMatchObject({
      providerId: override.providerId,
      modelId: override.modelId,
    });
    expect(describeModel).toHaveBeenCalledWith(override);
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("provider=tars-b");
    expect(logged).toContain(`model=${override.modelId}`);
  });

  it("降载重试与截断重试同样沿用覆盖值", async () => {
    state.settings = baseSettings({ extractModel: override });
    const sleep = fakeSleep();
    const extract = vi
      .fn()
      // 首次超时 → 降载重试
      .mockRejectedValueOnce(abortError())
      .mockImplementationOnce(async (prompt: string) => ({
        text: draftJson(indexOfMarker(prompt, "#0#"), "补齐登录模块单测"),
        finishReason: "stop",
      }));

    await collectNow({
      trigger: "manual",
      deps: {
        readProjectWorkItems: projectRead([projectItemAt(0, 1_000)]),
        extract,
        sleep,
      },
    });

    expect(extract).toHaveBeenCalledTimes(2);
    for (const call of extract.mock.calls) {
      expect(call[1]).toMatchObject({ providerId: override.providerId, modelId: override.modelId });
    }
  });

  it("未设置时行为与改造前一致：不传覆盖字段，describeModel 收到 null", async () => {
    state.settings = baseSettings();
    const extract = vi.fn().mockRejectedValue(httpError(400, "invalid request"));
    const describeModel = vi.fn(async () => null);

    await collectNow({
      trigger: "manual",
      deps: {
        readProjectWorkItems: projectRead([projectItemAt(0, 1_000)]),
        extract,
        describeModel,
      },
    });

    // 参数集合与改造前完全相同（没有 providerId / modelId 键）
    expect(extract.mock.calls[0]?.[1]).toEqual({ maxTokens: expect.any(Number) });
    expect(describeModel).toHaveBeenCalledWith(null);
  });
});
