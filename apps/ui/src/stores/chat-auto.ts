import { isLocalFrameworkId, type AgentStreamEvent, type ChatMessage, type PhaseModelRef, type PlanRouteDecision } from "@vela/shared";
import { routeAgent, type AgentRoutingDecision, type AgentRoutingRequest } from "@/lib/agent-routing";
import { useModelsStore } from "./models";

export type AutoRoute = AgentRoutingDecision & {
  planModelId?: string;
  planner?: "pending" | PlanRouteDecision["planner"];
};

export function readAutoRoute(value: unknown): AutoRoute | undefined {
  if (!value || typeof value !== "object") return;
  const row = value as Partial<AutoRoute>;
  if (!isLocalFrameworkId(row.framework) || typeof row.providerId !== "string" ||
      typeof row.modelId !== "string" || typeof row.collaborationEnabled !== "boolean" ||
      typeof row.reason !== "string" || !Array.isArray(row.rules) ||
      !row.rules.every(rule => typeof rule === "string") ||
      (row.planModelId != null && typeof row.planModelId !== "string")) return;
  return row as AutoRoute;
}

// Only the immediately preceding user turn can supply continuation state. A manual
// run between two Auto runs must break the link to the old framework checkpoint.
export function lastAutoRoute(messages: ChatMessage[]) {
  for (let i = messages.length - 1; i >= 0; --i) {
    const message = messages[i]!;
    if (message.role === "user") {
      const route = readAutoRoute(message.meta?.autoRoute);
      // A failed or cancelled Plan never established an execution checkpoint.
      return route?.planner === "pending" ? undefined : route;
    }
  }
}

type ActRoute = NonNullable<Extract<AgentStreamEvent, { type: "phase_start" }>["autoRoute"]>;

/** Use the original user id, including when a newer message is waiting in the queue. */
export function applyPlanRoute(messages: ChatMessage[], decision: ActRoute) {
  const message = messages.find(item => item.role === "user" && item.id === decision.messageId);
  const route = readAutoRoute(message?.meta?.autoRoute);
  if (!message || route?.planner !== "pending") return;
  const { framework, collaborationEnabled, planner } = decision;
  const meta = { ...message.meta, autoRoute: { ...route, framework, collaborationEnabled, planner } };
  message.meta = framework === "vela" ? meta : { ...meta, framework };
}

interface AutoRequest extends AgentRoutingRequest {
  selection: PhaseModelRef;
  planning: boolean;
  approving: boolean;
  plan?: PhaseModelRef | null;
  act?: PhaseModelRef | null;
}

export function chooseChatRoute(request: AutoRequest): AutoRoute | null {
  const models = useModelsStore();
  const { selection, planning, approving, plan, act } = request;
  const pinned = planning ? plan : act;
  const providerId = pinned?.providerId || selection.providerId;
  const provider = models.providers.find(item => item.id === providerId);
  if (!provider || provider.enabled === false) return null;

  // Stay on the selected provider, preserving the user's model as a tie-breaker.
  const candidates = models.routingCandidates
    .filter(item => item.providerId === providerId && (!pinned || item.modelId === pinned.modelId))
    .map(item => ({ ...item, nativeOnly: provider.authMode === "chatgpt-oauth" }))
    .sort((a, b) => Number(b.modelId === selection.modelId) - Number(a.modelId === selection.modelId));
  const route = routeAgent(candidates, {
    ...request,
    preferReasoning: planning,
    requireNative: request.requireNative || planning || approving || (!plan && !!act),
  });
  if (!route) return null;

  // The desktop runner starts a separate read-only Plan phase only for a
  // distinct configured planner. Check both phases before consuming the draft.
  if (plan && !planning && !approving && route.reason !== "continue" &&
      (plan.providerId !== route.providerId || plan.modelId !== route.modelId)) {
    const planner = models.findEnabledModel(plan.providerId, plan.modelId)?.model;
    if (!planner?.capabilities?.toolCall || (request.hasImages && !planner.capabilities.vision)) return null;
    return { ...route, planModelId: plan.modelId, planner: "pending" };
  }
  return route;
}
