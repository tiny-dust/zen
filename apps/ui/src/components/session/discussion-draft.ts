import {
  DISCUSSION_DEFAULT_ROUNDS,
  DISCUSSION_MAX_MEMBERS,
  DISCUSSION_MAX_ROUNDS,
  DISCUSSION_MIN_MEMBERS,
  DISCUSSION_MIN_ROUNDS,
  DISCUSSION_TOPIC_MAX_CHARS,
} from "@vela/shared";

import type {
  Discussion,
  DiscussionPost,
  DiscussionStatus,
  DiscussionSummary,
} from "@vela/shared";

/**
 * 讨论的纯派生逻辑：发起草稿校验、状态徽标、发言分组、结论转任务文案。
 * 只做映射与拼接，不依赖 i18n 实例与 store，组件里用 t(key, params) 渲染。
 */

/** 发起草稿：主持人必须在成员内，轮次 1–3 */
export interface DiscussionDraft {
  topic: string;
  memberIds: string[];
  hostId: string;
  rounds: number;
}

export type DiscussionDraftError =
  | ""
  | "topic"
  | "topicTooLong"
  | "membersTooFew"
  | "membersTooMany"
  | "membersDuplicate"
  | "hostMissing"
  | "hostNotMember"
  | "rounds";

export function emptyDiscussionDraft(): DiscussionDraft {
  return { topic: "", memberIds: [], hostId: "", rounds: DISCUSSION_DEFAULT_ROUNDS };
}

/** 校验顺序：议题 → 人数 → 重复 → 主持人 → 轮次，报错指向第一个真问题 */
export function validateDiscussionDraft(draft: DiscussionDraft): DiscussionDraftError {
  const topic = draft.topic.trim();
  if (!topic) {
    return "topic";
  }
  if ([...topic].length > DISCUSSION_TOPIC_MAX_CHARS) {
    return "topicTooLong";
  }
  if (new Set(draft.memberIds).size !== draft.memberIds.length) {
    return "membersDuplicate";
  }
  if (draft.memberIds.length < DISCUSSION_MIN_MEMBERS) {
    return "membersTooFew";
  }
  if (draft.memberIds.length > DISCUSSION_MAX_MEMBERS) {
    return "membersTooMany";
  }
  if (!draft.hostId) {
    return "hostMissing";
  }
  if (!draft.memberIds.includes(draft.hostId)) {
    return "hostNotMember";
  }
  if (
    !Number.isInteger(draft.rounds) ||
    draft.rounds < DISCUSSION_MIN_ROUNDS ||
    draft.rounds > DISCUSSION_MAX_ROUNDS
  ) {
    return "rounds";
  }
  return "";
}

/** 徽标色调：run 进行中 / ok 收尾 / warn 未完成 / err 失败 / muted 已取消 */
export type DiscussionTone = "run" | "ok" | "warn" | "err" | "muted";

export const DISCUSSION_STATUS_META: Record<
  DiscussionStatus,
  { key: string; tone: DiscussionTone; busy?: boolean }
> = {
  running: { key: "running", tone: "run", busy: true },
  summarizing: { key: "summarizing", tone: "run", busy: true },
  completed: { key: "completed", tone: "ok" },
  summarized_early: { key: "summarizedEarly", tone: "ok" },
  summary_failed: { key: "summaryFailed", tone: "err" },
  failed: { key: "failed", tone: "err" },
  cancelled: { key: "cancelled", tone: "muted" },
  interrupted: { key: "interrupted", tone: "warn" },
};

export function discussionToneClass(tone: DiscussionTone): string {
  switch (tone) {
    case "run":
      return "text-[var(--color-accent)]";
    case "ok":
      return "text-[var(--color-add)]";
    case "warn":
      return "text-[var(--agent-approval)]";
    case "err":
      return "text-[var(--color-err)]";
    default:
      return "text-[var(--color-mut)]";
  }
}

/** 仍在推进（可取消；running 还可提前结束） */
export function isActiveDiscussion(status: DiscussionStatus): boolean {
  return status === "running" || status === "summarizing";
}

export interface DiscussionRound {
  round: number;
  posts: DiscussionPost[];
}

/** 按轮分组（升序）；失败发言也留痕，便于看清谁缺席 */
export function groupPostsByRound(posts: DiscussionPost[]): DiscussionRound[] {
  const rounds = new Map<number, DiscussionPost[]>();
  for (const post of posts) {
    const list = rounds.get(post.round);
    if (list) {
      list.push(post);
    } else {
      rounds.set(post.round, [post]);
    }
  }
  return [...rounds.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([round, items]) => ({ round, posts: items }));
}

/** 完整讨论转摘要：create 直接返回整场，转成列表项避免再拉一次接口 */
export function toDiscussionSummary(discussion: Discussion): DiscussionSummary {
  const failedPostCount = discussion.posts.filter((post) => post.status === "failed").length;
  return {
    id: discussion.id,
    sessionId: discussion.sessionId,
    topic: discussion.topic,
    status: discussion.status,
    hostId: discussion.hostId,
    hostName:
      discussion.members.find((member) => member.id === discussion.hostId)?.name ??
      discussion.hostId,
    members: discussion.members,
    rounds: discussion.rounds,
    completedRounds: discussion.completedRounds,
    postCount: discussion.posts.length,
    failedPostCount,
    conclusion: discussion.conclusion,
    error: discussion.error,
    createdAt: discussion.createdAt,
    updatedAt: discussion.updatedAt,
    finishedAt: discussion.finishedAt,
  };
}

/** 议题首行作为任务标题（过长截断，任务标题由用户再改） */
const TASK_TITLE_MAX = 60;

export interface DiscussionTaskPrefill {
  title: string;
  goal: string;
}

/**
 * 结论 → 任务预填：标题取议题首行，目标为可读的结论全文。
 * 只生成表单内容，是否创建、何时启动都由用户在表单里决定。
 */
export function conclusionToTaskPrefill(
  discussion: Discussion,
  t: (key: string, params?: Record<string, string | number>) => string,
): DiscussionTaskPrefill {
  const firstLine = discussion.topic.split(/\r?\n/)[0]?.trim() ?? "";
  const title = firstLine.length > TASK_TITLE_MAX ? `${firstLine.slice(0, TASK_TITLE_MAX)}…` : firstLine;

  const lines: string[] = [t("shell.discussion.task.topicLine", { topic: discussion.topic.trim() })];
  const conclusion = discussion.conclusion;
  if (!conclusion) {
    lines.push("", t("shell.discussion.task.noConclusion"));
    return { title: title || discussion.topic.trim(), goal: lines.join("\n").trim() };
  }

  /** 每个小节直接给行（缩进/加粗由调用方决定，避免出现嵌套两层列表） */
  const section = (heading: string, items: string[]) => {
    if (!items.length) {
      return;
    }
    lines.push("", `## ${heading}`, ...items);
  };

  section(
    t("shell.discussion.conclusion.consensus"),
    conclusion.consensus.map((item) => `- ${item}`),
  );
  section(
    t("shell.discussion.conclusion.disagreements"),
    conclusion.disagreements.flatMap((item) => [
      `- **${item.topic}**`,
      ...item.positions.map((position) =>
        t("shell.discussion.conclusion.positionLine", {
          name: position.memberName,
          stance: position.stance,
        }),
      ),
    ]),
  );
  section(
    t("shell.discussion.conclusion.actions"),
    conclusion.actions.map((item) => `- ${item}`),
  );
  section(
    t("shell.discussion.conclusion.openQuestions"),
    conclusion.openQuestions.map((item) => `- ${item}`),
  );

  const participation: string[] = conclusion.participation.present.map((item) =>
    t("shell.discussion.conclusion.presentLine", { name: item.memberName, posts: item.posts }),
  );
  for (const item of conclusion.participation.absent) {
    participation.push(
      t("shell.discussion.conclusion.absentLine", { name: item.memberName, reason: item.reason }),
    );
  }
  section(t("shell.discussion.conclusion.participation"), participation);

  return { title: title || discussion.topic.trim(), goal: lines.join("\n").trim() };
}
