import type { WorkItem } from "@vela/shared";

/**
 * 上游（飞书项目工单）状态：后端只在读到工单时写 `upstreamStatus` / `upstreamActive`，
 * 离开允许状态时另外写 `blockedReason = "upstream_inactive:<状态名>"`。
 * 这里只做解析，判定与文案都交给调用方，避免各处自己切字符串。
 */
const UPSTREAM_INACTIVE_PREFIX = "upstream_inactive:";

/** `upstream_inactive:已结束` → `已结束`；其它原因（或没有原因）返回 null */
export function upstreamInactiveStatusOf(reason: string | null | undefined): string | null {
  if (typeof reason !== "string" || !reason.startsWith(UPSTREAM_INACTIVE_PREFIX)) {
    return null;
  }
  return reason.slice(UPSTREAM_INACTIVE_PREFIX.length).trim() || null;
}

/** 上游状态名：字段优先；字段缺失时用 blockedReason 里带的那个，都没有为 null */
export function upstreamStatusOf(item: WorkItem): string | null {
  const status = typeof item.upstreamStatus === "string" ? item.upstreamStatus.trim() : "";
  return status || upstreamInactiveStatusOf(item.blockedReason);
}

/**
 * 上游是否已离开允许状态：停止自动推进，但会话不取消、任务不自动完成，手动推进仍可用。
 * `upstreamActive` 只表示「仍在允许状态」，`undefined / null` 是「还没核对」，都不算离开。
 */
export function isUpstreamInactive(item: WorkItem): boolean {
  return item.upstreamActive === false || upstreamInactiveStatusOf(item.blockedReason) !== null;
}
