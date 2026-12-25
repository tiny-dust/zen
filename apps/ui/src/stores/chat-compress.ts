import { uuid } from "rattail";
import type { Ref } from "vue";

import type { ChatMessage, ChatTurn } from "@vela/shared";

import { toPlain } from "@/lib/utils";
import { buildHistory, collectTouchedFiles, collectUploads, compressHistory } from "@/stores/chat-types";
import { useSessionInfoStore } from "@/stores/session-info";
import { i18n } from "@/locales";

// Streamed replies may lack their own metadata. Keep the entire turn with the
// user message's framework, both on foreground sends and on background resumes.
export function nativeTranscript(messages: ChatMessage[]) {
  let native = true;
  return messages.filter(message => {
    const id = message.meta?.framework;
    if (message.role === "user") native = !id || id === "vela";
    return native && (!id || id === "vela");
  });
}

/** 压缩域的依赖：消息与状态由 chat store 持有 */
export interface CompressionDomainOptions {
  messages: Ref<ChatMessage[]>;
  sessionId: Ref<string>;
  statusText: Ref<string>;
  /**
   * 会话级压缩模式：自动压缩生效后置位，之后每次发送都折叠更早对话。
   * 与超限判定互补；本会话保持，切换会话时由 chat store 复位。
   */
  forceCompress: Ref<boolean>;
  /** 上下文用量（%），发送时求值 */
  contextUsage: () => number | null;
}

/** 自动触发压缩的用量阈值（%）：接近模型上下文窗口 80% 时，下次发送自动压缩 */
export const COMPRESS_THRESHOLD = 80;

/**
 * 历史压缩域：滚动摘要 + 超限双保险 + 压缩摘要卡落库。
 * 摘要卡是 role=tool 的独立消息（toolName=contextCompact），展开可看折叠后的全文。
 */
export function createCompressionDomain(options: CompressionDomainOptions) {
  const { messages, sessionId, statusText, forceCompress, contextUsage } = options;

  function findCompactCard(): ChatMessage | undefined {
    // tsconfig lib 低于 es2023，不用 Array.prototype.findLast
    for (let i = messages.value.length - 1; i >= 0; i -= 1) {
      const item = messages.value[i];
      if (
        item.role === "tool" &&
        (item.meta as { toolName?: string } | undefined)?.toolName === "contextCompact"
      ) {
        return item;
      }
    }
    return undefined;
  }

  /**
   * 压缩摘要卡：滚动压缩时更新同一张卡（不每轮插新卡）；首次折叠插到本轮问询之前并落库。
   */
  function insertCompactCard(summary: string, compactedCount: number): void {
    const zen = window.vela;
    const label = i18n.global.t("app.compress.compactedLabel", { n: compactedCount });
    const lastCard = findCompactCard();
    if (lastCard) {
      const prev = lastCard.meta as { output?: string } | undefined;
      if (prev?.output === summary) {
        return;
      }
      lastCard.meta = {
        ...(lastCard.meta as Record<string, unknown>),
        toolName: "contextCompact",
        ok: true,
        state: "ok",
        summary: label,
        args: { compactedTurns: compactedCount },
        output: summary,
      };
      if (zen) {
        // lastCard 是响应式 Proxy，直接过桥会同步抛克隆错误并中断发送
        void zen.session.appendMessage(sessionId.value, toPlain(lastCard));
      }
      return;
    }
    const message: ChatMessage = {
      id: uuid(),
      role: "tool",
      content: "",
      createdAt: Date.now(),
      toolCallId: uuid(),
      meta: {
        toolName: "contextCompact",
        ok: true,
        state: "ok",
        summary: label,
        args: { compactedTurns: compactedCount },
        output: summary,
      },
    };
    // 插到本轮问询（最后一条 user 消息）之前，时序与「发送前折叠」一致。
    // 不能直接用「长度-1」：末尾可能是插入消息、系统通知或已存在的助手气泡，
    // 那样压缩卡会落到它们之后，看起来像顺序错乱。
    let insertAt = messages.value.length;
    for (let index = messages.value.length - 1; index >= 0; index -= 1) {
      if (messages.value[index]?.role === "user") {
        insertAt = index;
        break;
      }
    }
    messages.value.splice(insertAt, 0, message);
    if (zen) {
      void zen.session.appendMessage(sessionId.value, message);
    }
  }

  /**
   * 发送前的历史压缩：返回压缩后的轮次与结果供 run 请求使用。
   * 压缩生效时 turns 明显短于全量历史（摘要 + 最近几条）。
   */
  function prepareCompression(focus?: string): { historyTurns: ChatTurn[]; compression: ReturnType<typeof compressHistory> } {
    const transcript = nativeTranscript(messages.value);
    const historyTurns = buildHistory(transcript).slice(0, -1);
    const usage = contextUsage() ?? 0;
    // 压缩模式 / 已有摘要卡 / 超限：三者任一触发，避免压一次后又把全量历史发回去
    const shouldCompact = forceCompress.value || findCompactCard() != null || usage >= COMPRESS_THRESHOLD;
    const compression = compressHistory(historyTurns, {
      tasks: useSessionInfoStore().activeTasks.map((item) => ({
        label: item.label,
        done: item.done,
      })),
      touchedFiles: collectTouchedFiles(transcript),
      uploads: collectUploads(transcript),
      force: shouldCompact,
      overThreshold: usage >= COMPRESS_THRESHOLD,
      focus,
    });
    if (compression.compressed) {
      // 折叠成功即进入会话级压缩模式，后续发送保持短历史
      forceCompress.value = true;
      statusText.value = i18n.global.t("app.compress.compressedThinking");
      if (compression.summary) {
        insertCompactCard(compression.summary, compression.compactedCount);
      }
    }
    return { historyTurns, compression };
  }

  return { prepareCompression };
}

