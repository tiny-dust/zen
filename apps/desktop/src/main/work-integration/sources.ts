import type { WorkDocSource, WorkSourceStatus } from "@zen/shared";

import type { FeishuDoc } from "../lark/read";
import type { RawLink } from "./extract";

/**
 * 文档来源的调度与读取（设置里的「飞书文档地址」）。
 *
 * 每条来源独立配置间隔与启停；读取失败只记在各自那一行，不阻塞其它来源。
 * 只有 `/docx/`、`/docs/`、`/wiki/` 链接会真的调用 lark-cli 读正文，
 * 其余类型由 `lark/read.ts` 给出可识别的不支持码。
 */

/** 到期判定：启用 + 从未扫过或已超过各自间隔 */
export function isDocSourceDue(source: WorkDocSource, now: number): boolean {
  if (!source.enabled) {
    return false;
  }
  if (source.lastScannedAt === null) {
    return true;
  }
  return now - source.lastScannedAt >= source.intervalMinutes * 60_000;
}

/**
 * 选出本次要扫的来源。
 * - force=true（手动「立即收集」）：所有启用来源都扫；
 * - 否则按各自 intervalMinutes 判断是否到期。
 */
export function selectDueDocSources(
  sources: WorkDocSource[],
  now: number,
  options: { force?: boolean } = {},
): WorkDocSource[] {
  return sources.filter((source) =>
    options.force ? source.enabled : isDocSourceDue(source, now),
  );
}

/** 来源结局 id：内置来源与文档来源共用一条记录，用前缀区分 */
export function linkStatusId(sourceId: string): `link:${string}` {
  return `link:${sourceId}`;
}

/**
 * 查了但被拒的错误码：权限不够或登录态失效；其余（超时 / CLI 失败 / 类型不支持）只是读取失败。
 * 飞书项目走 meegle CLI，未登录 / 无空间权限同样是「被拒」，界面应引导去登录或要权限。
 */
const DENIED_CODES = [
  "lark_permission_denied",
  "lark_not_logged_in",
  "meegle_not_logged_in",
  "meegle_no_access",
];

export function errorCodeOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.trim().slice(0, 120) || "unknown";
}

export function statusOfError(code: string): "denied" | "failed" {
  return DENIED_CODES.some((denied) => code.startsWith(denied)) ? "denied" : "failed";
}

export interface LinkOutcome {
  source: WorkDocSource;
  status: WorkSourceStatus;
  /** 读到的文档材料；空文档或读取失败时为 null */
  material: RawLink | null;
}

/**
 * 读一条文档来源。
 * - 读到正文 → ok（正文为空也算 ok、count 0：「空文档」不是失败）；
 * - 不支持的类型 / 非飞书链接 → failed + 可识别的原因码，绝不退化成「成功 0 条」；
 * - 权限 / 登录态失效 → denied。
 */
export async function readDocSource(
  source: WorkDocSource,
  readDoc: (url: string) => Promise<FeishuDoc>,
): Promise<LinkOutcome> {
  const id = linkStatusId(source.id);
  try {
    const doc = await readDoc(source.url);
    const content = typeof doc.content === "string" ? doc.content : "";
    const hasContent = content.trim().length > 0;
    return {
      source,
      status: { id, status: "ok", count: hasContent ? 1 : 0, reason: null, label: source.label },
      material: hasContent
        ? { sourceId: source.id, url: source.url, title: doc.title ?? source.label, content }
        : null,
    };
  } catch (error) {
    const code = errorCodeOf(error);
    return {
      source,
      status: { id, status: statusOfError(code), count: 0, reason: code, label: source.label },
      material: null,
    };
  }
}

/** 旧名兼容：字段/函数从「链接来源」改名为「文档来源」，旧调用仍可用 */
export const isLinkSourceDue = isDocSourceDue;
export const selectDueLinkSources = selectDueDocSources;
export const readLinkSource = readDocSource;
