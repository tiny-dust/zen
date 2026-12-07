/**
 * 权限口径：本模块只使用当前账号**已授权**的 scope——调用前先比对授权集合，
 * 缺一个就不发请求、不申请新授权、不切换身份。
 * 平台侧对已授权 scope 的审核分类不在本门禁的结论范围内：这里判「通过」
 * 只表示「不需要新授权」，不代表平台免审。
 *
 * 依据（2026-12 核对本机 lark-cli 与官方说明）：
 * - `im +messages-search` 需要 `search:message`；
 *   读 p2p 消息正文另需 `im:message.p2p_msg:get_as_user`。
 * - `minutes +search` 需要 `minutes:minutes.search:read`；
 *   取总结/待办（artifacts）另需 `minutes:minutes.artifacts:read`；
 *   检索与读正文分别核验，不能用前者的授权放行后者。
 * - 飞书项目（Meegle）没有已确认的 scope，一律不调用。
 */

import type { WorkSourceId } from "@zen/shared";

/** 每个来源实际会调用的接口所需的最小 scope 集 */
export const WORK_SOURCE_SCOPES: Record<WorkSourceId, string[]> = {
  // --is-at-me 只收明确 @ 我；隐含 mget 取正文
  group_mention: ["search:message"],
  // p2p 消息正文按用户身份读取，另需该 scope
  dm: ["search:message", "im:message.p2p_msg:get_as_user"],
  meeting_minutes: ["minutes:minutes.search:read", "minutes:minutes.artifacts:read"],
  // 飞书项目的 scope 未经验证，声明为空 → 永远判为不可用
  feishu_project: [],
};

/** 没有可验证 scope 的来源：实现上根本不发请求 */
export const UNVERIFIED_SOURCES: ReadonlySet<WorkSourceId> = new Set<WorkSourceId>(["feishu_project"]);

export type SourceGate =
  | { ok: true }
  | {
      ok: false;
      /**
       * scope_not_granted：缺已授权 scope（原因里带缺失项）；
       * scope_unverified：能力/接口未验证（没配置项目地址时的 feishu_project）；
       * project_unsupported：配置了项目地址，但本机没有可用的项目读取能力（如没装 meegle-cli）。
       */
      reason: "scope_not_granted" | "scope_unverified" | "project_unsupported";
      missing: string[];
    };

/**
 * 判断某来源能否在「不申请新权限」的前提下调用。
 *
 * 飞书项目走 meegle CLI（本机登录态），不经过 lark scope：
 * - 已选好空间（projectKey）→ 放行，读取能力与失败原因由项目读取实现自己报；
 * - 只有旧链接（还没解析成空间）→ 如实报「未接通」（project_unsupported）；
 * - 什么都没配 → scope_unverified（能力未验证）。
 */
export function gateForSource(
  source: WorkSourceId,
  granted: Iterable<string>,
  options: { projectKey?: string | null; projectUrl?: string | null } = {},
): SourceGate {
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
  const missing = WORK_SOURCE_SCOPES[source].filter((scope) => !set.has(scope));
  return missing.length ? { ok: false, reason: "scope_not_granted", missing } : { ok: true };
}
