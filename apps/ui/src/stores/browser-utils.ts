import type { BrowserExtractResult, BrowserStatus } from "@vela/shared";

export const emptyStatus = (): BrowserStatus => ({
  state: "stopped",
  chromeVersion: "",
  electronVersion: "",
  kernelSource: "",
  pageId: null,
  url: "",
  title: "",
  picking: false,
  visible: false,
  pip: false,
  pipHidden: false,
  canGoBack: false,
  canGoForward: false,
});

/** 非空输入补全为可导航 URL；非地址输入转为搜索引擎 */
export function normalizeBrowserUrl(raw: string): string {
  const value = raw.trim();
  if (!value) {
    return "";
  }
  if (/^(https?:\/\/|about:|file:)/i.test(value)) {
    return value;
  }
  if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(value)) {
    // 保留原始 host（含 [::1]），主进程会按 IPv4/IPv6 候选重试
    return `http://${value}`;
  }
  if (!/\s/.test(value) && /^[\w-]+(?:\.[\w-]+)+(?::\d+)?(?:[/?#].*)?$/.test(value)) {
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):\d+(?:[/?#]|$)/.exec(value);
    if (ipv4) {
      const octets = ipv4.slice(1).map(Number);
      const [a, b] = octets;
      if (octets.every((part) => part <= 255)
        && (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) {
        return `http://${value}`;
      }
    }
    if (/^[\w.-]+\.local:\d+(?:[/?#]|$)/i.test(value)) {
      return `http://${value}`;
    }
    return `https://${value}`;
  }
  // 其它输入（中文/关键词）→ 搜索，避免 loadURL 拒绝后「毫无反应」
  return `https://www.bing.com/search?q=${encodeURIComponent(value)}`;
}

/** extract 结果 → 插入输入框的页面上下文文本 */
export function buildPageContextText(extract: BrowserExtractResult): string {
  return [
    `[浏览器页面] ${extract.title} — ${extract.url}`,
    extract.buttons
      .slice(0, 6)
      .map((item) => `按钮 ${item.selector}：“${item.text}”`)
      .join("\n"),
    extract.inputs.slice(0, 6).map((item) => `输入框 ${item.selector}`).join("\n"),
  ]
    .filter(Boolean)
    .join("\n");
}
