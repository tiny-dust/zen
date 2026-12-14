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
  clearPasswords: vi.fn(() => true),
  listStoredPasswords: vi.fn(() => []),
  removePassword: vi.fn(() => true),
  revealPassword: vi.fn(async () => null),
  upsertPasswords: vi.fn(async () => ({ imported: 0, skipped: 0 })),
}));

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
