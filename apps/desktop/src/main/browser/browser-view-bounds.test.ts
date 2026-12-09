import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BrowserViewManager } from "./browser-view";

interface MockView {
  visible: boolean;
  bounds: Electron.Rectangle;
  setBounds(bounds: Electron.Rectangle): void;
  getBounds(): Electron.Rectangle;
  setVisible(visible: boolean): void;
  getVisible(): boolean;
}

const views: MockView[] = [];

vi.mock("./password-capture", () => ({ installPasswordCapture: vi.fn() }));
vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => (host.destroyed ? [] : [host]) },
  WebContentsView: class MockWebContentsView implements MockView {
    webContents = new Contents();
    visible = false;
    bounds: Electron.Rectangle = { x: 0, y: 0, width: 0, height: 0 };

    constructor() {
      views.push(this);
    }

    setBounds(bounds: Electron.Rectangle) {
      this.bounds = { ...bounds };
    }

    getBounds(): Electron.Rectangle {
      return { ...this.bounds };
    }

    setVisible(visible: boolean) {
      this.visible = visible;
    }

    getVisible(): boolean {
      return this.visible;
    }
  },
  shell: { openExternal: vi.fn() },
}));

const host = {
  destroyed: false,
  contentSize: [1440, 900] as [number, number],
  isDestroyed() {
    return host.destroyed;
  },
  getContentSize(): [number, number] {
    return host.contentSize;
  },
  contentView: {
    children: [] as unknown[],
    addChildView(view: unknown) {
      // children 被测试置空时（模拟拿不到 children 的 Electron 版本）不记录，避免 mock 自己抛错
      if (Array.isArray(this.children) && !this.children.includes(view)) this.children.push(view);
    },
    removeChildView(view: unknown) {
      this.children = this.children.filter((item) => item !== view);
    },
  },
};

class Contents extends EventEmitter {
  readonly id = views.length + 1;
  url = "about:blank";
  destroyed = false;
  readonly session = new EventEmitter();
  navigationHistory = {
    canGoBack: vi.fn(() => false),
    canGoForward: vi.fn(() => false),
    goBack: vi.fn(),
    goForward: vi.fn(),
  };
  loadURL = vi.fn(async (url: string) => {
    this.url = url;
  });
  reload = vi.fn();
  reloadIgnoringCache = vi.fn();
  stop = vi.fn();
  setWindowOpenHandler = vi.fn();
  debugger = { isAttached: () => false };

  getURL() {
    return this.url;
  }
  getTitle() {
    return this.url;
  }
  isDestroyed() {
    return this.destroyed;
  }
  setUserAgent() {}
  setZoomFactor() {}
  close() {
    this.destroyed = true;
  }
}

function createManager(): BrowserViewManager {
  const manager = new BrowserViewManager();
  manager.attachToWindow(host as unknown as Electron.BrowserWindow);
  return manager;
}

async function running(): Promise<{ manager: BrowserViewManager; view: MockView }> {
  const manager = createManager();
  await manager.ensureRunning();
  const view = views.at(-1);
  if (!view) throw new Error("没有创建 WebContentsView");
  return { manager, view };
}

beforeEach(() => {
  views.length = 0;
  host.destroyed = false;
  host.contentSize = [1440, 900];
  host.contentView.children = [];
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("BrowserViewManager applyBounds", () => {
  it("正常显示：挂回窗口、点亮视图，并按 minTop 钳制 y", async () => {
    const { manager, view } = await running();

    manager.setBounds({ x: 10, y: 0, width: 800, height: 600 });
    manager.setVisible(true);

    expect(host.contentView.children).toContain(view);
    expect(view.getVisible()).toBe(true);
    expect(view.getBounds()).toEqual({ x: 10, y: 40, width: 800, height: 600 });
    expect(manager.getStatus()).toMatchObject({ visible: true, pip: false, pipHidden: false });
  });

  it("画中画转入后台（hidden）后面板重新推可见：pipHidden 复位并把视图挂回主窗口", async () => {
    const { manager, view } = await running();
    manager.setBounds({ x: 0, y: 50, width: 800, height: 600 });
    manager.setVisible(true);

    // 模拟关闭悬浮窗（browser-pip.hidePip → ViewState.hidePip）：进入 hidden、面板暂时不接管
    (manager as unknown as { viewState: { hidePip(): void } }).viewState.hidePip();
    manager.setVisible(false);
    expect(manager.getStatus()).toMatchObject({ visible: false, pipHidden: true });
    expect(view.getVisible()).toBe(false);

    // 视图脱离窗口（悬浮窗关闭时摘除）
    host.contentView.children = [];

    // 面板重新展开（如文件弹窗恢复 setVisible(true) 或切回工作区推 bounds）
    manager.setBounds({ x: 0, y: 50, width: 900, height: 700 });
    manager.setVisible(true);

    expect(manager.getStatus()).toMatchObject({ visible: true, pip: false, pipHidden: false });
    expect(host.contentView.children).toContain(view);
    expect(view.getVisible()).toBe(true);
  });

  it("宿主窗口已销毁：不误报可见，并给出可读 error", async () => {
    const { manager, view } = await running();
    manager.setBounds({ x: 0, y: 50, width: 800, height: 600 });
    manager.setVisible(true);

    host.destroyed = true;
    manager.setVisible(true);

    expect(manager.getStatus().visible).toBe(false);
    expect(manager.getStatus().error).toContain("主窗口不可用");
    expect(view.getVisible()).toBe(false);
  });

  it("contentView.children 不可用时不熄灭视图（判断不了 ≠ 没挂上）", async () => {
    const { manager, view } = await running();
    // 某些 Electron 版本/竞态下 children 拿不到：不能据此报「未挂载」把页面藏起来
    (host.contentView as unknown as { children: unknown }).children = undefined;

    try {
      manager.setBounds({ x: 0, y: 50, width: 800, height: 600 });
      manager.setVisible(true);

      expect(manager.getStatus().visible).toBe(true);
      expect(manager.getStatus().error).toBeUndefined();
      expect(view.getVisible()).toBe(true);
    } finally {
      host.contentView.children = [];
    }
  });

  it("隐藏态保留真实尺寸（keepRenderedSize）", async () => {
    const { manager, view } = await running();
    manager.setBounds({ x: 0, y: 50, width: 800, height: 600 });
    manager.setVisible(true);
    expect(view.getBounds()).toEqual({ x: 0, y: 50, width: 800, height: 600 });

    manager.setBounds(null);
    manager.setVisible(false);

    expect(view.getVisible()).toBe(false);
    // 隐藏时不能把视图缩成 0×0，否则恢复后页面布局塌陷、截图拿空帧
    expect(view.getBounds()).toEqual({ x: 0, y: 50, width: 800, height: 600 });
  });
});
