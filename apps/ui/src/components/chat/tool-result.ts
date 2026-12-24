import type { ToolPart } from "./tool-part";

import { isMcpAppOutput, isMcpToolName } from "@vela/shared";

import { i18n } from "@/locales";

export interface FileChangeEntry {
  kind: string;
  path: string;
  diff?: string;
}

export type ToolResult =
  | { kind: "terminal"; text: string; exitCode?: number; durationMs?: number; error?: string }
  | { kind: "code"; text: string; note?: string; path?: string }
  | { kind: "diff"; before: string; after: string; path?: string }
  | { kind: "changes"; changes: FileChangeEntry[] }
  | { kind: "replacement"; before: string; after: string; replacements: number; path?: string }
  | { kind: "text"; text: string }
  /** MCP Apps（SEP-1865）：MCP 工具结果携带的交互式 HTML 资源（沙箱 iframe 渲染） */
  | { kind: "app"; html: string; text: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function outputText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  const output = record(value);
  if (typeof output?.content === "string") return output.content;
  if (typeof output?.output === "string") return output.output;
  if (value == null) return undefined;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function executionText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  const output = record(value);
  if (typeof output?.output === "string") return output.output;
  if (typeof output?.aggregatedOutput === "string") return output.aggregatedOutput;
  if (typeof output?.message === "string") return output.message;
  return undefined;
}

/** 工具入参里的目标文件路径（readFile/writeFile/editFile 的 args.path），供语法高亮按扩展名取语言 */
function argPath(args: unknown): string | undefined {
  const path = record(args)?.path;
  return typeof path === "string" && path.trim() ? path : undefined;
}

function isOutputSummary(summary: string | undefined, text: string | undefined): boolean {
  if (!summary || !text) return false;
  return summary === text || (summary.endsWith("…") && text.startsWith(summary.slice(0, -1)));
}

/** Older terminal records marked the tool invocation successful even for a nonzero exit. */
export function toolResultState(part: ToolPart): ToolPart["state"] {
  const output = record(part.output);
  // 浏览器 IPC 失败也会正常 resolve，旧历史的外层状态可能仍是 ok。
  if (part.state === "ok" && (part.toolName === "browserOpen" || part.toolName === "browserScreenshot")) {
    if (output?.cancelled === true) return "cancelled";
    if (output?.ok === false) return "error";
  }
  if ((part.toolName === "runTerminal" || part.toolName === "commandExecution") && part.state === "ok") {
    if (output?.status === "declined") return "denied";
    if (output?.ok === false || (typeof output?.exitCode === "number" && output.exitCode !== 0)) {
      return "error";
    }
  }
  if (part.toolName === "fileChange" && part.state === "ok" && output?.status === "declined") {
    return "denied";
  }
  return part.state;
}

/** Only execution results belong in the timeline; arguments are not a result fallback. */
export function toolResult(part: ToolPart): ToolResult | null {
  const output = record(part.output);
  const state = toolResultState(part);
  const failed = ["error", "denied", "cancelled", "interrupted"].includes(state);
  const error = failed ? part.error || (typeof output?.error === "string" ? output.error : part.summary) : undefined;
  if (part.toolName === "runTerminal" || part.toolName === "commandExecution") {
    const text = executionText(part.output);
    const exitCode = typeof output?.exitCode === "number" && Number.isFinite(output.exitCode)
      ? output.exitCode : undefined;
    const durationMs = typeof output?.durationMs === "number" && Number.isFinite(output.durationMs)
      ? output.durationMs : undefined;
    if (text === undefined && !error && state !== "ok") return null;
    return {
      kind: "terminal",
      text: text === "(no output)" ? "" : text ?? "",
      exitCode,
      durationMs,
      error: isOutputSummary(error, text) ? undefined : error,
    };
  }
  if (part.toolName === "fileChange" && state === "ok" && Array.isArray(output?.changes)) {
    const changes: FileChangeEntry[] = output.changes
      .map((item) => record(item))
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item.path === "string"))
      .map((item) => ({
        kind: typeof item.kind === "string" ? item.kind : "update",
        path: item.path as string,
        diff: typeof item.diff === "string" ? item.diff : undefined,
      }));
    if (changes.length > 0) {
      return { kind: "changes", changes };
    }
  }
  if (failed) {
    const text = executionText(part.output);
    const reason = isOutputSummary(error, text) ? undefined : error;
    return { kind: "text", text: [reason, text].filter(Boolean).join("\n\n") || i18n.global.t("chat.tool.incomplete") };
  }
  // MCP Apps：MCP 工具结果带 HTML 资源 → 沙箱 iframe 交互视图（其余文本走通用分支）
  if (state === "ok" && isMcpToolName(part.toolName) && isMcpAppOutput(part.output)) {
    return { kind: "app", html: part.output.html, text: part.output.output ?? "" };
  }
  if (part.toolName === "readFile" && (typeof part.output === "string" || typeof output?.content === "string")) {
    return { kind: "code", text: outputText(part.output) ?? "", path: argPath(part.args) };
  }
  if (state === "ok" && (part.toolName === "writeFile" || part.toolName === "editFile")) {
    if ((typeof output?.before === "string" || output?.before === null) && typeof output?.after === "string") {
      return { kind: "diff", before: output.before ?? "", after: output.after, path: argPath(part.args) };
    }
    // Historical edits only retained replacement text, not file snapshots or line positions.
    const args = record(part.args);
    if (part.toolName === "editFile" && typeof output?.replacements === "number" && output.replacements > 0
      && typeof args?.oldString === "string" && typeof args?.newString === "string") {
      return { kind: "replacement", before: args.oldString, after: args.newString, replacements: output.replacements, path: argPath(part.args) };
    }
    if (part.toolName === "writeFile" && (typeof part.output === "string" || typeof output?.content === "string")) {
      return { kind: "code", text: outputText(part.output) ?? "", note: i18n.global.t("chat.tool.writtenContentNote"), path: argPath(part.args) };
    }
  }
  const text = outputText(part.output) ?? (state === "ok" ? part.summary : undefined);
  return text !== undefined ? { kind: "text", text } : null;
}

export function codeLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
}
