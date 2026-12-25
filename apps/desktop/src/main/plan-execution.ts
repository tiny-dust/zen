import type { AgentRunRequest, LocalFrameworkId, PlanRouteDecision } from "@vela/shared";
import type { PlanChoice } from "./plan-routing";

const targets = {
  V: "vela", T: "vela", O: "openai-agents", D: "deep-agents", S: "deepseek-superagent-local",
} as const satisfies Record<PlanChoice, LocalFrameworkId>;

/** Advertise only usable execution strategies. Neither the model response nor
 * display metadata can supply a provider, runtime, URL, tool grant or model ID. */
export function planExecutionPolicy(request: AgentRunRequest, canRunAdapters: boolean) {
  const constraint = request.planRouting;
  const saved = request.display?.meta?.autoRoute;
  if (!constraint || !request.display?.id || !saved || typeof saved !== "object" ||
      request.taskScope || request.background || request.runtimeCli ||
      (request.framework && request.framework !== "vela")) return;

  const marks = request.display.meta?.elementMarks;
  const choices: PlanChoice[] = constraint.team === true ? ["T"] : ["V"];
  if (constraint.team !== false && constraint.team !== true) choices.push("T");
  if (canRunAdapters && constraint.team !== true && !constraint.nativeOnly &&
      !request.attachments?.length && !(Array.isArray(marks) && marks.length)) {
    choices.push("O", "D", "S");
  }

  const local = "framework" in saved ? saved.framework : undefined;
  const fallback = request.collaborationEnabled && choices.includes("T")
    ? "T" : choices.find(key => key !== "T" && targets[key] === local) ?? choices[0]!;
  return {
    choices,
    saved,
    messageId: request.display.id,
    resolve(choice?: PlanChoice): PlanRouteDecision {
      const valid = choice && choices.includes(choice);
      const selected = valid ? choice : fallback;
      return {
        framework: targets[selected],
        collaborationEnabled: selected === "T",
        planner: valid ? "plan" : "fallback",
      };
    },
  };
}
