/**
 * 专家团队：具名成员集合，成员引用 ExpertProfile.id。
 * 团队只影响主 Agent 的派活方式（仍走 spawnAgent），不是独立执行引擎：
 * 不扩大权限、不建独立 worktree、不改变并发上限与审批归属。
 */
export interface ExpertTeam {
  id: string;
  name: string;
  description?: string;
  /** 成员专家 id，2–6 人，去重；存盘时校验专家存在，读取时过滤失效引用 */
  memberIds: string[];
  /** 团队级补充说明（分工偏好、顺序约定等），追加在成员清单之后 */
  instructions?: string;
  createdAt: number;
  updatedAt: number;
}

/** 团队聚合状态（仅类型：由运行时按成员 Agent 状态计算，不落库） */
export type ExpertTeamStatus = "idle" | "running" | "partial_failed" | "completed" | "cancelled";

/** 成员人数约束：与 team-store 校验、提示词注入保持一致 */
export const TEAM_MIN_MEMBERS = 2;
export const TEAM_MAX_MEMBERS = 6;
