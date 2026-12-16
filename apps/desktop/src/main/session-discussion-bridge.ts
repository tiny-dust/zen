import type { DiscussionAgentBridge, DiscussionAgentOutcome } from "@vela/agent-core";
import type { Discussion, ExpertProfile, PhaseModelRef } from "@vela/shared";

import { discussions } from "./discussion-service";
import { loadSessionTeams } from "./session-team-store";

function outcome(final: Discussion): DiscussionAgentOutcome {
  const conclusion = final.conclusion;
  return {
    topic: final.topic, status: final.status, rounds: final.rounds, completedRounds: final.completedRounds,
    members: final.members.map((member) => member.name),
    conclusion: conclusion ? { consensus: conclusion.consensus, disagreements: conclusion.disagreements,
      actions: conclusion.actions, openQuestions: conclusion.openQuestions } : null,
    absent: conclusion?.participation.absent.map((item) => ({ memberName: item.memberName, reason: item.reason })) ?? [],
    ...(final.error ? { error: final.error } : {}),
  };
}

/** 每个 run 拥有自己的讨论集合；取消不影响其他会话或用户单独发起的讨论。 */
export function createSessionDiscussionBridge(sessionId: string, runModel?: PhaseModelRef): DiscussionAgentBridge {
  const owned = new Set<string>();
  let generation = 0;
  return {
    start: async (input) => {
      const attempt = generation;
      const team = input.teamId ? (await loadSessionTeams(sessionId)).find((item) => item.id === input.teamId) : undefined;
      if (input.teamId && !team) throw new Error("团队不属于当前会话或已不存在");
      const memberIds = team ? team.members.map((member) => member.id) : input.memberIds.map((item) => item.trim()).filter(Boolean);
      const sessionExperts: ExpertProfile[] = team?.members.map((member) => ({
        id: member.id, name: member.name, scope: member.role, instructions: member.role,
        model: member.model ?? null, enabled: true,
      })) ?? [];
      const created = await discussions.createDiscussion({ sessionId, topic: input.topic, memberIds,
        hostId: input.hostId?.trim() || memberIds[0]!, ...(input.rounds ? { rounds: input.rounds } : {}),
      }, sessionExperts, runModel);
      owned.add(created.id);
      if (attempt !== generation) {
        await discussions.cancelDiscussion(created.id);
        owned.delete(created.id);
        throw new Error("会话已停止，迟到创建的讨论已取消");
      }
      return { id: created.id };
    },
    status: async (id) => {
      if (!owned.has(id)) throw new Error("讨论不属于本次运行");
      const current = discussions.getDiscussion(id);
      if (!current || current.sessionId !== sessionId) throw new Error("讨论不存在或不属于当前会话");
      const done = !["running", "summarizing"].includes(current.status);
      return { done, status: current.status, ...(done ? { outcome: outcome(current) } : {}) };
    },
    cancel: async (id) => {
      if (!owned.has(id)) throw new Error("讨论不属于本次运行");
      await discussions.cancelDiscussion(id);
      owned.delete(id);
    },
    endRun: async () => {
      generation++;
      await Promise.all([...owned].map(async (id) => {
        await discussions.cancelDiscussion(id);
        owned.delete(id);
      }));
    },
  };
}
