import { BrowserWindow } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Rect = { x: number; y: number; width: number; height: number };

/** 跨 vi.mock 工厂共享的可观测状态：工厂只在测试运行时读取，模块初始化阶段不碰 */
const shared: {
  windows: unknown[];
  views: unknown[];
  reports: Array<{ source: string; kind: string; message: string }>;
} = { windows: [], views: [], reports: [] };

vi.mock("electron", () => {
  /** 工厂在模块初始化前执行，不能 extends 外部导入的 EventEmitter：自带最小实现 */
  class Emitter {
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    on(event: string, cb: (...args: unknown[]) => void) {
      const list = this.listeners.get(event) ?? [];
      list.push(cb);
      this.listeners.set(event, list);
      return this;
    }
    once(event: string, cb: (...args: unknown[]) => void) {
      const wrap = (...args: unknown[]) => {
        this.off(event, wrap);
        cb(...args);
      };
      return this.on(event, wrap);
    }
    off(event: string, cb: (...args: unknown[]) => void) {
      this.listeners.set(
        event,
        (this.listeners.get(event) ?? []).filter((item) => item !== cb),
      );
      return this;
    }
    emit(event: string, ...args: unknown[]) {
      for (const cb of [...(this.listeners.get(event) ?? [])]) {
        cb(...args);
      }
      return true;
    }
  }

  class MockContents extends Emitter {
    id = 1;
    url = "about:blank";
    destroyed = false;
    session = new Emitter();
    navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack() {},
      goForward() {},
    };
    debugger = { isAttached: () => false };
    loadURL = async (url: string) => {
      this.url = url;
    };
    reload() {}
    reloadIgnoringCache() {}
    stop() {}
    setWindowOpenHandler() {}
    setUserAgent() {}
    setZoomFactor() {}
    getBackgroundThrottling() {
      return true;
    }
    setBackgroundThrottling() {}
    isLoadingMainFrame() {
      return false;
    }
    executeJavaScript = async () => undefined;
    getURL() {
      return this.url;
    }
    getTitle() {
      return this.url;
    }
    isDestroyed() {
      return this.destroyed;
    }
    close() {
      this.destroyed = true;
    }
  }

  class MockView {
    webContents = new MockContents();
    visible = false;
    bounds: Rect = { x: 0, y: 0, width: 0, height: 0 };

    constructor() {
      shared.views.push(this);
    }
    setBounds(bounds: Rect) {
      this.bounds = { ...bounds };
    }
    getBounds() {
      return { ...this.bounds };
    }
    setVisible(visible: boolean) {
      this.visible = visible;
    }
    getVisible() {
      return this.visible;
    }
  }

  class MockWindow extends Emitter {
    destroyed = false;
    children: unknown[] = [];
    contentSize: [number, number] = [1440, 900];
    webContents = { focus: () => undefined };
    contentView: {
      children: unknown[];
      addChildView(view: unknown): void;
      removeChildView(view: unknown): void;
    };

    constructor(options?: { width?: number; height?: number }) {
      super();
      if (options?.width && options?.height) {
        this.contentSize = [options.width, options.height];
      }
      const self = this;
      this.contentView = {
        get children() {
          return self.children;
        },
        addChildView(view: unknown) {
          if (!self.children.includes(view)) self.children.push(view);
        },
        removeChildView(view: unknown) {
          self.children = self.children.filter((item) => item !== view);
        },
      };
      shared.windows.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    getContentSize(): [number, number] {
      return this.contentSize;
    }
    getPosition(): [number, number] {
      return [0, 0];
    }
    isFocused() {
      return true;
    }
    focus() {}
    show() {}
    setAlwaysOnTop() {}
    setMenuBarVisibility() {}
    async loadURL() {}
    destroy() {
      this.destroyed = true;
      this.emit("closed");
    }
  }

  return {
    BrowserWindow: Object.assign(MockWindow, {
      getAllWindows: () => (shared.windows as MockWindow[]).filter((win) => !win.destroyed),
      fromWebContents: () => null,
    }),
    WebContentsView: MockView,
    shell: { openExternal: async () => undefined },
    session: { defaultSession: {} },
    ipcMain: { handle: () => undefined, on: () => undefined },
    app: { getVersion: () => "0.0.0-test" },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
  };
});

vi.mock("../error-reports", () => ({
  recordErrorReport: async (source: string, kind: string, message: string) => {
    shared.reports.push({ source, kind, message });
    return { record: { id: "report" }, deduplicated: false };
  },
  registerErrorReportsIpc: () => undefined,
}));
vi.mock("./password-capture", () => ({ installPasswordCapture: () => undefined }));
vi.mock("./passwords", () => ({ listStoredPasswords: () => [], revealPassword: async () => null }));
vi.mock("../cache-ipc", () => ({ screenshotCacheDir: () => "/tmp/zen-test-shots" }));
vi.mock("../zen-dir", () => ({
  loadBrowserSettings: async () => ({
    userAgent: "",
    zoomPercent: 100,
    autoFillPasswords: true,
    pipBounds: null,
  }),
  saveBrowserSettings: async () => ({
    userAgent: "",
    zoomPercent: 100,
    autoFillPasswords: true,
    pipBounds: null,
  }),
}));

import { sanitizeBrowserMessage } from "./error-report";
import {
  BrowserServiceRegistry,
  createScopeBrowserBridge,
  getBrowserRegistry,
  reportScopeBinding,
  shutdownBrowserService,
  type BrowserService,
} from "./service";

interface SurfaceApi {
  withAgentSurface<T>(run: () => Promise<T>): Promise<T>;
}

interface StateProbe {
  viewState: { pipWindow: Electron.BrowserWindow | null };
}

interface ViewProbe {
  visible: boolean;
  bounds: Rect;
  webContents: { destroyed: boolean; emit(event: string, ...args: unknown[]): boolean };
  getVisible(): boolean;
}

function childrenOf(win: Electron.BrowserWindow): unknown[] {
  return (win as unknown as { children: unknown[] }).children;
}

function latestView(): ViewProbe {
  const view = shared.views.at(-1);
  if (!view) throw new Error("没有创建 WebContentsView");
  return view as unknown as ViewProbe;
}

function surfaceOf(service: BrowserService): SurfaceApi {
  return service as unknown as SurfaceApi;
}

function stateOf(service: BrowserService): StateProbe {
  return service as unknown as StateProbe;
}

async function startVisible(
  service: BrowserService,
  host: Electron.BrowserWindow,
): Promise<ViewProbe> {
  service.attachToWindow(host);
  await service.ensureRunning();
  service.setBounds({ x: 0, y: 60, width: 800, height: 600 });
  service.setVisible(true);
  return latestView();
}

beforeEach(() => {
  shared.windows.length = 0;
  shared.views.length = 0;
  shared.reports.length = 0;
  shutdownBrowserService();
});

describe("截图表面（withAgentSurface）与状态机", () => {
  it("截图期间进入画中画：结束后挂到悬浮窗，而不是旧宿主", async () => {
    const registry = new BrowserServiceRegistry();
    const service = registry.bindScope("ws-a");
    const host = new BrowserWindow({ width: 1440, height: 900 });
    service.attachToWindow(host);
    await service.ensureRunning();
    service.setBounds({ x: 0, y: 60, width: 800, height: 600 });
    service.setVisible(false);
    const view = latestView();

    await surfaceOf(service).withAgentSurface(async () => {
      await service.enterPip();
      return null;
    });

    const pip = stateOf(service).viewState.pipWindow;
    expect(pip).not.toBeNull();
    if (!pip) throw new Error("没有创建画中画窗口");
    expect(childrenOf(pip)).toContain(view);
    expect(childrenOf(host)).not.toContain(view);
    expect(service.getStatus()).toMatchObject({ visible: true, pip: true });
  });

  it("系统弹窗压制期间截图不点亮视图，也不把视图摘出窗口", async () => {
    const registry = new BrowserServiceRegistry();
    const service = registry.bindScope("ws-a");
    const host = new BrowserWindow({ width: 1440, height: 900 });
    await startVisible(service, host);
    service.setVisible(false);
    const view = latestView();
    const childrenBefore = [...childrenOf(host)];

    const restore = service.hideForDialog();
    let visibleInside: boolean | null = null;
    await surfaceOf(service).withAgentSurface(async () => {
      visibleInside = view.getVisible();
      return null;
    });
    restore();

    expect(visibleInside).toBe(false);
    expect(view.getVisible()).toBe(false);
    expect(childrenOf(host)).toEqual(childrenBefore);
  });

  it("面板可见时截图直接执行，不改变视图归属", async () => {
    const registry = new BrowserServiceRegistry();
    const service = registry.bindScope("ws-a");
    const host = new BrowserWindow({ width: 1440, height: 900 });
    await startVisible(service, host);
    const view = latestView();
    const childrenBefore = [...childrenOf(host)];

    await surfaceOf(service).withAgentSurface(async () => null);

    expect(childrenOf(host)).toEqual(childrenBefore);
    expect(view.getVisible()).toBe(true);
  });
});

describe("生命周期：渲染层崩溃恢复不销毁页面", () => {
  it("releaseUiBinding 后页面仍存活，重新 attach 后还是同一个视图", async () => {
    const registry = new BrowserServiceRegistry();
    const service = registry.bindScope("ws-a");
    const host = new BrowserWindow({ width: 1440, height: 900 });
    await startVisible(service, host);
    const viewCount = shared.views.length;
    const pageId = service.getStatus().pageId;

    registry.releaseUiBindings();
    expect(service.getStatus()).toMatchObject({
      pageAlive: true,
      visible: false,
      hiddenReason: "hidden",
    });

    const rebuiltHost = new BrowserWindow({ width: 1280, height: 800 });
    service.attachToWindow(rebuiltHost);
    expect(service.getStatus().pageId).toBe(pageId);
    expect(shared.views.length).toBe(viewCount);

    service.setBounds({ x: 0, y: 60, width: 700, height: 500 });
    service.setVisible(true);
    expect(service.getStatus()).toMatchObject({ visible: true, attached: true });
    expect(childrenOf(rebuiltHost)).toContain(shared.views.at(-1));
  });

  it("非活动工作区的页面不会被恢复到主窗口显示", async () => {
    const registry = new BrowserServiceRegistry();
    const active = registry.bindScope("ws-a");
    const host = new BrowserWindow({ width: 1440, height: 900 });
    await startVisible(active, host);
    const view = latestView();

    registry.bindScope("ws-b");
    registry.releaseUiBindings();

    expect(registry.statusFor("ws-a")).toMatchObject({
      pageAlive: true,
      attached: false,
      hiddenReason: "other-workspace",
    });

    // 界面重建后重新 attach 宿主：非活动工作区仍然保持隐藏
    const rebuiltHost = new BrowserWindow({ width: 1280, height: 800 });
    active.attachToWindow(rebuiltHost);
    expect(active.getStatus().visible).toBe(false);
    expect(view.getVisible()).toBe(false);
  });

  it("agent 桥每次调用解析当前注册表（崩溃重建后不操作已 dispose 的实例）", async () => {
    const first = getBrowserRegistry().forScope("ws-a");
    shutdownBrowserService();
    const bridge = createScopeBrowserBridge("ws-a");
    const second = getBrowserRegistry().forScope("ws-a");
    expect(second).not.toBe(first);

    // 没有窗口：ensureRunning 会在 second 上失败，first 完全没被触碰
    await bridge.ensureRunning();
    expect(second.getStatus().state).toBe("error");
    expect(first.getStatus().state).toBe("stopped");
  });
});

describe("画中画归属与 scope 绑定采集", () => {
  it("画中画窗口只归属自己的服务（bind-scope 守卫的依据）", async () => {
    const registry = new BrowserServiceRegistry();
    const service = registry.bindScope("ws-a");
    const host = new BrowserWindow({ width: 1440, height: 900 });
    await startVisible(service, host);
    await service.enterPip();
    const pip = stateOf(service).viewState.pipWindow;

    expect(registry.serviceOwningPipWindow(pip)).toBe(service);
    expect(registry.serviceOwningPipWindow(host)).toBeNull();
  });

  it("scope 绑定采集只记 key 与 sender 类型", () => {
    reportScopeBinding("ws-a", "ws-b", true);
    const report = shared.reports.find((item) => item.kind === "browser-scope-bind");
    expect(report?.source).toBe("main");
    expect(report?.message).toContain("ws-a → ws-b");
    expect(report?.message).toContain("sender=main");

    reportScopeBinding("ws-b", "ws-b", true);
    expect(shared.reports.filter((item) => item.kind === "browser-scope-bind")).toHaveLength(1);
  });
});

describe("异常采集", () => {
  it("guest 崩溃写 browser-crash，只带 reason/exitCode", async () => {
    const registry = new BrowserServiceRegistry();
    const service = registry.bindScope("ws-a");
    const host = new BrowserWindow({ width: 1440, height: 900 });
    await startVisible(service, host);
    const view = latestView();

    view.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 9 });

    const report = shared.reports.find((item) => item.kind === "browser-crash");
    expect(report?.message).toContain("reason=crashed");
    expect(report?.message).toContain("exitCode=9");
    expect(report?.message).not.toContain("http");
    expect(report?.message.length).toBeLessThanOrEqual(200);
    expect(service.getStatus()).toMatchObject({ pageAlive: false, hiddenReason: "crashed" });
  });

  it("宿主丢失时写 browser-mount-failed（no-window），并如实报错", async () => {
    const registry = new BrowserServiceRegistry();
    const service = registry.bindScope("ws-a");
    const host = new BrowserWindow({ width: 1440, height: 900 });
    await startVisible(service, host);

    host.destroy();
    service.setVisible(true);

    expect(shared.reports.map((item) => item.message)).toContain(
      "内嵌浏览器视图挂载失败：no-window",
    );
    expect(service.getStatus()).toMatchObject({ visible: false, hiddenReason: "no-window" });
  });

  it("上报消息去掉 URL 查询串并截断到 200 字", () => {
    expect(sanitizeBrowserMessage("打开 https://a.test/p?token=1#x 失败")).toBe(
      "打开 https://a.test/p 失败",
    );
    expect(sanitizeBrowserMessage("x".repeat(300)).length).toBe(200);
  });
});
