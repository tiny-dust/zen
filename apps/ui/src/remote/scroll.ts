/**
 * 会话打开后把阅读位置贴到最新消息。
 * Markdown、代码高亮、字体和图片都会在首帧之后继续长高，所以用 ResizeObserver 跟随消息体高度；
 * 用户主动上翻（isPinned 变 false）或超过时限就停手，避免抢滚动。
 */
export function pinToBottom(
  scroller: HTMLElement | null,
  options: { content?: HTMLElement | null; maxMs?: number; isPinned?: () => boolean } = {},
) {
  if (!scroller) return () => undefined;
  const content = options.content ?? scroller;
  const maxMs = options.maxMs ?? 10_000;
  const isPinned = options.isPinned ?? (() => true);
  const apply = () => {
    if (isPinned()) scroller.scrollTop = scroller.scrollHeight;
  };
  apply();

  // 高度变化（字体、代码高亮）和 DOM 追加（消息分批渲染）都要重新贴底。
  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(apply);
  resize?.observe(content);
  const mutations = typeof MutationObserver === "undefined" ? null : new MutationObserver(apply);
  mutations?.observe(content, { childList: true, subtree: true, characterData: true });
  const timer = setTimeout(() => {
    resize?.disconnect();
    mutations?.disconnect();
  }, maxMs);

  return () => {
    clearTimeout(timer);
    resize?.disconnect();
    mutations?.disconnect();
  };
}
