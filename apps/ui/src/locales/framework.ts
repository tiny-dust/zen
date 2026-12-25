import { FRAMEWORK_LABELS, type AgentFrameworkId } from "@vela/shared";

/** Narrow controls keep the execution location visible even when the model name is truncated. */
export function frameworkLabel(id: AgentFrameworkId, t: (key: string) => string, format: "full" | "short" | "mode" = "full") {
  if (id !== "deepseek-superagent-local" && id !== "deepseek-superagent") {
    return FRAMEWORK_LABELS[id] ?? t("framework.unknown");
  }
  const mode = t(id === "deepseek-superagent-local" ? "framework.localLabel" : "framework.remoteLabel");
  if (format === "mode") return mode;
  return format === "short" ? `${mode} · Super-agent` : `DeepSeek Super-agent · ${mode}`;
}
