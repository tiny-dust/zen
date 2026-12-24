import { createPinia, setActivePinia, type Pinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h } from "vue";

import {
  hasOpenOverlayLayer,
  useBrowserOverlayAutoGuard,
} from "@/composables/useBrowserOverlayAutoGuard";
import { useBrowserStore } from "@/stores/browser";

/**
 * 等 MutationObserver 投递 + 守卫的 rAF 合并调度跑完。
 * happy-dom 的观察回调走宏任务队列，单等 rAF 可能早于回调投递。
 */
async function flushFrames(count = 3): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
}

function appendLayer(markup: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = markup;
  const first = host.firstElementChild;
  document.body.appendChild(host);
  return first as HTMLElement;
}

describe("hasOpenOverlayLayer", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("无弹层时为 false", () => {
    expect(hasOpenOverlayLayer()).toBe(false);
  });

  it("打开中的 dialog / menu / popper 均算弹层", () => {
    expect(hasOpenOverlayLayer()).toBe(false);
    const dialog = appendLayer('<div role="dialog" data-state="open"></div>');
    expect(hasOpenOverlayLayer()).toBe(true);
    dialog.remove();

    const menu = appendLayer('<div role="menu"></div>');
    expect(hasOpenOverlayLayer()).toBe(true);
    menu.remove();

    appendLayer('<div data-reka-popper-content-wrapper=""><div role="listbox"></div></div>');
    expect(hasOpenOverlayLayer()).toBe(true);
  });

  it("只压制与浏览器相交的局部弹层，且按内容而非 Popper 包装节点测量", () => {
    const rect = { x: 300, y: 50, width: 200, height: 250 };
    const wrapper = appendLayer('<div data-reka-popper-content-wrapper><div role="dialog" data-slot="popover-content"></div></div>');
    const content = wrapper.firstElementChild as HTMLElement;
    wrapper.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
    content.getBoundingClientRect = () => new DOMRect(180, 55, 120, 80);
    expect(hasOpenOverlayLayer(document, rect)).toBe(false);
    content.getBoundingClientRect = () => new DOMRect(181, 55, 120, 80);
    expect(hasOpenOverlayLayer(document, rect)).toBe(true);
    wrapper.parentElement?.setAttribute("hidden", "");
    expect(hasOpenOverlayLayer(document, rect)).toBe(false);
  });

  it("全屏模态即使内容与浏览器不相交，也压制原生视图", () => {
    const rect = { x: 300, y: 50, width: 200, height: 250 };
    const dialog = appendLayer('<div role="dialog" aria-modal="true"></div>');
    dialog.getBoundingClientRect = () => new DOMRect(10, 10, 100, 100);
    expect(hasOpenOverlayLayer(document, rect)).toBe(true);
  });

  it("关闭态（data-state=closed）与 hidden 节点不算", () => {
    const closed = appendLayer('<div role="dialog" data-state="closed"></div>');
    expect(hasOpenOverlayLayer()).toBe(false);
    closed.remove();

    appendLayer('<div role="dialog" hidden></div>');
    expect(hasOpenOverlayLayer()).toBe(false);
  });

  it("输入框建议列表交由几何守卫判定，不触发全局压制", () => {
    appendLayer('<div role="listbox" data-browser-overlay-geometry></div>');
    expect(hasOpenOverlayLayer()).toBe(false);
  });

  it("节点脱离文档后不算", () => {
    const dialog = appendLayer('<div role="dialog"></div>');
    dialog.remove();
    expect(hasOpenOverlayLayer()).toBe(false);
  });
});

describe("useBrowserOverlayAutoGuard", () => {
  let unmount: (() => void) | undefined;
  let pinia: Pinia;

  beforeEach(() => {
    // happy-dom 的 MutationObserverListener 只用 WeakRef 保存通知函数，
    // GC 可能在两次 DOM 变动之间回收它。仅在本组测试中保留回调到卸载。
    vi.stubGlobal("WeakRef", class TestWeakRef<T extends object> extends WeakRef<T> {
      constructor(readonly target: T) {
        super(target);
      }
    });
    pinia = createPinia();
    setActivePinia(pinia);
  });

  afterEach(() => {
    unmount?.();
    unmount = undefined;
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("没有嵌入网页时，滚动不会重新扫描整个工作台", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp(defineComponent({ setup() {
      useBrowserOverlayAutoGuard();
      return () => h("div");
    } }));
    app.use(pinia);
    app.mount(host);
    unmount = () => app.unmount();
    await flushFrames();
    const scan = vi.spyOn(document, "querySelectorAll");
    try {
      window.dispatchEvent(new Event("scroll"));
      await flushFrames();
      expect(scan).not.toHaveBeenCalled();
      useBrowserStore().viewRect = { x: 2, y: 2, width: 200, height: 200 };
      await flushFrames();
      scan.mockClear();
      window.dispatchEvent(new Event("scroll"));
      await flushFrames();
      expect(scan).toHaveBeenCalledOnce();
    } finally {
      scan.mockRestore();
    }
  });

  it("弹层出现 → 压制原生视图；全部关闭 → 恢复", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp(
      defineComponent({
        setup() {
          useBrowserOverlayAutoGuard();
          return () => h("div", "app");
        },
      }),
    );
    app.use(pinia);
    app.mount(host);
    unmount = () => app.unmount();

    const browser = useBrowserStore();
    await flushFrames();
    expect(browser.overlayDepth).toBe(0);

    const dialog = appendLayer('<div role="dialog" data-state="open"></div>');
    await flushFrames();
    expect(browser.overlayDepth).toBe(1);

    // 第二个模态叠加不重复记账（已压制中）
    const menu = appendLayer('<div role="alertdialog"></div>');
    await flushFrames();
    expect(browser.overlayDepth).toBe(1);

    dialog.remove();
    await flushFrames();
    expect(browser.overlayDepth).toBe(1);

    menu.remove();
    await flushFrames();
    expect(browser.overlayDepth).toBe(0);
  });

  it("菜单重定位、浏览器区域变化和隐藏属性都会重新判定遮挡", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp(defineComponent({ setup() {
      useBrowserOverlayAutoGuard();
      return () => h("div");
    } }));
    app.use(pinia);
    app.mount(host);
    unmount = () => app.unmount();

    const browser = useBrowserStore();
    browser.viewRect = { x: 300, y: 50, width: 200, height: 250 };
    const wrapper = appendLayer('<div data-reka-popper-content-wrapper><div role="menu"></div></div>');
    const menu = wrapper.firstElementChild as HTMLElement;
    menu.getBoundingClientRect = () => new DOMRect(20, 100, 90, 30);
    await flushFrames();
    expect(browser.overlayDepth).toBe(0);

    menu.getBoundingClientRect = () => new DOMRect(320, 100, 90, 30);
    wrapper.style.transform = "translateX(300px)";
    await flushFrames();
    expect(browser.overlayDepth).toBe(1);

    browser.viewRect = { x: 450, y: 50, width: 200, height: 250 };
    await flushFrames();
    expect(browser.overlayDepth).toBe(0);

    browser.viewRect = { x: 300, y: 50, width: 200, height: 250 };
    await flushFrames();
    expect(browser.overlayDepth).toBe(1);
    wrapper.hidden = true;
    await flushFrames();
    expect(browser.overlayDepth).toBe(0);
  });

  it("关闭态切换（data-state=closed 属性变更）触发恢复", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp(
      defineComponent({
        setup() {
          useBrowserOverlayAutoGuard();
          return () => h("div", "app");
        },
      }),
    );
    app.use(pinia);
    app.mount(host);
    unmount = () => app.unmount();

    const browser = useBrowserStore();
    const dialog = appendLayer('<div role="dialog" data-state="open"></div>');
    await flushFrames();
    expect(browser.overlayDepth).toBe(1);

    dialog.setAttribute("data-state", "closed");
    await flushFrames();
    expect(browser.overlayDepth).toBe(0);
  });
});
