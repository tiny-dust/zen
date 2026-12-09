import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BrowserServiceRegistry } from "./service";
import { BrowserViewManager } from "./browser-view";

interface MockView {
  webContents: Contents;
  visible: boolean;
  bounds: Electron.Rectangle;
  setBounds(bounds: Electron.Rectangle): void;
  getBounds(): Electron.Rectangle;
  setVisible(visible: boolean): void;
  getVisible(): boolean;
}

const views: MockView[] = [];

vi.mock("./password-capture", () => ({ installPasswordCapture: vi.fn() }));
vi.mock("./passwords", () => ({
  listStoredPasswords: () => [],
  revealPassword: async () => null,
}));
vi.mock("../zen-dir", () => ({
  loadBrowserSettings: vi.fn(),
  saveBrowserSettings: vi.fn(),
}));
vi.mock("electron", () => ({
  BrowserWindow: {
    getAllWindows: () => (host.destroyed ? [] : [host]),
    fromWebContents: () => null,
  },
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

describe("BrowserStatus 可见性诊断（browser-view）", () => {
  it("正常挂载可见：pageAlive/attached 为 true，hiddenReason 为 null", async () => {
    const { manager } = await running();

    manager.setBounds({ x: 10, y: 60, width: 800, height: 600 });
    manager.setVisible(true);

    expect(manager.getStatus()).toMatchObject({
      state: "running",
      visible: true,
      pageAlive: true,
      attached: true,
      hiddenReason: null,
    });
  });

  it("面板没推几何（视图隐藏）：hiddenReason=hidden，attached=false", async () => {
    const { manager } = await running();

    // agent 后台启动：没有 bounds，wantVisible 被强制 false
    expect(manager.getStatus()).toMatchObject({
      pageAlive: true,
      attached: false,
      hiddenReason: "hidden",
    });

    manager.setBounds({ x: 0, y: 60, width: 800, height: 600 });
    manager.setVisible(false);
    expect(manager.getStatus()).toMatchObject({ attached: false, hiddenReason: "hidden" });
  });

  it("宿主窗口不可用：hiddenReason=no-window，attached=false", async () => {
    const { manager } = await running();
    manager.setBounds({ x: 0, y: 60, width: 800, height: 600 });
    manager.setVisible(true);

    host.destroyed = true;
    manager.setVisible(true);

    expect(manager.getStatus()).toMatchObject({
      pageAlive: true,
      attached: false,
      hiddenReason: "no-window",
      visible: false,
    });
  });

  it("视图被摘出窗口（仍存活）：hiddenReason=detached", async () => {
    const { manager } = await running();
    manager.setBounds({ x: 0, y: 60, width: 800, height: 600 });
    manager.setVisible(true);
    expect(manager.getStatus().attached).toBe(true);

    // 模拟 agent 渲染路径把视图摘下后没挂回
    host.contentView.children = [];

    expect(manager.getStatus()).toMatchObject({
      pageAlive: true,
      attached: false,
      hiddenReason: "detached",
    });
  });

  it("渲染进程崩溃：pageAlive=false，hiddenReason=crashed", async () => {
    const { manager, view } = await running();
    manager.setBounds({ x: 0, y: 60, width: 800, height: 600 });
    manager.setVisible(true);

    view.webContents.emit("render-process-gone", {}, { reason: "crashed" });

    expect(manager.getStatus()).toMatchObject({
      state: "error",
      pageAlive: false,
      attached: false,
      hiddenReason: "crashed",
    });
  });

  it("重启后崩溃标记不残留：正常运行时 hiddenReason 回到 null", async () => {
    const { manager, view } = await running();
    view.webContents.emit("render-process-gone", {}, { reason: "crashed" });
    expect(manager.getStatus().hiddenReason).toBe("crashed");

    await manager.ensureRunning();
    manager.setBounds({ x: 0, y: 60, width: 800, height: 600 });
    manager.setVisible(true);

    expect(manager.getStatus()).toMatchObject({
      pageAlive: true,
      attached: true,
      hiddenReason: null,
    });
  });

  it("挂载状态判断不了（拿不到 children）：不报 attached=true，hiddenReason=null", async () => {
    const { manager } = await running();
    manager.setBounds({ x: 0, y: 60, width: 800, height: 600 });
    manager.setVisible(true);

    try {
      (host.contentView as unknown as { children: unknown }).children = undefined;
      expect(manager.getStatus()).toMatchObject({
        pageAlive: true,
        attached: false,
        hiddenReason: null,
      });
    } finally {
      host.contentView.children = [];
    }
  });

  it("没有页面（stopped）：pageAlive=false，hiddenReason=null（不猜原因）", () => {
    const manager = createManager();
    expect(manager.getStatus()).toMatchObject({
      state: "stopped",
      pageAlive: false,
      attached: false,
      hiddenReason: null,
    });
  });
});

describe("BrowserStatus 注册表级诊断", () => {
  it("非活动工作区的存活页面标注 other-workspace，并给出真实 activeScope", async () => {
    const registry = new BrowserServiceRegistry();
    const service = registry.bindScope("ws-a");
    service.attachToWindow(host as unknown as Electron.BrowserWindow);
    await service.ensureRunning();
    service.setBounds({ x: 0, y: 60, width: 800, height: 600 });
    service.setVisible(true);
    expect(registry.statusFor("ws-a")).toMatchObject({
      attached: true,
      hiddenReason: null,
      activeScope: "ws-a",
    });

    registry.bindScope("ws-b");

    expect(registry.statusFor("ws-a")).toMatchObject({
      pageAlive: true,
      attached: false,
      hiddenReason: "other-workspace",
      activeScope: "ws-b",
    });
  });
});
