/** vue-i18n 的 t 只要有这两个能力：取文案 + 传插值参数 */
type Translator = (key: string, named?: Record<string, number>) => string;

/**
 * 侧栏会话行与悬停详情卡共用的相对时间文案：刚刚 / N 分钟前 / N 小时前 / N 天前。
 * 时间戳缺失（0）时返回空串，由调用方决定不渲染，不编造「刚刚」。
 */
export function relativeTimeLabel(timestamp: number, t: Translator, now = Date.now()): string {
  if (!timestamp) return "";
  const diff = Math.max(0, now - timestamp);
  if (diff < 60_000) return t("sidebar.justNow");
  if (diff < 3_600_000) return t("sidebar.minutesAgo", { n: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return t("sidebar.hoursAgo", { n: Math.floor(diff / 3_600_000) });
  return t("sidebar.daysAgo", { n: Math.floor(diff / 86_400_000) });
}
