import { toolDisplay, toolStateLabel } from "@/components/chat/tool-part";
import { toolResultState } from "@/components/chat/tool-result";
import { getMessageQuestions } from "@vela/shared";

import type { ToolPart } from "@/components/chat/tool-part";
import type { ChatMessage, ChatMessagePart, ToolCallMessageMeta, ToolCallState } from "@vela/shared";

export type MessageDisplayPart =
  | (Exclude<ChatMessagePart, { type: "tool" }> & { key: string; index: number })
  | { type: "tools"; key: string; index: number; tools: ToolPart[] };

export type TimelineItem =
  | { type: "message"; key: string; message: ChatMessage; beforeTools?: ToolPart[]; afterTools?: ToolPart[] }
  | { type: "tools"; key: string; tools: ToolPart[] };

/** 正文或下一轮思考是分组边界，不改动消息本身和原始时间顺序。 */
export function groupMessageParts(parts: ChatMessagePart[]): MessageDisplayPart[] {
  const groups: MessageDisplayPart[] = [];
  parts.forEach((part, index) => {
    if (part.type !== "tool") {
      groups.push({ ...part, index, key: `${part.type}-${index}` });
      return;
    }
    const previous = groups.at(-1);
    if (previous?.type === "tools") {
      previous.tools.push(part);
    } else {
      groups.push({ type: "tools", index, key: `tools-${part.toolCallId}`, tools: [part] });
    }
  });
  return groups;
}

export function legacyToolPart(meta: ToolCallMessageMeta, id: string, content = ""): ToolPart {
  const state = meta.state ?? (meta.ok ? "ok" : "error");
  const failed = ["error", "denied", "cancelled", "interrupted"].includes(state);
  return {
    type: "tool",
    toolCallId: id,
    toolName: meta.toolName,
    state,
    args: meta.args,
    summary: meta.summary || content,
    error: failed ? meta.summary || content : undefined,
    output: meta.output,
    message: meta.message,
    percent: meta.percent,
  };
}

/** 旧版独立工具消息也按连续段汇总，用户消息和通知不会被跨过。 */
export function groupTimelineMessages(messages: ChatMessage[]): TimelineItem[] {
  const groups: TimelineItem[] = [];
  for (const message of messages) {
    // 先按 role 短路：避免读取 user/assistant 消息的 meta（流式期间 meta 会变，
    // 读取会让分组结果在每次 delta 后全量重算）
    if (message.role !== "tool") {
      groups.push({ type: "message", key: message.id, message });
      continue;
    }
    const meta = message.meta as Partial<ToolCallMessageMeta> | undefined;
    // 压缩摘要卡是渲染层自建的独立卡片，保持单卡渲染（一级折叠），不并入工具组
    if (typeof meta?.toolName !== "string" || meta.toolName === "contextCompact") {
      groups.push({ type: "message", key: message.id, message });
      continue;
    }
    const part = legacyToolPart(
      { ...meta, toolName: meta.toolName, ok: meta.ok !== false },
      message.toolCallId || message.id,
      message.content,
    );
    const previous = groups.at(-1);
    if (previous?.type === "tools") {
      previous.tools.push(part);
    } else {
      groups.push({ type: "tools", key: message.id, tools: [part] });
    }
  }
  return groups;
}

const STATE_ORDER: ToolCallState[] = [
  "awaiting-approval", "running", "input-streaming", "error", "denied", "cancelled", "interrupted", "ok",
];

export function summarizeTools(tools: ToolPart[]) {
  const actions = new Map<string, number>();
  const states = new Map<ToolCallState, number>();
  for (const tool of tools) {
    const label = toolDisplay(tool.toolName, tool.args).label;
    actions.set(label, (actions.get(label) ?? 0) + 1);
    const state = toolResultState(tool);
    states.set(state, (states.get(state) ?? 0) + 1);
  }
  return {
    label: [...actions].map(([label, count]) => `${label} ${count}`).join(" · "),
    active: tools.some((tool) => tool.state === "running" || tool.state === "input-streaming"),
    states: STATE_ORDER.filter((state) => states.has(state)).map((state) => ({
      state,
      label: `${toolStateLabel(state)} ${states.get(state)}`,
    })),
  };
}

/** 旧会话的独立工具行并入相邻回复。系统通知、用户消息和压缩摘要都是边界。 */
export function replyTimeline(messages: ChatMessage[]): TimelineItem[] {
  const groups = groupTimelineMessages(messages);
  const result: TimelineItem[] = [];
  for (const [index, item] of groups.entries()) {
    if (item.type === "tools") {
      const next = groups[index + 1];
      const previous = result.at(-1);
      if (next?.type === "message" && next.message.role === "assistant") {
        next.beforeTools = item.tools;
        continue;
      }
      if (previous?.type === "message" && previous.message.role === "assistant") {
        previous.afterTools = item.tools;
        continue;
      }
    }
    if (item.type === "message" && item.message.role === "tool" && item.message.meta?.toolName !== "contextCompact") continue;
    result.push(item);
  }
  return result;
}

type ReplyBlock =
  | { type: "text"; key: string; text: string; streaming: boolean }
  | { type: "delegates"; key: string; tools: ToolPart[] }
  | { type: "question"; key: string; question: string; answer?: string; agentName?: string };

function textField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object") return;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" && field.trim() ? field : undefined;
}

/** 仅生成展示顺序，保留运行数据与原始工具引用，展开时仍能读取最新进度。 */
export function replySections(message?: ChatMessage, before: ToolPart[] = [], after: ToolPart[] = []) {
  const activity: Exclude<ChatMessagePart, { type: "text" }>[] = [];
  const body: ReplyBlock[] = [];
  const parts = message?.parts ?? [];
  const questions = message ? getMessageQuestions(message) : [];
  const recorded = new Set(questions.filter(q => !q.agentName).map(q => q.toolCallId));
  const ids = new Set(parts.flatMap(p => p.type === "tool" ? [p.toolCallId] : []));
  function collect(part: ChatMessagePart, index: number) {
    if (part.type === "text") {
      if (part.text) body.push({ type: "text", key: 'text-' + index, text: part.text, streaming: index === parts.length - 1 && !after.length && !part.done });
    } else if (part.type === "tool" && part.toolName === "spawnAgent") {
      const previous = body.at(-1);
      if (previous?.type === "delegates") previous.tools.push(part);
      else body.push({ type: "delegates", key: 'delegate-' + part.toolCallId, tools: [part] });
    } else if (part.type === "tool" && part.toolName === "askUser") {
      if (recorded.has(part.toolCallId)) return;
      // 旧版只有工具的输入和返回值，不能把错误文本或参数当成用户回答。
      const question = textField(part.args, "question");
      const answer = textField(part.output, "answer");
      if (question) body.push({ type: "question", key: 'ask-' + part.toolCallId, question, answer });
      else activity.push(part);
    } else {
      activity.push(part);
    }
  }
  for (const tool of before) if (!ids.has(tool.toolCallId)) collect(tool, -1);
  if (message?.reasoning && !parts.some(part => part.type === "reasoning")) {
    activity.push({ type: "reasoning", text: message.reasoning, ms: message.reasoningMs });
  }
  let cursor = 0;
  for (let index = 0; index <= parts.length; index++) {
    while (cursor < questions.length && (questions[cursor]!.partIndex <= index || index === parts.length)) {
      const q = questions[cursor++]!;
      body.push({ type: "question", key: 'ask-' + q.askId, question: q.question, answer: q.answer, agentName: q.agentName });
    }
    const part = parts[index];
    if (part) collect(part, index);
  }
  if (message?.content && !body.some(item => item.type === "text")) {
    body.push({ type: "text", key: "legacy-text", text: message.content, streaming: !after.length });
  }
  for (const tool of after) if (!ids.has(tool.toolCallId)) collect(tool, parts.length);
  return { activity, body };
}
