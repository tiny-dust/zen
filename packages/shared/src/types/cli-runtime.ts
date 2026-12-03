/** 可作为会话底座的外部 CLI（本机已安装才能选中） */
export type CliRuntimeId =
  | "claude"
  | "codex"
  | "cursor"
  | "pi"
  | "opencode"
  | "gemini"
  | "kimi"
  | "codebuddy"
  | "omp";

export const CLI_RUNTIME_IDS: readonly CliRuntimeId[] = [
  "claude",
  "codex",
  "cursor",
  "pi",
  "opencode",
  "gemini",
  "kimi",
  "codebuddy",
  "omp",
];

export function isCliRuntimeId(value: unknown): value is CliRuntimeId {
  return typeof value === "string" && (CLI_RUNTIME_IDS as readonly string[]).includes(value);
}

/**
 * 支持用厂商会话 ID 原生续聊的底座：claude（--resume）与 codex（exec resume）。
 * 其余 CLI 仍可作为底座，但每条消息都是新会话，不写绑定。
 */
export const CLI_RESUMABLE_RUNTIME_IDS: readonly CliRuntimeId[] = ["claude", "codex"];

export function isResumableCliRuntime(value: unknown): value is CliRuntimeId {
  return typeof value === "string" && (CLI_RESUMABLE_RUNTIME_IDS as readonly string[]).includes(value);
}
