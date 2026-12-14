import { i18n } from "@/locales";

// Electron keeps the message when an IPC handler rejects, but drops custom error fields.
function detail(cause: unknown) {
  const text = cause instanceof Error ? cause.message : String(cause);
  return text.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "");
}

export function workspaceReadError(cause: unknown): "missing" | "denied" | "session" | undefined {
  const message = detail(cause);
  if (message === "WORKSPACE_DIRECTORY_MISSING") return "missing";
  if (message === "WORKSPACE_DIRECTORY_DENIED") return "denied";
  if (message === "WORKSPACE_SESSION_UNAVAILABLE" || message === "会话不属于工作区") return "session";
}

export function workspaceErrorMessage(cause: unknown): string {
  switch (workspaceReadError(cause)) {
    case "missing": return i18n.global.t("workspaceManagement.directoryMissing");
    case "denied": return i18n.global.t("workspaceManagement.directoryDenied");
    case "session": return i18n.global.t("workspaceManagement.sessionUnavailable");
    default: return detail(cause);
  }
}
