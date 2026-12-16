/**
 * 权限口径：本模块只使用当前账号**已授权**的 scope——调用前先比对授权集合，
 * 缺一个就不发请求、不申请新授权、不切换身份。
 * 平台侧对已授权 scope 的审核分类不在本门禁的结论范围内：这里判「通过」
 * 只表示「不需要新授权」，不代表平台免审。
 *
 * 依据（2026-12 核对本机 lark-cli 与官方说明）：
 * - `minutes +search` 需要 `minutes:minutes.search:read`；
 *   取总结/待办（artifacts）另需 `minutes:minutes.artifacts:read`；
 *   检索与读正文分别核验，不能用前者的授权放行后者。
 * - 飞书项目（Meegle）走 meegle CLI（本机登录态），不经过 lark scope。
 *
 * 群聊 / 私聊对话读取已移除，不再申请或调用消息搜索接口。
 */

import type { WorkSourceId } from "@vela/shared";

/** 每个启用来源实际会调用的接口所需的最小 scope 集 */
export const WORK_SOURCE_SCOPES: Partial<Record<WorkSourceId, string[]>> = {
  meeting_minutes: ["minutes:minutes.search:read", "minutes:minutes.artifacts:read"],
  // 飞书项目走 meegle CLI（本机登录态），不经过 lark scope
  feishu_project: [],
};

/** 历史来源（群聊/私聊对话）：永不发请求 */
export const DISABLED_WORK_SOURCES: ReadonlySet<WorkSourceId> = new Set<WorkSourceId>([
  "group_mention",
  "dm",
]);

/** 没有可验证 scope 的来源：实现上根本不发请求 */
export const UNVERIFIED_SOURCES: ReadonlySet<WorkSourceId> = new Set<WorkSourceId>(["feishu_project"]);

export type SourceGate =
  | { ok: true }
  | {
      ok: false;
      /**
       * source_disabled：历史对话来源已移除；
       * scope_not_granted：缺已授权 scope（原因里带缺失项）；
       * scope_unverified：能力/接口未验证（没配置项目地址时的 feishu_project）；
       * project_unsupported：配置了项目地址，但本机没有可用的项目读取能力。
       */
      reason: "source_disabled" | "scope_not_granted" | "scope_unverified" | "project_unsupported";
      missing: string[];
    };

/**
 * 判断某来源能否在「不申请新权限」的前提下调用。
 */
export function gateForSource(
  source: WorkSourceId,
  granted: Iterable<string>,
  options: { projectKey?: string | null; projectUrl?: string | null } = {},
): SourceGate {
  if (DISABLED_WORK_SOURCES.has(source)) {
    return { ok: false, reason: "source_disabled", missing: [] };
  }
  if (source === "feishu_project") {
    if (typeof options.projectKey === "string" && options.projectKey.trim()) {
      return { ok: true };
    }
    return {
      ok: false,
      reason: options.projectUrl ? "project_unsupported" : "scope_unverified",
      missing: [],
    };
  }
  if (UNVERIFIED_SOURCES.has(source)) {
    return { ok: false, reason: "scope_unverified", missing: [] };
  }
  const set = granted instanceof Set ? granted : new Set(granted);
  const needed = WORK_SOURCE_SCOPES[source] ?? [];
  const missing = needed.filter((scope) => !set.has(scope));
  return missing.length
    ? { ok: false, reason: "scope_not_granted", missing }
    : { ok: true };
}
