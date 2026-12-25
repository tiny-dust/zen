// chat store 的附属类型与纯函数：与 store 分离以控制单文件规模
import type { ChatMessage, ChatTurn, ToolCallMessageMeta, ToolCallState } from "@vela/shared";
import { expandBrowserElementTokens } from "@/lib/browser-element";
import type { ComposerElementMark } from "@/lib/browser-element";

export type RunPhase = "thinking" | "answering";

export interface ActiveTool {
  toolCallId: string;
  toolName: string;
  message: string;
  state: ToolCallState;
  percent?: number;
}

export interface ToolHistoryItem {
  id: string;
  toolName: string;
  summary: string;
  ok: boolean;
  output?: unknown;
}

export interface PendingApproval {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  prompt: string;
  input?: unknown;
}

/** 建议回复（会话级）：输入框的浅色占位提示，不是草稿；Tab 才填入正文 */
export interface ReplySuggestion {
  text: string;
  /** 产生该建议的轮次：迟到的旧轮次事件按它丢弃 */
  roundId: string;
}

export interface ComposerAttachment {
  id: string;
  name: string;
  path: string;
  size: number;
  isImage: boolean;
}

/** 运行中插入的排队消息：当前 run 结束后按顺序自动续发 */
export interface QueuedMessage {
  selection?: {
    framework: import("@vela/shared").AgentFrameworkId;
    autoAgent?: boolean;
    runtimeCli: import("@vela/shared").CliRuntimeId | null;
    providerId: string;
    modelId: string;
  };
  id: string;
  text: string;
  createdAt: number;
  /** 随消息入队的附件和元素标注快照；纯附件消息 text 为空串 */
  attachments?: ComposerAttachment[];
  elementMarks?: ComposerElementMark[];
}

export type { ComposerElementMark } from "@/lib/browser-element";

/** 随消息发送的技能（发送前从正文内联 token /skill:名称 解析，气泡渲染成 tag） */
export interface SelectedSkill {
  name: string;
  description: string;
  dir?: string;
  source?: "builtin" | "user";
}

/** 历史消息里可用的元素标注（防御式过滤 null / 缺字段条目） */
function elementMarksOf(message: ChatMessage): ComposerElementMark[] {
  const marks = message.meta?.elementMarks;
  if (!Array.isArray(marks)) {
    return [];
  }
  return marks.filter(
    (item): item is ComposerElementMark =>
      Boolean(item) && typeof item.token === "string" && item.ref != null,
  );
}

/** user 消息历史正文：落库 content 保留 `$el:` token，发给 Agent 前按 meta 展开 */
function expandUserContent(message: ChatMessage): string {
  return expandBrowserElementTokens(message.content, elementMarksOf(message));
}

/** 取用户/助手可发送历史（去掉系统消息与工具消息；user 正文展开元素 token） */
export function buildHistory(messages: ChatMessage[]): ChatTurn[] {
  return messages
    .filter((item) => item.role === "user" || item.role === "assistant")
    .map((item) => ({
      role: item.role as "user" | "assistant",
      content: item.role === "user" ? expandUserContent(item) : item.content,
    }));
}

/** 会话里 Agent 读写过的文件路径（流式 parts + 旧数据 tool 消息，去重） */
export function collectTouchedFiles(messages: ChatMessage[]): string[] {
  const files: string[] = [];
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (part.type !== "tool") {
        continue;
      }
      const path = pathFromToolArgs(part.toolName, part.args);
      if (path) {
        files.push(path);
      }
    }
    if (message.role === "tool") {
      const meta = message.meta as Partial<ToolCallMessageMeta> | undefined;
      if (meta?.toolName) {
        const path = pathFromToolArgs(meta.toolName, meta.args);
        if (path) {
          files.push(path);
        }
      }
    }
  }
  return [...new Set(files)];
}

/** 历史消息里用户上传过的文件名（去重） */
export function collectUploads(messages: ChatMessage[]): string[] {
  const names: string[] = [];
  for (const message of messages) {
    if (message.role !== "user") {
      continue;
    }
    const meta = message.meta as { attachments?: Array<{ name: string }> } | undefined;
    for (const att of meta?.attachments ?? []) {
      if (att.name) {
        names.push(att.name);
      }
    }
  }
  return [...new Set(names)];
}

/** 从工具入参里取本地文件路径（仅读写文件类工具） */
export function pathFromToolArgs(toolName: string, args: unknown): string {
  if (toolName !== "readFile" && toolName !== "editFile" && toolName !== "writeFile") {
    return "";
  }
  if (typeof args !== "object" || args === null) {
    return "";
  }
  const record = args as Record<string, unknown>;
  for (const key of ["path", "file_path"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

/** 压缩历史时保留的最近消息条数（user/assistant 条目，不折叠进摘要） */
const KEEP_RECENT_TURNS = 6;
/** 摘要里每条旧消息的截断长度（过短会伤可读性） */
const DIGEST_LINE_LIMIT = 200;
/** 系统提示 + 工具定义的粗估固定开销（token），本地估算用 */
export const CONTEXT_OVERHEAD_TOKENS = 1800;

/**
 * 粗估文本 token：CJK 约 1 字 0.75 token，其余约 4 字符 1 token。
 * API 未回 usage 时的本地兜底，允许误差，量级正确即可。
 */
export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 0.75 + other / 4);
}

/** 历史轮次的本地 token 估算（含固定系统/工具开销） */
export function estimateHistoryTokens(turns: ChatTurn[]): number {
  let total = CONTEXT_OVERHEAD_TOKENS;
  for (const turn of turns) {
    total += estimateTokens(turn.content) + 4;
  }
  return total;
}

function truncate(text: string, limit: number): string {
  const clean = text.trim().replace(/\s+/g, " ");
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

export interface CompressOptions {
  /** 当前任务清单（label + done） */
  tasks: Array<{ label: string; done: boolean }>;
  /** 会话中读写过的文件路径 */
  touchedFiles: string[];
  /** 用户上传过的文件名 */
  uploads: string[];
  /** 压缩模式 / 超限（含已有摘要卡后的持续折叠） */
  force: boolean;
  /** 上下文用量超过阈值 */
  overThreshold: boolean;
  /** 用户指定的压缩焦点：非空时摘要正文后注明，此后任务围绕该方向推进 */
  focus?: string;
}

export interface CompressResult {
  turns: ChatTurn[];
  compressed: boolean;
  /** 摘要全文（压缩卡展开展示；未压缩时为空） */
  summary: string;
  /** 折叠掉的更早 user/assistant 条数 */
  compactedCount: number;
}

/**
 * 滚动摘要 + 超限双保险：手动触发或上下文用量超阈值时，把旧轮次折叠成
 * 「目标 / 用户要求 / 任务进度 / 变更文件」摘要，只保留最近几条原文；
 * 短会话或未触发时原样返回。摘要以 system 轮注入，避免与真实用户消息混淆。
 */
export function compressHistory(history: ChatTurn[], opts: CompressOptions): CompressResult {
  if (history.length <= KEEP_RECENT_TURNS || (!opts.force && !opts.overThreshold)) {
    return { turns: history, compressed: false, summary: "", compactedCount: 0 };
  }
  const older = history.slice(0, history.length - KEEP_RECENT_TURNS);
  const recent = history.slice(history.length - KEEP_RECENT_TURNS);

  const lines: string[] = [
    "【会话摘要 · 上下文已压缩】下面是本会话更早对话的整理，之后附最近几轮对话原文。",
  ];
  const firstUser = older.find((item) => item.role === "user");
  if (firstUser) {
    lines.push("", "目标：", truncate(firstUser.content, 280));
  }
  const olderRequests = older
    .filter((item) => item.role === "user" && item !== firstUser)
    .slice(-10);
  if (olderRequests.length) {
    lines.push("", "用户此前的要求：");
    for (const item of olderRequests) {
      lines.push(`- ${truncate(item.content, DIGEST_LINE_LIMIT)}`);
    }
  }
  const olderAssistants = older.filter((item) => item.role === "assistant").slice(-3);
  if (olderAssistants.length) {
    lines.push("", "此前结论摘录：");
    for (const item of olderAssistants) {
      lines.push(`- ${truncate(item.content, DIGEST_LINE_LIMIT)}`);
    }
  }
  if (opts.tasks.length) {
    lines.push("", "任务进度：");
    for (const task of opts.tasks) {
      lines.push(`- [${task.done ? "x" : " "}] ${task.label}`);
    }
  }
  if (opts.touchedFiles.length) {
    lines.push("", "会话中读写的文件：");
    for (const file of opts.touchedFiles.slice(0, 16)) {
      lines.push(`- ${file}`);
    }
  }
  if (opts.uploads.length) {
    lines.push("", "用户上传的文件：");
    for (const upload of opts.uploads) {
      lines.push(`- ${upload}`);
    }
  }
  // 焦点段放在结尾标记之前，保证「摘要结束」仍是整段摘要的终点
  const focus = opts.focus?.trim();
  if (focus) {
    lines.push("", `[压缩焦点] ${focus}`, "此后任务重点围绕该方向推进，相关上下文优先保留。");
  }
  lines.push("", "（摘要结束，以下为最近对话原文）");

  const summary = lines.join("\n");
  // system 轮：模型侧是上下文压缩说明，不是用户发言
  return {
    turns: [{ role: "system", content: summary }, ...recent],
    compressed: true,
    summary,
    compactedCount: older.length,
  };
}
