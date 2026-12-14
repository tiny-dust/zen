import type { ErrorReportKind } from "@vela/shared";

import { recordErrorReport } from "../error-reports";

/**
 * 浏览器诊断类异常（异常中心可见）：
 * - browser-mount-failed：视图挂不上（no-window / detached / unmounted）；
 * - browser-crash：guest 渲染进程崩溃；
 * - browser-scope-bind：活动工作区切换（谁把浏览器绑到了哪个 scope）。
 *
 * 共享的 ErrorReportKind 联合暂未包含这三个值（改动会连带渲染层标签的穷尽检查），
 * 这里在唯一出口做一次断言；异常中心的未知类型会回退显示原始 kind。
 */
export type BrowserErrorKind = "browser-mount-failed" | "browser-crash" | "browser-scope-bind";

const MESSAGE_LIMIT = 200;

/** 去掉 URL 的查询串/锚点并截断：异常中心不该出现页面参数 */
export function sanitizeBrowserMessage(text: string): string {
  return text.replace(/(https?:\/\/[^\s?#]+)[?#]\S*/gi, "$1").slice(0, MESSAGE_LIMIT);
}

/** 采集一条浏览器诊断异常；记录失败只吞掉，绝不影响浏览器主流程 */
export function reportBrowserError(kind: BrowserErrorKind, message: string): void {
  try {
    void recordErrorReport(
      "main",
      kind as unknown as ErrorReportKind,
      sanitizeBrowserMessage(message),
    ).catch(() => undefined);
  } catch {
    // 采集链路自身异常不上抛
  }
}
