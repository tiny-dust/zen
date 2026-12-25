import { meegleErrorCode, MeegleError } from "./meegle";
import { isProjectItemActive, projectWorkItemKey } from "./project";
import type { ProjectWorkItem, TrackedProjectState } from "./project";
import { listTrackedProjectItems, updateProjectUpstream } from "./store";

/**
 * 飞书项目工单 → 本地任务的上游状态同步。
 *
 * 口径（与用户确认的规则一致）：
 * - 同一张工单只更新**同一条**任务项（身份 = 项目 + 类型 + 工单 ID），不新建、不复活；
 * - 本轮「允许状态」查询里读到的工单，刷新 upstream_status / upstream_active=1 与标题；
 * - 已跟踪但本轮没读到的工单，按工单 ID 有界复查一次：
 *   读到状态就按是否仍在允许集合更新快照；读不到（行不存在）只计数，**不判完成**，
 *   因为分不清是权限变化、工单被删还是查询失败；
 * - 复查失败（CLI/登录/口径）不改任何快照，只回报原因，不冒充「已完成」。
 *
 * 这里不取消任何会话、不改任务状态：完成仍由用户确认。
 */

/** 每轮最多复查多少条已跟踪工单（有界，避免把 CLI 打满） */
export const UPSTREAM_RECHECK_LIMIT = 50;

export interface ProjectUpstreamReport {
  /** 本轮参与核对的已跟踪任务数 */
  checked: number;
  /** 仍在允许状态内（含从停推恢复）的任务数 */
  activated: number;
  /** 已离开允许状态（停止后续自动推进）的任务数 */
  deactivated: number;
  /** 按 ID 复查没查到：不改快照，不判完成 */
  unreachable: number;
  /** 复查失败的原因码；null 表示没有失败 */
  error: string | null;
}

function errorCodeOf(error: unknown): string {
  if (error instanceof MeegleError) {
    return error.code;
  }
  return meegleErrorCode(error);
}

export async function syncProjectUpstream(input: {
  ownerOpenId: string;
  projectKey: string;
  /** 本轮按允许状态读到的工单（只含仍在允许集合里的） */
  seen: readonly ProjectWorkItem[];
  /** 按工单 ID 复查（注入 project.readTrackedProjectStates，测试可直接给假实现） */
  reread: (targets: Array<{ typeKey: string; id: string }>) => Promise<TrackedProjectState[]>;
  limit?: number;
  now?: number;
}): Promise<ProjectUpstreamReport> {
  const report: ProjectUpstreamReport = {
    checked: 0,
    activated: 0,
    deactivated: 0,
    unreachable: 0,
    error: null,
  };
  const seenByKey = new Map<string, ProjectWorkItem>();
  for (const item of input.seen) {
    if (item.projectKey !== input.projectKey) {
      continue;
    }
    seenByKey.set(projectWorkItemKey(item), item);
  }
  const tracked = listTrackedProjectItems(
    input.ownerOpenId,
    input.limit ?? UPSTREAM_RECHECK_LIMIT,
  );
  if (!tracked.length) {
    return report;
  }

  const pending: Array<{
    itemId: string;
    typeKey: string;
    workItemId: string;
    wasActive: boolean | null;
  }> = [];

  for (const entry of tracked) {
    if (entry.projectKey !== input.projectKey) {
      continue;
    }
    report.checked += 1;
    const seen = seenByKey.get(`${entry.projectKey}|${entry.typeKey}|${entry.workItemId}`);
    if (seen) {
      // 本轮读到了：按该工单的实际状态口径计算 active（收集到 ≠ 可自动推进）
      const active = isProjectItemActive(seen) && seen.relations.includes("owner");
      const { changed } = updateProjectUpstream({
        ownerOpenId: input.ownerOpenId,
        itemId: entry.itemId,
        status: seen.status,
        active,
        title: seen.title,
        version: seen.version ?? null,
        ...(input.now ? { now: input.now } : {}),
      });
      if (changed && active && entry.upstreamActive === false) {
        report.activated += 1;
      }
      if (changed && !active && entry.upstreamActive !== false) {
        report.deactivated += 1;
      }
      continue;
    }
    pending.push({
      itemId: entry.itemId,
      typeKey: entry.typeKey,
      workItemId: entry.workItemId,
      wasActive: entry.upstreamActive,
    });
  }

  if (!pending.length) {
    return report;
  }

  let states: TrackedProjectState[] = [];
  try {
    states = await input.reread(
      pending.map((entry) => ({ typeKey: entry.typeKey, id: entry.workItemId })),
    );
  } catch (error) {
    // 复查失败：保持原快照不变（不把「读不到」当成「已结束」）
    report.error = errorCodeOf(error);
    return report;
  }
  const stateByKey = new Map<string, TrackedProjectState>();
  for (const state of states) {
    if (state.projectKey !== input.projectKey) {
      continue;
    }
    stateByKey.set(`${state.projectKey}|${state.typeKey}|${state.id}`, state);
  }

  for (const entry of pending) {
    const state = stateByKey.get(`${input.projectKey}|${entry.typeKey}|${entry.workItemId}`);
    if (!state) {
      // 按 ID 也查不到：可能权限变化 / 工单被删 / 查询被过滤。不判完成、不改快照
      report.unreachable += 1;
      continue;
    }
    updateProjectUpstream({
      ownerOpenId: input.ownerOpenId,
      itemId: entry.itemId,
      status: state.status,
      active: state.active,
      title: state.title,
      version: state.version ?? null,
      ...(input.now ? { now: input.now } : {}),
    });
    if (!state.active && entry.wasActive !== false) {
      report.deactivated += 1;
    } else if (state.active && entry.wasActive === false) {
      report.activated += 1;
    }
  }
  return report;
}
