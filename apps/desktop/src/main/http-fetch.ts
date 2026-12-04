/**
 * 主进程统一网络出口。
 *
 * Electron 的 net.fetch 走 Chromium 网络栈，能跟随系统代理（Clash / Surge 等）；
 * Node 自带 fetch（undici）不读系统代理，代理用户直连时只会抛裸的 "fetch failed"。
 * 非 Electron 环境（vitest）退回 globalThis.fetch，方便测试 stub。
 */

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const fallbackFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

let fetchPromise: Promise<FetchLike> | undefined;

async function resolveFetch(): Promise<FetchLike> {
  if (!process.versions.electron) {
    return fallbackFetch;
  }
  try {
    const { net } = await import("electron");
    if (typeof net?.fetch === "function") {
      return (input, init) =>
        net.fetch(
          input as Parameters<typeof net.fetch>[0],
          init as Parameters<typeof net.fetch>[1],
        );
    }
  } catch {
    // electron 不可用时退回全局 fetch
  }
  return fallbackFetch;
}

export function httpFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  fetchPromise ??= resolveFetch();
  return fetchPromise.then((doFetch) => doFetch(input, init));
}

/**
 * undici 网络失败只抛 "fetch failed"，真实原因（DNS / 拒绝连接 / 证书 / 代理）
 * 藏在 cause 链里（AggregateError 取首个子错误）。展开成用户可行动的提示。
 */
export function networkErrorMessage(error: unknown): string {
  const details: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    const item = current as { message?: unknown; code?: unknown; cause?: unknown; errors?: unknown[] };
    const code = typeof item.code === "string" ? item.code : "";
    const message = typeof item.message === "string" ? item.message : "";
    if (message && message !== "fetch failed") {
      details.push(code && !message.includes(code) ? `${message}（${code}）` : message);
    } else if (code && !details.some((text) => text.includes(code))) {
      details.push(code);
    }
    current = Array.isArray(item.errors) && item.errors.length ? item.errors[0] : item.cause;
  }
  const reason = details.join("；") || "未知原因";
  return `网络请求失败（${reason}）。请检查网络连接、代理设置或 Base URL 后重试`;
}
