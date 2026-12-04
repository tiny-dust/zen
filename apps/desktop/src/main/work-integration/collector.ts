import type { WorkCollectEvent } from "@zen/shared";

import { readLarkAuthSnapshot } from "../lark/auth";
import {
  fetchMinuteArtifacts,
  searchMinutes as searchMinutesViaCli,
  searchMyMessages as searchMyMessagesViaCli,
} from "../lark/read";
import { completeOnce } from "../model-api";
import {
  buildExtractPrompt,
  parseExtractResult,
  sanitizeOutbound,
  sourceRefsOf,
} from "./extract";
import type { ExtractInput, RawMessage, RawMinutes } from "./extract";
import { readWorkIntegrationSettings } from "./settings";
import { finishRun, startRun, upsertItem } from "./store";

/** 供测试替换的读取与整理实现；生产默认走 lark-cli 与当前模型 */
export interface CollectorDeps {
  readAuth: typeof readLarkAuthSnapshot;
  /** 本人发送 + 明确 @我的群消息（read.ts 内已按 messageId 去重） */
  searchMyMessages: (openId: string, from: number, to: number) => Promise<RawMessage[]>;
  searchMinutes: (
    from: number,
    to: number,
    scope: "owned" | "participated" | "both",
  ) => Promise<Array<{ minuteToken: string; title: string; startedAt: number }>>;
  fetchMinuteArtifacts: typeof fetchMinuteArtifacts;
  extract: (prompt: string) => Promise<string>;
}

const defaultDeps: CollectorDeps = {
  readAuth: readLarkAuthSnapshot,
  searchMyMessages: searchMyMessagesViaCli,
  searchMinutes: searchMinutesViaCli,
  fetchMinuteArtifacts,
  extract: (prompt) => completeOnce(prompt, { maxTokens: 2000, timeoutMs: 120_000 }),
};

/** 权限/登录问题不允许被吞成「成功但 0 条」 */
const BLOCKING_ERRORS = new Set(["lark_permission_denied", "lark_not_logged_in"]);

function errorCodeOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.trim().slice(0, 120) || "unknown";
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
}

/**
 * 收集一次：登录后直接按当前账号收集（本人发送 / 被 @ 的群消息 + 我拥有或参与的妙记），
 * 不再要求用户预选群聊。消息与妙记两条路径互不阻断；权限不足时明确失败，
 * 绝不退回去读整群消息。失败只记批次，不影响已有任务项。
 */
export async function collectNow(options: {
  trigger: "auto" | "manual";
  deps?: Partial<CollectorDeps>;
  onEvent?: (event: WorkCollectEvent) => void;
} ): Promise<CollectResult> {
  if (collecting) {
    return { ok: false, error: "already_running", itemsNew: 0, itemsMerged: 0 };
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
      return { ok: false, error: "lark_not_logged_in", itemsNew: 0, itemsMerged: 0 };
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

    const messages: RawMessage[] = [];
    const minutes: RawMinutes[] = [];
    let skipped = 0;
    let messagesError: string | null = null;
    let minutesError: string | null = null;

    emitRun({ phase: "fetching", detail: "messages" });
    try {
      messages.push(...(await deps.searchMyMessages(auth.userOpenId, windowStart, now)));
    } catch (error) {
      messagesError = errorCodeOf(error);
      skipped += 1;
    }

    emitRun({ phase: "fetching", detail: "minutes" });
    try {
      const found = await deps.searchMinutes(windowStart, now, "both");
      minutes.push(...(await deps.fetchMinuteArtifacts(found)));
    } catch (error) {
      minutesError = errorCodeOf(error);
      skipped += 1;
    }

    // 权限/登录问题：明确失败并带上错误码，不静默成功，也不回退到整群读取
    const blocking = [messagesError, minutesError].find((code) => code && BLOCKING_ERRORS.has(code));
    if (blocking) {
      finishRun(runId, {
        ok: false,
        error: blocking,
        minutesCount: minutes.length,
        messagesScanned: messages.length,
        itemsSkipped: skipped,
      });
      emitRun({ phase: "error", detail: blocking });
      return { ok: false, runId, error: blocking, itemsNew: 0, itemsMerged: 0 };
    }

    // 两条路径都失败：本批算失败，不假装收集成功
    if (messagesError && minutesError) {
      finishRun(runId, { ok: false, error: messagesError, itemsSkipped: skipped });
      emitRun({ phase: "error", detail: messagesError });
      return { ok: false, runId, error: messagesError, itemsNew: 0, itemsMerged: 0 };
    }

    emitRun({
      phase: "extracting",
      stats: { minutes: minutes.length, messages: messages.length, items: 0 },
    });

    if (!messages.length && !minutes.length) {
      finishRun(runId, {
        ok: true,
        minutesCount: 0,
        messagesScanned: 0,
        itemsSkipped: skipped,
      });
      emitRun({ phase: "done" });
      return { ok: true, runId, itemsNew: 0, itemsMerged: 0 };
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
        minutesCount: minutes.length,
        messagesScanned: messages.length,
        itemsSkipped: skipped,
      });
      emitRun({ phase: "error", detail: "extract_failed" });
      return { ok: false, runId, error: "extract_failed", itemsNew: 0, itemsMerged: 0 };
    }

    const drafts = parseExtractResult(raw, settings.maxItemsPerRun);
    const refs = sourceRefsOf(input);
    let created = 0;
    let merged = 0;
    const createdIds: string[] = [];
    for (const draft of drafts) {
      const sources = draft.sourceIndexes
        .map((index) => {
          const ref = refs[index];
          if (!ref) {
            return null;
          }
          if (ref.kind === "chat") {
            const message = messages[ref.index];
            return message
              ? {
                  kind: "chat" as const,
                  sourceId: message.messageId,
                  sourceName: message.chatName,
                  authorName: message.senderName,
                  sentAt: message.sentAt,
                  excerpt: sanitizeOutbound(message.text, 200),
                  url: null,
                }
              : null;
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
        sources,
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
      minutesCount: minutes.length,
      messagesScanned: messages.length,
      itemsNew: created,
      itemsMerged: merged,
      itemsSkipped: skipped,
    });
    emitRun({ phase: "done" });
    return { ok: true, runId, itemsNew: created, itemsMerged: merged };
  } catch (error) {
    const code = errorCodeOf(error);
    emit({ phase: "error", detail: code });
    return { ok: false, error: code, itemsNew: 0, itemsMerged: 0 };
  } finally {
    collecting = false;
  }
}
