import { onBeforeUnmount, onMounted, watch } from "vue";

import { useBrowserStore } from "@/stores/browser";

const POPPER = "[data-reka-popper-content-wrapper]";
const MODAL = '[role="dialog"], [role="alertdialog"]';
const OVERLAY_SELECTOR = [MODAL, '[role="menu"]', '[role="listbox"]', POPPER].join(",");

type ViewRect = { x: number; y: number; width: number; height: number };

/** 全屏模态需要隔离原生视图；局部弹层仅在实际遮挡原生视图时压制。 */
export function hasOpenOverlayLayer(root: ParentNode = document, viewRect?: ViewRect | null): boolean {
  for (const candidate of root.querySelectorAll(OVERLAY_SELECTOR)) {
    // Reka 的定位包装层并不是用户看到的弹层，可能比内容大。
    const element = candidate.matches(POPPER) ? candidate.firstElementChild : candidate;
    if (!element?.isConnected || element.closest('[hidden], [data-state="closed"], [data-browser-overlay-geometry]')) {
      continue;
    }
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") continue;
    if (element.getAttribute("aria-modal") === "true" || (
      element.matches(MODAL) && element.getAttribute("aria-modal") !== "false" && !element.closest(POPPER)
    )) return true;
    // 无参数时只检测弹层状态；运行时显式传入 null 表示没有嵌入视图。
    if (viewRect === undefined) return true;
    if (!viewRect) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && rect.left < viewRect.x + viewRect.width &&
      rect.right > viewRect.x && rect.top < viewRect.y + viewRect.height && rect.bottom > viewRect.y) return true;
  }
  return false;
}

export function useBrowserOverlayAutoGuard(): void {
  const browser = useBrowserStore();
  let observer: MutationObserver | null = null;
  let frame = 0;
  let active = false;

  function sync(): void {
    const open = hasOpenOverlayLayer(document, browser.viewRect);
    if (open === active) return;
    active = open;
    if (open) browser.beginOverlay();
    else browser.endOverlay();
  }

  function schedule(): void {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      sync();
    });
  }

  // 没有嵌入网页时，滚动和过渡不会改变遮挡关系。保留 DOM 变更检查，
  // 以便先打开的模态仍能压制随后挂载的原生视图。
  function onGeometryChange() {
    if (browser.viewRect) schedule();
  }

  // 只跟踪坐标变化，避免恢复时用同一几何反复触发检查。
  watch(() => {
    const rect = browser.viewRect;
    return rect ? `${rect.x},${rect.y},${rect.width},${rect.height}` : "";
  }, () => { if (observer) schedule(); }, { flush: "post" });

  onMounted(() => {
    if (typeof MutationObserver !== "function") return;
    observer = new MutationObserver((changes) => {
      // Floating UI 可只改 wrapper 的 transform，既不调整尺寸也不触发视口 resize。
      if (changes.some(({ attributeName, target }) =>
        attributeName !== "style" || (target instanceof Element && target.matches(OVERLAY_SELECTOR))
      )) schedule();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state", "hidden", "aria-modal", "style"],
    });
    window.addEventListener("resize", onGeometryChange);
    window.addEventListener("scroll", onGeometryChange, true);
    document.addEventListener("animationend", onGeometryChange, true);
    document.addEventListener("transitionend", onGeometryChange, true);
    schedule();
  });

  onBeforeUnmount(() => {
    if (observer) {
      observer.disconnect();
      observer = null;
      window.removeEventListener("resize", onGeometryChange);
      window.removeEventListener("scroll", onGeometryChange, true);
      document.removeEventListener("animationend", onGeometryChange, true);
      document.removeEventListener("transitionend", onGeometryChange, true);
    }
    if (frame) cancelAnimationFrame(frame);
    if (active) browser.endOverlay();
  });
}
