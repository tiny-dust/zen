import type { TimelineItem } from "@/components/chat/message-groups";
import type { DiscussionSummary } from "@zen/shared";

/**
 * 群聊讨论 → 时间线摘要卡：只挑「正常完成 / 提前结束且有完成时间」的讨论出卡。
 * 讨论表仍是唯一数据源，卡片只是展示；取消/中断/总结失败仍在会话信息面板回看。
 */
export function isDiscussionCard(summary: DiscussionSummary): boolean {
  return (
    (summary.status === "completed" || summary.status === "summarized_early") &&
    summary.finishedAt != null
  );
}

/** 历史列表整体替换卡片集合：同一 id 只留 updatedAt 最新的一条 */
export function collectDiscussionCards(list: DiscussionSummary[]): DiscussionSummary[] {
  const map = new Map<string, DiscussionSummary>();
  for (const summary of list) {
    if (!isDiscussionCard(summary)) {
      continue;
    }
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
 * 卡片与消息按时间升序归并：卡片用 finishedAt，消息用 createdAt。
 * 同毫秒时卡片排在消息之后（严格小于才提前插入），工具组沿用上一条消息的时间。
 * 卡片不参与「查看更早消息」分页，因此早于首条可见消息的卡片排在最前。
 */
export function mergeTimelineRows(
  items: TimelineItem[],
  cards: DiscussionSummary[],
): ChatTimelineRow[] {
  const sorted = cards
    .filter(isDiscussionCard)
    .sort(
      (left, right) =>
        (left.finishedAt ?? 0) - (right.finishedAt ?? 0) || left.id.localeCompare(right.id),
    );
  const rows: ChatTimelineRow[] = [];
  let cursor = 0;
  let lastTime = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    const at = item.type === "message" ? item.message.createdAt : lastTime;
    while (cursor < sorted.length && (sorted[cursor]!.finishedAt ?? 0) < at) {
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
