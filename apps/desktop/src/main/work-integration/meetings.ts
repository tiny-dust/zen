import type { WorkItemSource } from "@vela/shared";

import type { RawMinutes } from "./extract";
import { sanitizeOutbound } from "./extract";

/**
 * 会议纪要 → 飞书项目工单佐证。
 *
 * 口径：会议纪要只作为已有项目工单（需求/缺陷/任务）的佐证材料，
 * 不进入整理提示词、不单独产生任务；匹配不上任何工单的会议直接忽略。
 */

export interface MeetingEvidenceTarget {
  itemId: string;
  title: string;
  /** 工单 ID（可选）：会议摘要里明确提到工单号时也算命中 */
  workItemId?: string | null;
}

export interface MeetingEvidenceMatch {
  itemId: string;
  source: Omit<WorkItemSource, "id">;
}

const MAX_TARGETS_PER_MEETING = 3;
const MIN_MATCH_SCORE = 0.35;
const MIN_BIGRAM_MATCHES = 2;

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/[\s\u3000]+/g, "");
}

function bigramsOf(text: string): string[] {
  const normalized = normalizeText(text).replace(/[^\p{L}\p{N}]+/gu, "");
  if (normalized.length < 2) {
    return normalized ? [normalized] : [];
  }
  const grams: string[] = [];
  for (let index = 0; index + 2 <= normalized.length; index += 1) {
    const gram = normalized.slice(index, index + 2);
    if (!grams.includes(gram)) {
      grams.push(gram);
    }
  }
  return grams;
}

function meetingTextOf(meeting: RawMinutes): string {
  return normalizeText(
    [meeting.title, meeting.summary, ...meeting.todos].filter(Boolean).join("\n"),
  );
}

/** 计算一条会议与一张工单的匹配分数（0 表示不匹配） */
export function meetingMatchScore(meeting: RawMinutes, target: MeetingEvidenceTarget): number {
  const text = meetingTextOf(meeting);
  if (!text) {
    return 0;
  }
  const id = typeof target.workItemId === "string" ? target.workItemId.trim() : "";
  if (id.length >= 4 && text.includes(normalizeText(id))) {
    return 1;
  }
  const title = normalizeText(target.title).replace(/[^\p{L}\p{N}]+/gu, "");
  if (!title) {
    return 0;
  }
  if (text.includes(title)) {
    return 1;
  }
  const grams = bigramsOf(target.title);
  if (!grams.length) {
    return 0;
  }
  const matched = grams.filter((gram) => text.includes(gram)).length;
  if (matched < Math.min(MIN_BIGRAM_MATCHES, grams.length)) {
    return 0;
  }
  return matched / grams.length;
}

export function meetingEvidenceSource(meeting: RawMinutes): Omit<WorkItemSource, "id"> {
  const todos = meeting.todos.filter((todo) => todo.trim()).join("；");
  const rawExcerpt = [
    meeting.summary.trim() ? `总结：${meeting.summary.trim()}` : "",
    todos ? `待办：${todos}` : "",
  ]
    .filter(Boolean)
    .join("；");
  return {
    kind: "minutes",
    sourceId: meeting.minuteToken,
    sourceName: `会议纪要·${meeting.title.trim().slice(0, 120) || "未命名会议"}`,
    authorName: meeting.ownerName ?? null,
    sentAt: meeting.startedAt,
    excerpt: sanitizeOutbound(rawExcerpt || "（无总结）", 200),
    url: null,
  };
}

/**
 * 把会议纪要与当前收集到的项目工单做匹配，返回要挂载的佐证来源。
 * 同一会议同一工单只挂一次；每场会议最多命中 3 张工单，按匹配分从高到低。
 */
export function matchMeetingsToItems(
  minutes: readonly RawMinutes[],
  targets: readonly MeetingEvidenceTarget[],
): MeetingEvidenceMatch[] {
  const validTargets = targets.filter((target) => target.itemId && target.title.trim());
  if (!minutes.length || !validTargets.length) {
    return [];
  }
  const matches: MeetingEvidenceMatch[] = [];
  const seen = new Set<string>();
  for (const meeting of minutes) {
    const scored: Array<{ target: MeetingEvidenceTarget; score: number }> = [];
    for (const target of validTargets) {
      const score = meetingMatchScore(meeting, target);
      if (score >= MIN_MATCH_SCORE) {
        scored.push({ target, score });
      }
    }
    scored.sort((left, right) => right.score - left.score);
    for (const { target } of scored.slice(0, MAX_TARGETS_PER_MEETING)) {
      const key = `${target.itemId}\u0000${meeting.minuteToken}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      matches.push({ itemId: target.itemId, source: meetingEvidenceSource(meeting) });
    }
  }
  return matches;
}
