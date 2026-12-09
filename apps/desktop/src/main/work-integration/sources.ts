/**
 * 失败码归类（收集与推进共用）。
 *
 * 集成现在只读飞书项目需求：文档不再作为任务来源被扫描（只作推进材料，见 materials.ts），
 * 因此这里不再有「文档来源调度 / 读取」的实现——那部分能力随来源停用一并移除。
 */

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
