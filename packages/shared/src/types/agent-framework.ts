/** Framework selection never grants a capability. The host validates the actual target per run. */
export const LOCAL_FRAMEWORKS = ["vela", "openai-agents", "deep-agents", "deepseek-superagent-local"] as const;
export type LocalFrameworkId = typeof LOCAL_FRAMEWORKS[number];
export const AGENT_FRAMEWORKS = [...LOCAL_FRAMEWORKS, "deepseek-superagent"] as const;
export type AgentFrameworkId = typeof AGENT_FRAMEWORKS[number];

export function isLocalFrameworkId(id: unknown): id is LocalFrameworkId {
  return LOCAL_FRAMEWORKS.some((value) => value === id);
}

/** Local adapters use Vela's provider, approval and checkpoint bridges. */
export function isLocalAgentFramework(id: unknown): id is Exclude<LocalFrameworkId, "vela"> {
  return id !== "vela" && isLocalFrameworkId(id);
}

export function isAgentFrameworkId(id: unknown): id is AgentFrameworkId {
  return isLocalFrameworkId(id) || id === "deepseek-superagent";
}

export const FRAMEWORK_LABELS: Record<AgentFrameworkId, string> = {
  vela: "Vela",
  "openai-agents": "OpenAI Agents SDK",
  "deep-agents": "Deep Agents",
  "deepseek-superagent-local": "DeepSeek Super-agent (Local)",
  // Keep the original wire ID so persisted remote sessions stay bound to their tickets.
  "deepseek-superagent": "DeepSeek Super-agent (Remote)",
};

/** The model may choose a local execution strategy, never credentials or permissions. */
export interface PlanRouteDecision {
  framework: LocalFrameworkId;
  collaborationEnabled: boolean;
  planner: "plan" | "fallback";
}

export interface SuperAgentConnection {
  available: boolean;
  reason?: string;
  repository?: string;
  service?: string;
  connectionId?: string;
}
