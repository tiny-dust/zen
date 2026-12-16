import type { TimelineItem } from "@/components/chat/message-groups";
import type { Discussion, DiscussionSummary } from "@vela/shared";

/** 讨论从创建到结束始终保留一张卡：同一 id 只留 updatedAt 最新的一条。 */
export function collectDiscussionCards(list: DiscussionSummary[]): DiscussionSummary[] {
  const map = new Map<string, DiscussionSummary>();
  for (const summary of list) {
    const previous = map.get(summary.id);
    if (!previous || summary.updatedAt >= previous.updatedAt) {
      map.set(summary.id, summary);
    }
  }
  return [...map.values()];
}

export type ChatTimelineRow =
  | { type: "item"; key: string; item: TimelineItem }
  | { type: "discussion"; key: string; summary: DiscussionSummary };

/**
 * 卡片与消息按时间升序归并：讨论卡用 createdAt，消息用 createdAt。
 * 同毫秒时卡片排在消息之后（严格小于才提前插入），工具组沿用上一条消息的时间。
 * 卡片不参与「查看更早消息」分页，因此早于首条可见消息的卡片排在最前。
 */
export function mergeTimelineRows(
  items: TimelineItem[],
  cards: DiscussionSummary[],
): ChatTimelineRow[] {
  const sorted = [...cards]
    .sort(
      (left, right) =>
        left.createdAt - right.createdAt || left.id.localeCompare(right.id),
    );
  const rows: ChatTimelineRow[] = [];
  let cursor = 0;
  let lastTime = Number.NEGATIVE_INFINITY;
  for (const [index, item] of items.entries()) {
    const at = item.type === "message" ? item.message.createdAt : lastTime;
    while (cursor < sorted.length && sorted[cursor]!.createdAt < at) {
      const summary = sorted[cursor]!;
      rows.push({ type: "discussion", key: `discussion-${summary.id}`, summary });
      cursor += 1;
    }
    // 直播时助手消息先创建，回放时通常在结束后才落库。当前回复发起的
    // 圆桌始终置于这条消息之前，避免进度行及最终答复被推到看板上方。
    if (item.type === "message" && item.message.role === "assistant" && cursor < sorted.length) {
      const next = items[index + 1];
      const until = next?.type === "message" ? next.message.createdAt : next ? at : Infinity;
      const topics = new Set(item.message.parts?.flatMap(part => {
        if (part.type !== "tool" || part.toolName !== "discuss") return [];
        const topic = (part.args as { topic?: unknown } | undefined)?.topic;
        return typeof topic === "string" ? [topic.trim()] : [];
      }));
      while (cursor < sorted.length && sorted[cursor]!.createdAt < until && topics.has(sorted[cursor]!.topic)) {
        const summary = sorted[cursor++]!;
        rows.push({ type: "discussion", key: `discussion-${summary.id}`, summary });
      }
    }
    rows.push({ type: "item", key: `item-${item.key}`, item });
    lastTime = at;
  }
  while (cursor < sorted.length) {
    const summary = sorted[cursor]!;
    rows.push({ type: "discussion", key: `discussion-${summary.id}`, summary });
    cursor += 1;
  }
  return rows;
}

/** 计划轮数是上限。总结不新开轮次，整轮失败或中止时已保存的发言仍可查看。 */
export function discussionRoundCount(item: DiscussionSummary | Discussion): number {
  const posts = "posts" in item ? item.posts.length : item.postCount;
  const agreed = item.roundSummaries?.some(record => record.round === item.completedRounds && record.consensusReached);
  const hasCurrent = (item.status === "running" && !agreed) || posts > item.completedRounds * item.members.length;
  return Math.min(item.rounds, item.completedRounds + Number(hasCurrent));
}
