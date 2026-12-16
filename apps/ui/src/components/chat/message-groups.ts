import { toolDisplay, toolStateLabel } from "@/components/chat/tool-part";
import { toolResultState } from "@/components/chat/tool-result";
import { getMessageQuestions, getMessageRun } from "@vela/shared";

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
  const completed = new Map<string, number>();
  const states = new Map<ToolCallState, number>();
  for (const tool of tools) {
    const label = toolDisplay(tool.toolName, tool.args).label;
    actions.set(label, (actions.get(label) ?? 0) + 1);
    const state = toolResultState(tool);
    if (state === "ok") completed.set(label, (completed.get(label) ?? 0) + 1);
    states.set(state, (states.get(state) ?? 0) + 1);
  }
  return {
    label: [...actions].map(([label, count]) => `${label} ${count}`).join(" · "),
    completed: [...completed],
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

type QuestionItem = { key: string; askId?: string; question: string; answer?: string; agentName?: string };
export interface ReplyStage {
  type: "stage";
  key: string;
  parts: Exclude<ChatMessagePart, { type: "text" }>[];
  previousPlan?: ToolPart;
}
type ReplyBlock =
  | { type: "text"; key: string; text: string; streaming: boolean }
  | { type: "delegates"; key: string; tools: ToolPart[] }
  | { type: "questions"; key: string; items: QuestionItem[] };

function textField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object") return;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" && field.trim() ? field : undefined;
}

/** 旧记录没有完整回合信息，只收起明确的进度开场句。 */
function isProgressNote(text: string) {
  const line = text.trim();
  if (line.length > 160 || /[\n\r`*#|[\]？?]/.test(line)) return false;
  return /^(?:我(?:先|再|现在|接下来|将|会)|接下来(?:我|先|将|会)|正在(?:检查|查找|搜索|读取|运行|执行|验证)|(?:i[’']ll|i will|let me|i[’']m (?:checking|reading|running|searching))\s)/i.test(line);
}

/** 仅生成展示顺序，保留运行数据与原始工具引用，展开时仍能读取最新进度。 */
export function replySections(message?: ChatMessage, before: ToolPart[] = [], after: ToolPart[] = []) {
  const activity: ChatMessagePart[] = [];
  const calls: ToolPart[] = [];
  const timeline: (ReplyBlock | ReplyStage)[] = [];
  const notes = new Set<string>();
  const parts = message?.parts ?? [];
  const questions = message ? getMessageQuestions(message) : [];
  const recorded = new Set(questions.filter(q => !q.agentName).map(q => q.toolCallId));
  const answers = new Map<string, string>();
  const ids = new Set(parts.flatMap(p => p.type === "tool" ? [p.toolCallId] : []));
  // 部分旧记录已有问询事件，但只在成功的工具结果里保存了答复。
  if (recorded.size) {
    for (const part of [...before, ...parts, ...after]) {
      if (part.type !== "tool" || part.toolName !== "askUser" || part.state !== "ok") continue;
      const answer = textField(part.output, "answer");
      if (answer) answers.set(part.toolCallId, answer);
    }
  }
  function addQuestion(item: QuestionItem) {
    const previous = timeline.at(-1);
    if (previous?.type === "questions") previous.items.push(item);
    else timeline.push({ type: "questions", key: item.key, items: [item] });
  }
  let previousPlan: ToolPart | undefined;
  let splitOnNextTool = false;
  function addActivity(part: ReplyStage["parts"][number], index: number) {
    activity.push(part);
    const previous = timeline.at(-1);
    // 清单之后的思考收在原阶段，避免在派发前和最终答复前多一行孤立的“思考过程”。
    if (previous?.type === "stage" && !(splitOnNextTool && part.type === "tool")) {
      previous.parts.push(part);
    } else {
      splitOnNextTool = false;
      timeline.push({ type: "stage", key: part.type === "tool" ? "tool-" + part.toolCallId : "thought-" + index, parts: [part], previousPlan });
    }
    if (part.type === "tool" && part.toolName === "updateTasks" && part.state === "ok") {
      previousPlan = part;
      splitOnNextTool = true;
    }
  }
  const last = parts.at(-1);
  const run = message && getMessageRun(message);
  const durationMs = run?.startedAt != null && run.endedAt != null && Number.isFinite(run.startedAt)
    && Number.isFinite(run.endedAt) && run.endedAt >= run.startedAt ? run.endedAt - run.startedAt : undefined;
  const hasFinalAnswer = run?.reason === "stop" && last?.type === "text" && last.text.trim();
  // 完整回合里，最后一组操作之后的连续正文属于最终回复。旧记录缺少时间信息时保守识别。
  let boundary = hasFinalAnswer ? parts.length - 1 : -1;
  while (boundary >= 0 && parts[boundary]?.type === "text") boundary--;
  function collect(part: ChatMessagePart, index: number) {
    if (part.type === "tool") calls.push(part);
    if (part.type === "text") {
      if (!part.text) return;
      const next = parts[index + 1];
      const key = "text-" + index;
      if (index < boundary && (durationMs != null || (
        next?.type === "tool" && next.toolName !== "spawnAgent" && next.toolName !== "askUser"
        && toolResultState(next) === "ok" && isProgressNote(part.text)
      ))) {
        notes.add(key);
        activity.push(part);
      }
      timeline.push({ type: "text", key, text: part.text, streaming: index === parts.length - 1 && !after.length && !part.done });
    } else if (part.type === "tool" && part.toolName === "spawnAgent") {
      const previous = timeline.at(-1);
      if (previous?.type === "delegates") previous.tools.push(part);
      else timeline.push({ type: "delegates", key: 'delegate-' + part.toolCallId, tools: [part] });
    } else if (part.type === "tool" && part.toolName === "askUser") {
      if (recorded.has(part.toolCallId)) return;
      // 旧版只有工具的输入和返回值，不能把错误文本或参数当成用户回答。
      const question = textField(part.args, "question");
      const answer = part.state === "ok" ? textField(part.output, "answer") : undefined;
      if (question) addQuestion({ key: 'ask-tool-' + part.toolCallId, question, answer });
      else addActivity(part, index);
    } else {
      addActivity(part, index);
    }
  }
  for (const tool of before) if (!ids.has(tool.toolCallId)) collect(tool, -1);
  if (message?.reasoning && !parts.some(part => part.type === "reasoning")) {
    addActivity({ type: "reasoning", text: message.reasoning, ms: message.reasoningMs }, -1);
  }
  let cursor = 0;
  for (let index = 0; index <= parts.length; index++) {
    while (cursor < questions.length && (questions[cursor]!.partIndex <= index || index === parts.length)) {
      const q = questions[cursor++]!;
      const answer = q.answer ?? (q.agentName ? undefined : answers.get(q.toolCallId));
      addQuestion({ key: 'ask-' + q.askId, askId: q.askId, question: q.question, answer, agentName: q.agentName });
    }
    const part = parts[index];
    if (part) collect(part, index);
  }
  if (message?.content && !timeline.some(item => item.type === "text")) {
    timeline.push({ type: "text", key: "legacy-text", text: message.content, streaming: !after.length });
  }
  for (const tool of after) if (!ids.has(tool.toolCallId)) collect(tool, parts.length);
  const body = timeline.filter((item): item is ReplyBlock => item.type !== "stage" && !notes.has(item.key));
  return { activity, body, calls, timeline, durationMs };
}
