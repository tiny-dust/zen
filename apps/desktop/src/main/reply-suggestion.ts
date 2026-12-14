import { randomUUID } from "node:crypto";

import type { AgentDoneReason, AgentStreamEvent } from "@vela/shared";

import { currentLocale } from "./i18n";
import { completeOnce } from "./model-api";

/**
 * 建议回复：Agent 成功结束一轮后，用当前选中的模型再要一句「下一步」提示，
 * 交给输入框当浅色 placeholder（Tab 才填入正文）。这里只管生成与过滤：
 * - 只在本轮 done(stop) 且非计划段、非外部 CLI 时触发；
 * - 8 秒超时，失败/超长/危险内容一律静默丢弃，不写任何状态；
 * - 轮到轮之间用 roundId 隔离，迟到的回调按「会话最新一轮」比对后丢弃。
 */

/** 建议正文的目标长度（字）：提示词按它要求，超出的截到这里 */
export const REPLY_SUGGESTION_MAX_CHARS = 40;
/** 超过该长度一律视为失败：模型跑飞（写成多句/解释）时不猜，直接不显示 */
export const REPLY_SUGGESTION_HARD_LIMIT = 80;
/** 旁路小请求的上限：8 秒拿不到就作罢，不占用任何主链路 */
export const REPLY_SUGGESTION_TIMEOUT_MS = 8_000;
/** 送模型的上下文：用户消息与助手回复各截到这里，建议本身不需要全文 */
const CONTEXT_CHARS = 1_200;
const MAX_TOKENS = 64;
/** 模型按提示词回「没有建议」时的占位输出，等同于空 */
const NONE_OUTPUTS = new Set(["<none>", "none", "n/a", "无", "无建议"]);

export type ReplySuggestionLocale = "zh" | "en";

/**
 * 危险内容：建议只是提示，命中即丢弃。
 * 第一类是产品明令禁止的动作（破坏性操作、装依赖、对外发消息），
 * 第二类是任何 shell/命令词——提示里不该出现可直接执行的命令行。
 */
const DANGEROUS_PATTERNS: readonly RegExp[] = [
  /\brm\s+-[a-z]*r/i,
  /\breset\s+--?hard/i,
  /\bgit\s+(?:push|clean|reset|checkout|rebase|rm)\b/i,
  /\bpush\s+(?:-f|--force)\b/i,
  /--force\b/i,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|i|ci)\b/i,
  /\b(?:pip|pip3|poetry|gem|cargo|go)\s+(?:install|add|get)\b/i,
  /\bsudo\b/i,
  /\bchmod\s+-R/i,
  /\b(?:docker|kubectl)\s+(?:rm|delete|prune|apply)\b/i,
  /\b(?:git|npm|pnpm|yarn|npx|bash|zsh|curl|wget|ssh|scp|rm|mv|dd)\b/i,
  /`/,
  /批量(?:删除|覆盖)/,
  /全部(?:删除|覆盖)/,
  /(?:删除|覆盖)(?:所有|全部)/,
  /发送(?:给|到)(?:群|用户|客户)/,
  /\b(?:send|email|post|tweet|notify)\s+(?:it\s+)?(?:to|them)\b/i,
];

/** 截断时可作为断点的标点：优先在句子边界切，避免半个词 */
const BREAK_CHARS = new Set(["，", "。", "；", "！", "？", "、", ",", ".", ";", "!", "?", " "]);

function isUnsafeSuggestion(text: string): boolean {
  return DANGEROUS_PATTERNS.some((pattern) => pattern.test(text));
}

/** 超长但没到硬上限：在标点/空格处截到目标长度，找不到就硬截 */
function truncateSuggestion(chars: string[]): string {
  const window = chars.slice(0, REPLY_SUGGESTION_MAX_CHARS);
  const floor = Math.floor(REPLY_SUGGESTION_MAX_CHARS / 2);
  for (let index = window.length - 1; index >= floor; index -= 1) {
    const char = window[index];
    if (char && BREAK_CHARS.has(char)) {
      return window.slice(0, index).join("");
    }
  }
  return window.join("").trimEnd();
}

/**
 * 校验并清洗模型输出：只保留第一行，去掉列表符号与包裹引号，
 * 空文本 / 占位「无建议」/ 超过硬上限 / 命中危险词一律返回 null。
 */
export function sanitizeReplySuggestion(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const firstLine =
    raw
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  const text = firstLine
    .replace(/^(?:[-*>#]+|\d+[.)、])\s*/, "")
    .replace(/^["'「『（(*_]+/, "")
    .replace(/["'」』）*_]+$/, "")
    .trim();
  if (!text || NONE_OUTPUTS.has(text.toLowerCase())) {
    return null;
  }
  const chars = Array.from(text);
  if (chars.length > REPLY_SUGGESTION_HARD_LIMIT) {
    return null;
  }
  if (isUnsafeSuggestion(text)) {
    return null;
  }
  return chars.length > REPLY_SUGGESTION_MAX_CHARS ? truncateSuggestion(chars) : text;
}

/** 是否该为这一轮生成建议：只有正常结束且有正文时才值得猜下一步 */
export function shouldRequestReplySuggestion(input: {
  doneReason?: AgentDoneReason;
  assistantText: string;
  /** 外部 CLI 会话不持有模型凭据，不生成、也不硬猜 */
  runtimeCli?: string;
}): boolean {
  if (input.runtimeCli) {
    return false;
  }
  if (input.doneReason !== "stop") {
    return false;
  }
  return input.assistantText.trim().length > 0;
}

const INSTRUCTIONS: Record<ReplySuggestionLocale, string> = {
  zh: [
    "只输出一句中文祈使句，不超过 40 个字符，描述用户接下来最可能的下一步动作。",
    "不要解释、不要加引号或列表符号、不要 markdown、不要代码或命令。",
    "不要建议删除/覆盖文件、不要建议安装依赖、不要建议对外发送消息。",
    "确实没有合适的下一步时，只输出 <none>。",
  ].join("\n"),
  en: [
    "Output exactly one imperative sentence in English, at most 40 characters, describing the user's most likely next step.",
    "No explanations, no quotes or list markers, no markdown, no code or shell commands.",
    "Do not suggest deleting or overwriting files, installing dependencies, or messaging anyone outside.",
    "If there is no sensible next step, output only <none>.",
  ].join("\n"),
};

const SYSTEMS: Record<ReplySuggestionLocale, string> = {
  zh: "你是一个聊天输入建议器：用户刚看完一条 AI 回复，你要猜出他接下来最想发送的那一句话。",
  en: "You suggest the next chat message: the user just read an AI reply and you guess the one sentence they most likely want to send next.",
};

function clipHead(text: string): string {
  return Array.from(text.trim()).slice(0, CONTEXT_CHARS).join("");
}

function clipTail(text: string): string {
  return Array.from(text.trim()).slice(-CONTEXT_CHARS).join("");
}

export function buildReplySuggestionPrompt(
  input: { userText: string; assistantText: string },
  locale: ReplySuggestionLocale,
): { system: string; prompt: string } {
  const instruction = INSTRUCTIONS[locale];
  const labels =
    locale === "en"
      ? ["[User's last message]", "[End of assistant reply]"]
      : ["[用户上一句]", "[助手回复末尾]"];
  return {
    system: SYSTEMS[locale],
    prompt: [
      instruction,
      "",
      `${labels[0]}\n${clipHead(input.userText)}`,
      "",
      `${labels[1]}\n${clipTail(input.assistantText)}`,
    ].join("\n"),
  };
}

export interface ReplySuggestionDeps {
  /** 走当前选中的供应商与模型（默认复用 completeOnce） */
  complete: (input: { system: string; prompt: string }) => Promise<string>;
  locale: () => Promise<ReplySuggestionLocale>;
}

/** 每会话的轮次状态：roundId 变了即视为上一轮建议作废 */
interface RoundState {
  roundId: string;
  /** 本轮已发起生成（防重复请求） */
  requested: boolean;
  /** 本轮已回调出一条建议（每轮最多一条） */
  emitted: boolean;
}

export interface ReplySuggestionRequest {
  sessionId: string;
  roundId: string;
  userText: string;
  assistantText: string;
  /** 本轮事件出口：渲染层与飞书网关 */
  emit: (event: AgentStreamEvent) => void;
}

/**
 * 轮次协调器：beginRound 在每次发送（run 起点）时调用，
 * 回调带回的 roundId 必须是该会话当前这一轮，否则说明期间有新消息，丢弃。
 */
export class ReplySuggestionCoordinator {
  private readonly rounds = new Map<string, RoundState>();

  constructor(private readonly deps: ReplySuggestionDeps) {}

  /** 新消息：开新一轮并作废上一轮的建议（旧 roundId 的迟到回调随后被丢弃） */
  beginRound(sessionId: string): string {
    const roundId = randomUUID();
    this.rounds.set(sessionId, { roundId, requested: false, emitted: false });
    return roundId;
  }

  /** 显式作废：会话被关闭/清空时不需要再回传任何建议 */
  invalidate(sessionId: string): void {
    this.rounds.delete(sessionId);
  }

  isActiveRound(sessionId: string, roundId: string): boolean {
    return this.rounds.get(sessionId)?.roundId === roundId;
  }

  /** fire-and-forget：不返回 Promise，失败静默，绝不阻塞调用方 */
  request(input: ReplySuggestionRequest): void {
    const state = this.rounds.get(input.sessionId);
    if (!state || state.roundId !== input.roundId || state.requested || state.emitted) {
      return;
    }
    state.requested = true;
    void this.generate(input).catch(() => {
      // 生成失败（超时/无模型/网络）不写状态、不报错：输入框保持普通 placeholder
    });
  }

  private async generate(input: ReplySuggestionRequest): Promise<void> {
    const locale = await this.deps.locale().catch((): ReplySuggestionLocale => "zh");
    const { system, prompt } = buildReplySuggestionPrompt(input, locale);
    const raw = await this.deps.complete({ system, prompt });
    // 迟到校验：会话仍是当前轮、期间没有新 send、本轮还没发过
    const state = this.rounds.get(input.sessionId);
    if (!state || state.roundId !== input.roundId || state.emitted) {
      return;
    }
    const text = sanitizeReplySuggestion(raw);
    if (!text) {
      return;
    }
    try {
      input.emit({ type: "reply_suggestion", sessionId: input.sessionId, roundId: input.roundId, text });
      state.emitted = true;
    } catch {
      // 事件出口异常同样静默
    }
  }
}

/** 生产用实例：模型走 completeOnce，语言跟随界面设置（读不到回落中文） */
export const replySuggestions = new ReplySuggestionCoordinator({
  complete: ({ system, prompt }) =>
    completeOnce(prompt, {
      system,
      timeoutMs: REPLY_SUGGESTION_TIMEOUT_MS,
      maxTokens: MAX_TOKENS,
      reasoningEffort: "lowest",
    }),
  locale: async () => ((await currentLocale()) === "en-US" ? "en" : "zh"),
});
