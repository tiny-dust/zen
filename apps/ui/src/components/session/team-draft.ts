import { TEAM_MAX_MEMBERS, TEAM_MIN_MEMBERS } from "@vela/shared";

import type { ExpertTeam } from "@vela/shared";

/** 团队编辑草稿：与 ExpertTeam 同构，但保留空串便于表单回填 */
export interface TeamDraft {
  id: string;
  name: string;
  description: string;
  memberIds: string[];
  instructions: string;
  createdAt: number;
}

export type TeamDraftError = "" | "name" | "membersDuplicate" | "membersTooFew" | "membersTooMany";

export function emptyTeamDraft(): TeamDraft {
  return { id: "", name: "", description: "", memberIds: [], instructions: "", createdAt: 0 };
}

/** 编辑已有团队：原样回填（重复成员也保留，交由校验提示，不静默丢弃用户数据） */
export function teamDraftOf(team: ExpertTeam): TeamDraft {
  return {
    id: team.id,
    name: team.name,
    description: team.description ?? "",
    memberIds: [...team.memberIds],
    instructions: team.instructions ?? "",
    createdAt: team.createdAt,
  };
}

/** 草稿转落库条目：去空白、空串转 undefined；时间戳与 id 由调用方补齐 */
export function teamDraftToTeam(draft: TeamDraft, id: string, now: number): ExpertTeam {
  return {
    id,
    name: draft.name.trim(),
    description: draft.description.trim() || undefined,
    memberIds: [...draft.memberIds],
    instructions: draft.instructions.trim() || undefined,
    createdAt: draft.createdAt || now,
    updatedAt: now,
  };
}

/** 校验顺序：名称 → 成员重复 → 人数，保证报错指向真正的第一个问题 */
export function validateTeamDraft(draft: TeamDraft): TeamDraftError {
  if (!draft.name.trim()) {
    return "name";
  }
  if (new Set(draft.memberIds).size !== draft.memberIds.length) {
    return "membersDuplicate";
  }
  if (draft.memberIds.length < TEAM_MIN_MEMBERS) {
    return "membersTooFew";
  }
  if (draft.memberIds.length > TEAM_MAX_MEMBERS) {
    return "membersTooMany";
  }
  return "";
}
