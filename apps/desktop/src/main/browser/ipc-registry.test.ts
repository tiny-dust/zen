import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import type { BrowserStatus } from "@vela/shared";

/**
 * 崩溃恢复（shutdownBrowserService → 懒建新注册表）后，IPC 必须操作「当前」注册表：
 * 旧实现把 registry 引用捕获在闭包里，恢复后 UI 查的是已 dispose 的实例，
 * 而 agent 在新实例开页面 → 「提示已打开但看不到内容」。
 */
const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  BrowserWindow: {
    fromWebContents: () => null,
    getAllWindows: () => [],
  },
  WebContentsView: class MockWebContentsView {},
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
      handlers.set(channel, listener);
    },
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
  shell: { openExternal: vi.fn() },
  app: { getPath: () => "/tmp/zen-browser-test" },
  dialog: { showMessageBox: vi.fn(), showErrorBox: vi.fn() },
  session: { defaultSession: {} },
}));
vi.mock("./password-capture", () => ({ installPasswordCapture: vi.fn() }));
vi.mock("../zen-dir", () => ({
  loadBrowserSettings: vi.fn(async () => ({
    userAgent: "",
    zoomPercent: 100,
    autoFillPasswords: true,
    pipBounds: null,
  })),
  saveBrowserSettings: vi.fn(async () => ({
    userAgent: "",
    zoomPercent: 100,
    autoFillPasswords: true,
    pipBounds: null,
  })),
}));
vi.mock("../workspace-db", () => ({ getWorkspace: vi.fn(() => null) }));
vi.mock("../dialog-safe", () => ({
  showOpenDialogSafe: vi.fn(async () => ({ canceled: true, filePaths: [] })),
}));
vi.mock("./element-source", () => ({ resolveElementSourceFiles: vi.fn(async () => []) }));
vi.mock("./import", () => ({
  importBookmarks: vi.fn(async () => ({ ok: true, bookmarks: [] })),
  importHistory: vi.fn(async () => ({ ok: true, entries: [] })),
  listImportSources: vi.fn(() => []),
  parsePasswordCsv: vi.fn(() => ({ ok: true, rows: [], skipped: 0 })),
}));
vi.mock("./native-passwords", () => ({
  importNativePasswords: vi.fn(async () => ({ ok: false, skipped: 0 })),
}));
vi.mock("./passwords", () => ({
  autofillPreference: vi.fn((_scope: string, fallback: boolean) => fallback),
  setAutofillPreference: vi.fn(),
  clearPasswords: vi.fn(() => true),
  listStoredPasswords: vi.fn(() => []),
  removePassword: vi.fn(() => true),
  revealPassword: vi.fn(async () => null),
  upsertPasswords: vi.fn(async () => ({ imported: 0, skipped: 0 })),
}));

import { BrowserWindow } from "electron";
import { setBrowserHostWindowProvider } from "./host-window";
import { registerBrowserIpc } from "./ipc";
import {
  BrowserServiceRegistry,
  getBrowserRegistry,
  resetBrowserRegistrySetups,
  setBrowserRegistryFactory,
  shutdownBrowserService,
} from "./service";

class SpyRegistry extends BrowserServiceRegistry {
  statusForCalls = 0;

  override statusFor(key?: unknown) {
    this.statusForCalls += 1;
    return super.statusFor(key);
  }
}

let instances: SpyRegistry[] = [];

function invoke(channel: string, ...args: unknown[]): unknown {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`未注册的 IPC: ${channel}`);
  return handler({}, ...args);
}

async function status(channel: string, scope: string): Promise<BrowserStatus> {
  return (await invoke(channel, scope)) as BrowserStatus;
}

beforeEach(() => {
  handlers.clear();
  instances = [];
  shutdownBrowserService();
  // 每次重放注册表级配置，保证「新实例」拿到本轮注册的 setup
  resetBrowserRegistrySetups();
  setBrowserRegistryFactory(() => {
    const registry = new SpyRegistry();
    instances.push(registry);
    return registry;
  });
  registerBrowserIpc(() => undefined);
});

describe("浏览器 IPC 与注册表生命周期", () => {
  it("批注帧仅交给主窗口顶层与当前工作区，切标签后丢弃迟到的内容", async () => {
    await status("browser:bind-scope", "ws-a");
    const sender = { mainFrame: {} };
    const win = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const fromSender = vi.spyOn(BrowserWindow, "fromWebContents").mockReturnValue(win);
    setBrowserHostWindowProvider(() => win);
    const read = handlers.get("browser:annotation-frame")!;
    const event = { sender, senderFrame: sender.mainFrame };
    const frame = { pageId: "1", url: "https://example.test", image: "data:image/png;base64,aW1hZ2U=", scrollY: 0, viewportWidth: 800, viewportHeight: 600 };
    const tab = getBrowserRegistry().forScope("ws-a");
    const capture = vi.spyOn(tab, "annotationFrame").mockResolvedValue(frame);
    try {
      await expect(read({ sender, senderFrame: {} }, undefined, "ws-a")).rejects.toThrow("工作区已切换");
      await expect(read(event, undefined, "ws-b")).rejects.toThrow("工作区已切换");
      expect(capture).not.toHaveBeenCalled();
      await expect(read(event, undefined, "ws-a")).resolves.toEqual(frame);
      const stale = read(event, undefined, "ws-a");
      getBrowserRegistry().newTab("ws-a");
      await expect(stale).rejects.toThrow("标签页已切换");
    } finally {
      setBrowserHostWindowProvider(null);
      fromSender.mockRestore();
      capture.mockRestore();
    }
  });

  it("拒绝过期的密码 IPC，并丢弃切区后才完成的解密和导入", async () => {
    const vault = await import("./passwords");
    const importer = await import("./native-passwords");
    await status("browser:bind-scope", "ws-a");
    vi.mocked(vault.revealPassword).mockResolvedValueOnce("dummy");
    vi.mocked(importer.importNativePasswords).mockResolvedValueOnce({ ok: true, rows: [], skipped: 0 });
    const reveal = invoke("browser:passwords-reveal", "p1", "ws-a");
    const importing = invoke("browser:import-passwords-source", "chrome", "ws-a");
    invoke("browser:bind-scope", "ws-b");
    expect(await reveal).toBeNull();
    expect(await importing).toMatchObject({ canceled: true });
    expect(vault.upsertPasswords).not.toHaveBeenCalled();
    expect(invoke("browser:passwords-clear", "ws-a")).toBe(false);
    expect(invoke("browser:passwords-remove", "p1", "ws-a")).toBe(false);
    expect(invoke("browser:passwords-fill", "p1", "ws-a")).toMatchObject({ ok: false });
    expect(vault.clearPasswords).not.toHaveBeenCalled();
    expect(vault.removePassword).not.toHaveBeenCalled();
    invoke("browser:passwords-list", "ws-b");
    expect(vault.listStoredPasswords).toHaveBeenLastCalledWith("ws-b");
    await invoke("browser:set-settings", { autoFillPasswords: false }, "ws-b");
    expect(vault.setAutofillPreference).toHaveBeenCalledWith("ws-b", false);
  });

  it("标签操作按工作区路由，关闭活动标签时选中相邻页，关闭最后一页后生成空页", async () => {
    const first = await status("browser:bind-scope", "ws-a");
    const second = await status("browser:new-tab", "ws-a");
    const third = await status("browser:new-tab", "ws-a");
    expect(third.tabs?.map((tab) => tab.id)).toEqual([first.activeTabId, second.activeTabId, third.activeTabId]);
    expect(invoke("browser:select-tab", second.activeTabId, "ws-a")).toMatchObject({ activeTabId: second.activeTabId });
    expect(invoke("browser:close-tab", second.activeTabId, "ws-a")).toMatchObject({ activeTabId: third.activeTabId });
    const other = await status("browser:bind-scope", "ws-b");
    await invoke("browser:set-bounds", { x: 0, y: 0, width: 400, height: 500 }, true, "ws-a");
    expect(getBrowserRegistry().forScope("ws-a").debugInfo().wantVisible).toBe(false);
    invoke("browser:close-tab", first.activeTabId, "ws-a");
    expect(await status("browser:status", "ws-b")).toMatchObject({ activeTabId: other.activeTabId });
    expect((await status("browser:bind-scope", "ws-a")).tabs).toHaveLength(2);
    invoke("browser:close-tab", third.activeTabId, "ws-a");
    const blank = invoke("browser:close-tab", first.activeTabId, "ws-a") as BrowserStatus;
    expect(blank.activeTabId).not.toBe(first.activeTabId);
    expect(blank.tabs).toEqual([{ id: blank.activeTabId, title: "", url: "" }]);
  });

  it("shutdownBrowserService 之后 IPC 操作的是新注册表（旧实例不再被查询）", () => {
    const first = getBrowserRegistry() as SpyRegistry;
    invoke("browser:status", "ws-a");
    expect(first.statusForCalls).toBe(1);

    shutdownBrowserService();
    const second = getBrowserRegistry() as SpyRegistry;
    expect(second).not.toBe(first);

    invoke("browser:status", "ws-a");
    expect(second.statusForCalls).toBe(1);
    // 旧实例已 dispose：不再被任何 IPC 触达
    expect(first.statusForCalls).toBe(1);
  });

  it("恢复后的新注册表重放 sink / 元素解析器 / 全局设置", async () => {
    const zenDir = await import("../zen-dir");
    (zenDir.loadBrowserSettings as unknown as Mock).mockResolvedValue({
      userAgent: "zen-test-ua",
      zoomPercent: 125,
      autoFillPasswords: false,
      pipBounds: null,
    });

    shutdownBrowserService();
    const fresh = getBrowserRegistry();
    const internals = fresh as unknown as {
      statusSink: unknown;
      pickSink: unknown;
      elementSourceResolver: unknown;
      settings: { userAgent: string; zoomPercent: number } | null;
    };

    expect(internals.statusSink).toBeTypeOf("function");
    expect(internals.pickSink).toBeTypeOf("function");
    expect(internals.elementSourceResolver).toBeTypeOf("function");
    await vi.waitFor(() => {
      expect(internals.settings).toMatchObject({ userAgent: "zen-test-ua", zoomPercent: 125 });
    });
  });

  it("bind-scope 幂等：同一 scope 重复绑定状态不变，activeScope 跟着走", async () => {
    const bound = await status("browser:bind-scope", "ws-a");
    expect(bound).toMatchObject({ state: "stopped", activeScope: "ws-a" });

    const again = await status("browser:bind-scope", "ws-a");
    expect(again).toMatchObject({ state: "stopped", activeScope: "ws-a" });
    expect(await status("browser:status", "ws-a")).toMatchObject({
      pageAlive: false,
      attached: false,
      hiddenReason: null,
      activeScope: "ws-a",
    });
  });

  it("browser:stop 后状态按「无页面」如实收口", async () => {
    await status("browser:bind-scope", "ws-a");

    const stopped = await status("browser:stop", "ws-a");

    expect(stopped).toMatchObject({
      state: "stopped",
      pageAlive: false,
      attached: false,
      hiddenReason: null,
      activeScope: "ws-a",
    });
    expect(instances).toHaveLength(1);
  });
});
