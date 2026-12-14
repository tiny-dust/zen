/**
 * 多 Agent 群聊（讨论）：成员来自已启用专家，只讨论、不执行工具。
 * 发言与结论独立落库（session_discussions / discussion_posts），
 * 不写入 session_model_messages，因此不进主会话上下文，也不产生任何审批。
 */

/** 讨论状态机：running → summarizing → completed / summarized_early / summary_failed；
 *  任意进行中状态可 → cancelled；整轮无人成功 → failed；进程重启遗留 → interrupted */
export type DiscussionStatus =
  | "running"
  | "summarizing"
  | "completed"
  | "summarized_early"
  | "summary_failed"
  | "failed"
  | "cancelled"
  | "interrupted";

/** 成员人数（含主持人） */
export const DISCUSSION_MIN_MEMBERS = 2;
export const DISCUSSION_MAX_MEMBERS = 5;
/** 轮次为讨论上限；默认最多5轮，达成明确共识后可提前结束。 */
export const DISCUSSION_MIN_ROUNDS = 1;
export const DISCUSSION_MAX_ROUNDS = 5;
export const DISCUSSION_DEFAULT_ROUNDS = 5;
/** 单条发言的目标长度（字）：提示词按它约束，超出截断并标 truncated */
export const DISCUSSION_POST_MAX_CHARS = 1200;
/** 议题长度上限（字） */
export const DISCUSSION_TOPIC_MAX_CHARS = 2000;
/** 状态变更事件通道：payload 为精简摘要（不含发言正文） */
export const DISCUSSION_UPDATED_CHANNEL = "discussion_updated";

/** 讨论成员（专家快照：专家改名/删除后历史讨论仍按当时的名字展示） */
export interface DiscussionMember {
  /** ExpertProfile.id */
  id: string;
  name: string;
  /** 专家适用范围（角色说明），可为空 */
  role?: string;
  /** 讨论时使用的专家模型快照；未设置则继承当前默认模型。 */
  model?: { providerId: string; modelId: string } | null;
}

export interface DiscussionRoundSummary {
  round: number;
  summary: string;
  createdAt: number;
  /** 仅结构化、无未决分歧的阶段判断允许提前收敛；旧记录缺省false。 */
  consensusReached?: boolean;
  consensus?: string[];
}

export interface DiscussionMemberState {
  memberId: string;
  status: "thinking" | "done" | "exchanging" | "failed" | "waiting";
  round: number;
  error?: string;
}

/** 单条发言：每轮每成员一条；失败也留痕，便于回看谁缺席 */
export interface DiscussionPost {
  id: string;
  round: number;
  memberId: string;
  memberName: string;
  status: "ok" | "failed";
  text: string;
  /** failed 时的错误摘要（截断后） */
  error?: string;
  /** 超出 DISCUSSION_POST_MAX_CHARS 被截断 */
  truncated?: boolean;
  createdAt: number;
}

/** 分歧条目：一组成员立场 */
export interface DiscussionDisagreement {
  topic: string;
  positions: Array<{ memberName: string; stance: string }>;
}

/** 参与情况由主进程按实际发言统计，不采信模型自述 */
export interface DiscussionParticipation {
  present: Array<{ memberId: string; memberName: string; posts: number }>;
  absent: Array<{ memberId: string; memberName: string; reason: string }>;
}

/** 主持人一次补全产出的结论（JSON 落库） */
export interface DiscussionConclusion {
  consensus: string[];
  disagreements: DiscussionDisagreement[];
  actions: string[];
  openQuestions: string[];
  participation: DiscussionParticipation;
  /** 覆盖到第几轮：summarized_early 时小于 rounds */
  coveredRounds: number;
  createdAt: number;
}

export interface Discussion {
  id: string;
  sessionId: string;
  topic: string;
  status: DiscussionStatus;
  /** 主持人 ExpertProfile.id（必须在 members 内） */
  hostId: string;
  members: DiscussionMember[];
  /** 计划轮次 */
  rounds: number;
  /** 已完成轮次 */
  completedRounds: number;
  /** 运行代号：取消/提前结束/重试总结都会自增，迟到结果按它丢弃 */
  generation: number;
  posts: DiscussionPost[];
  roundSummaries?: DiscussionRoundSummary[];
  memberStates?: DiscussionMemberState[];
  conclusion: DiscussionConclusion | null;
  /** failed / summary_failed 的原因摘要 */
  error?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

/** 推给渲染层与列表用的精简摘要：不含整段发言，避免反复整包推送 */
export interface DiscussionSummary {
  id: string;
  sessionId: string;
  topic: string;
  status: DiscussionStatus;
  hostId: string;
  hostName: string;
  members: DiscussionMember[];
  rounds: number;
  completedRounds: number;
  postCount: number;
  failedPostCount: number;
  roundSummaries?: DiscussionRoundSummary[];
  memberStates?: DiscussionMemberState[];
  conclusion: DiscussionConclusion | null;
  error?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

/** 发起讨论入参（成员与主持人都来自已启用专家） */
export interface CreateDiscussionInput {
  sessionId: string;
  topic: string;
  memberIds: string[];
  hostId: string;
  rounds?: number;
}
