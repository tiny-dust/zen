import type { WorkCollectEvent, WorkSourceId, WorkSourceStatus } from "@zen/shared";

import { readLarkAuthSnapshot } from "../lark/auth";
import {
  fetchMinuteArtifacts,
  searchDms as searchDmsViaCli,
  searchGroupMentions as searchGroupMentionsViaCli,
  searchMinutes as searchMinutesViaCli,
} from "../lark/read";
import { gateForSource } from "../lark/scopes";
import { completeOnce } from "../model-api";
import {
  buildExtractPrompt,
  parseExtractResultStrict,
  sanitizeOutbound,
  sourceRefsOf,
} from "./extract";
import type { ExtractInput, RawMessage, RawMinutes } from "./extract";
import { readWorkIntegrationSettings } from "./settings";
import { finishRun, startRun, upsertItem } from "./store";

/** 供测试替换的读取与整理实现；生产默认走 lark-cli 与当前模型 */
export interface CollectorDeps {
  readAuth: typeof readLarkAuthSnapshot;
  /** 群里明确 @ 我的消息 */
  searchGroupMentions: (from: number, to: number) => Promise<RawMessage[]>;
  /** 别人发给我的私聊（本机 open_id 用于剔除自己发出的） */
  searchDms: (selfOpenId: string, from: number, to: number) => Promise<RawMessage[]>;
  searchMinutes: (
    from: number,
    to: number,
  ) => Promise<Array<{ minuteToken: string; title: string; startedAt: number }>>;
  fetchMinuteArtifacts: typeof fetchMinuteArtifacts;
  extract: (prompt: string) => Promise<string>;
}

const defaultDeps: CollectorDeps = {
  readAuth: readLarkAuthSnapshot,
  searchGroupMentions: searchGroupMentionsViaCli,
  searchDms: searchDmsViaCli,
  searchMinutes: searchMinutesViaCli,
  fetchMinuteArtifacts,
  extract: (prompt) => completeOnce(prompt, { maxTokens: 2000, timeoutMs: 120_000 }),
};

function errorCodeOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.trim().slice(0, 120) || "unknown";
}

/** 查了但被拒的错误码：权限不够或登录态失效；其余（超时 / CLI 失败 / 未知）只是读取失败 */
const DENIED_CODES = ["lark_permission_denied", "lark_not_logged_in"];

function statusOfError(code: string): "denied" | "failed" {
  return DENIED_CODES.some((denied) => code.startsWith(denied)) ? "denied" : "failed";
}

let collecting = false;

export function isCollecting(): boolean {
  return collecting;
}

export interface CollectResult {
  ok: boolean;
  runId?: string;
  error?: string;
  itemsNew: number;
  itemsMerged: number;
  sources: WorkSourceStatus[];
}

/** 一个来源都没查成：不调模型，批记录里说明原因 */
const NO_SOURCE_ERROR = "no_granted_source";

/**
 * 收集一次（手动与定时共用同一套检查）。
 *
 * 权限口径：只使用当前账号已授权的 scope（见 lark/scopes.ts），不申请新授权、不切换身份；
 * 平台侧是否免审不在本门禁结论范围内。缺 scope 或能力未验证的来源在发请求**之前**
 * 就被跳过，不换 bot 身份、不遍历整群。
 * 单个来源不可用不阻断其它合规来源；全部跳过时不调用模型。
 */
export async function collectNow(options: {
  trigger: "auto" | "manual";
  deps?: Partial<CollectorDeps>;
  onEvent?: (event: WorkCollectEvent) => void;
}): Promise<CollectResult> {
  if (collecting) {
    return { ok: false, error: "already_running", itemsNew: 0, itemsMerged: 0, sources: [] };
  }
  collecting = true;
  const deps: CollectorDeps = { ...defaultDeps, ...options.deps };
  const settings = readWorkIntegrationSettings();
  const now = Date.now();
  const windowStart = now - settings.lookbackMinutes * 60_000;
  const emit = (event: Omit<WorkCollectEvent, "runId">) => options.onEvent?.({ runId: "", ...event });

  try {
    const auth = await deps.readAuth();
    if (!auth.available || !auth.userOpenId) {
      return {
        ok: false,
        error: "lark_not_logged_in",
        itemsNew: 0,
        itemsMerged: 0,
        sources: [],
      };
    }

    const runId = startRun({
      ownerOpenId: auth.userOpenId,
      trigger: options.trigger,
      windowStart,
      windowEnd: now,
    });
    const emitRun = (event: Omit<WorkCollectEvent, "runId">) =>
      options.onEvent?.({ runId, ...event } as WorkCollectEvent);
    emitRun({ phase: "started" });

    const granted = new Set(auth.userScopes);
    const messages: RawMessage[] = [];
    const minutes: RawMinutes[] = [];
    const sources: WorkSourceStatus[] = [];
    const failureCodes: string[] = [];

    /** 只在 gate 通过后才真的发请求；gate 不通过时调用数为 0 */
    const runSource = async (
      id: WorkSourceId,
      fetch: () => Promise<number>,
    ): Promise<void> => {
      const gate = gateForSource(id, granted);
      if (!gate.ok) {
        // 缺哪些 scope 一并带上，界面才说得清「缺 search:message」而不是只写「已跳过」
        const reason = gate.missing.length
          ? `${gate.reason}:${gate.missing.join(",")}`
          : gate.reason;
        sources.push({ id, status: "skipped", count: 0, reason });
        return;
      }
      emitRun({ phase: "fetching", detail: id });
      try {
        const count = await fetch();
        sources.push({ id, status: "ok", count, reason: null });
      } catch (error) {
        const code = errorCodeOf(error);
        failureCodes.push(code);
        // 权限/登录类才算 denied；超时、CLI 失败等只是「读取失败」，不能引导用户去查权限
        sources.push({ id, status: statusOfError(code), count: 0, reason: code });
      }
    };

    await runSource("group_mention", async () => {
      const found = await deps.searchGroupMentions(windowStart, now);
      messages.push(...found);
      return found.length;
    });

    await runSource("dm", async () => {
      const found = await deps.searchDms(auth.userOpenId!, windowStart, now);
      messages.push(...found);
      return found.length;
    });

    await runSource("meeting_minutes", async () => {
      const found = await deps.searchMinutes(windowStart, now);
      const artifacts = await deps.fetchMinuteArtifacts(found);
      minutes.push(...artifacts);
      return artifacts.length;
    });

    // 飞书项目：scope 未经验证，gate 恒为 false，这里不会发任何请求
    await runSource("feishu_project", async () => 0);

    // 「查过」= 真的发过请求；成功 0 条也算查过，被拒/失败不算成功
    const queried = sources.filter((source) => source.status !== "skipped");
    const succeeded = sources.filter((source) => source.status === "ok");
    // 本批实际覆盖的会话数（群聊/私聊按 chat_id 去重）；消息为空时就是 0
    const chatCount = new Set(messages.map((message) => message.chatId)).size;

    // 所有来源都被挡下：明确说明，绝不调模型，也不假装「成功 0 条」
    if (!queried.length) {
      finishRun(runId, { ok: false, error: NO_SOURCE_ERROR, sources });
      emitRun({ phase: "error", detail: NO_SOURCE_ERROR });
      return { ok: false, runId, error: NO_SOURCE_ERROR, itemsNew: 0, itemsMerged: 0, sources };
    }

    // 查了但一个都没查成：整批失败，error 取第一个失败码；每处错在哪只记在 sources 里
    if (!succeeded.length) {
      const firstFailure = failureCodes[0] ?? "lark_cli_failed";
      finishRun(runId, { ok: false, error: firstFailure, sources, chatCount });
      emitRun({ phase: "error", detail: firstFailure });
      return { ok: false, runId, error: firstFailure, itemsNew: 0, itemsMerged: 0, sources };
    }

    emitRun({
      phase: "extracting",
      stats: { minutes: minutes.length, messages: messages.length, items: 0 },
    });

    // 查了但什么也没拿到：成功 0 条（不是失败），也不调模型；
    // 部分来源的失败只体现在 sources，不能写成批级 error
    if (!messages.length && !minutes.length) {
      finishRun(runId, {
        ok: true,
        chatCount,
        minutesCount: 0,
        messagesScanned: 0,
        sources,
      });
      emitRun({ phase: "done" });
      return { ok: true, runId, itemsNew: 0, itemsMerged: 0, sources };
    }

    const input: ExtractInput = {
      selfName: auth.userName ?? null,
      messages,
      minutes,
      maxItems: settings.maxItemsPerRun,
    };
    let raw = "";
    try {
      raw = await deps.extract(buildExtractPrompt(input));
    } catch {
      finishRun(runId, {
        ok: false,
        error: "extract_failed",
        chatCount,
        minutesCount: minutes.length,
        messagesScanned: messages.length,
        sources,
      });
      emitRun({ phase: "error", detail: "extract_failed" });
      return { ok: false, runId, error: "extract_failed", itemsNew: 0, itemsMerged: 0, sources };
    }

    // 模型输出解析不出 items：这是整理失败，不是「成功 0 条」
    const parsed = parseExtractResultStrict(raw, settings.maxItemsPerRun);
    if (parsed.status === "invalid") {
      finishRun(runId, {
        ok: false,
        error: "extract_invalid_response",
        chatCount,
        minutesCount: minutes.length,
        messagesScanned: messages.length,
        sources,
      });
      emitRun({ phase: "error", detail: "extract_invalid_response" });
      return {
        ok: false,
        runId,
        error: "extract_invalid_response",
        itemsNew: 0,
        itemsMerged: 0,
        sources,
      };
    }
    const drafts = parsed.drafts;
    const refs = sourceRefsOf(input);
    let created = 0;
    let merged = 0;
    const createdIds: string[] = [];
    for (const draft of drafts) {
      const draftSources = draft.sourceIndexes
        .map((index) => {
          const ref = refs[index];
          if (!ref) {
            return null;
          }
          if (ref.kind === "chat") {
            const message = messages[ref.index];
            if (!message) {
              return null;
            }
            return {
              kind: "chat" as const,
              sourceId: message.messageId,
              // 来源名区分「群 @我」与「私聊」
              sourceName:
                message.sourceKind === "dm"
                  ? `私聊·${message.chatName}`
                  : message.chatName,
              authorName: message.senderName,
              sentAt: message.sentAt,
              excerpt: sanitizeOutbound(message.text, 200),
              url: null,
            };
          }
          const entry = minutes[ref.index - messages.length];
          return entry
            ? {
                kind: "minutes" as const,
                sourceId: entry.minuteToken,
                sourceName: `会议纪要·${entry.title}`,
                authorName: entry.ownerName,
                sentAt: entry.startedAt,
                excerpt: sanitizeOutbound(entry.summary, 200),
                url: null,
              }
            : null;
        })
        .filter((source): source is NonNullable<typeof source> => source !== null);
      const result = upsertItem({
        ownerOpenId: auth.userOpenId,
        draft,
        sources: draftSources,
        selfName: auth.userName ?? null,
      });
      if (result.created) {
        created += 1;
        createdIds.push(result.itemId);
      } else {
        merged += 1;
      }
    }

    // 自动推进：只在用户明确开启 + 目录已授权时执行；目录/归属问题由 advanceItem
    // 写 blocked_reason 并停下，不在这里兜底猜路径。
    if (settings.autoAdvance && settings.workspacePath && createdIds.length) {
      emitRun({ phase: "advancing", detail: `${createdIds.length}` });
      const { advanceItem } = await import("./advance");
      for (const itemId of createdIds) {
        await advanceItem({ ownerOpenId: auth.userOpenId, itemId });
      }
    }

    emitRun({
      phase: "saving",
      stats: { minutes: minutes.length, messages: messages.length, items: created },
    });
    finishRun(runId, {
      ok: true,
      chatCount,
      minutesCount: minutes.length,
      messagesScanned: messages.length,
      itemsNew: created,
      itemsMerged: merged,
      sources,
    });
    emitRun({ phase: "done" });
    return { ok: true, runId, itemsNew: created, itemsMerged: merged, sources };
  } catch (error) {
    const code = errorCodeOf(error);
    emit({ phase: "error", detail: code });
    return { ok: false, error: code, itemsNew: 0, itemsMerged: 0, sources: [] };
  } finally {
    collecting = false;
  }
}
