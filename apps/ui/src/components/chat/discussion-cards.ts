import type { TimelineItem } from "@/components/chat/message-groups";
import type { DiscussionSummary } from "@zen/shared";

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
  for (const item of items) {
    const at = item.type === "message" ? item.message.createdAt : lastTime;
    while (cursor < sorted.length && sorted[cursor]!.createdAt < at) {
      const summary = sorted[cursor]!;
      rows.push({ type: "discussion", key: `discussion-${summary.id}`, summary });
      cursor += 1;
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
