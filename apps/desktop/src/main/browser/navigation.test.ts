import { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import { BrowserService, BrowserServiceRegistry } from "./service";

const mocks = vi.hoisted(() => ({ openExternal: vi.fn() }));

vi.mock("./password-capture", () => ({ installPasswordCapture: vi.fn() }));
vi.mock("./passwords", () => ({ listStoredPasswords: () => [], revealPassword: vi.fn() }));
vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [host] },
  WebContentsView: class {
    webContents = new Contents();
    setVisible() {}
  },
  shell: { openExternal: mocks.openExternal },
}));

const host = {
  isDestroyed: () => false,
  contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
};

const views: Contents[] = [];
class Contents extends EventEmitter {
  readonly id = views.length + 1;
  url = "about:blank";
  destroyed = false;
  readonly session = new EventEmitter();
  navigationHistory = {
    canGoBack: vi.fn(() => true),
    canGoForward: vi.fn(() => true),
    goBack: vi.fn(),
    goForward: vi.fn(),
  };
  loadURL = vi.fn(async (url: string) => {
    this.start(url);
    this.finish(url);
  });
  reload = vi.fn();
  reloadIgnoringCache = vi.fn();
  stop = vi.fn();
  setWindowOpenHandler = vi.fn<(handler: (details: Partial<Electron.HandlerDetails>) => { action: string }) => void>();
  debugger = { isAttached: () => false };

  constructor() {
    super();
    views.push(this);
  }

  getURL() { return this.url; }
  getTitle() { return this.url; }
  isDestroyed() { return this.destroyed; }
  setUserAgent() {}
  setZoomFactor() {}
  close() { this.destroyed = true; }

  start(url: string, isSameDocument = false) {
    this.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument }, url, isSameDocument, true);
  }

  finish(url: string) {
    this.url = url;
    this.emit("did-navigate", {}, url);
    this.emit("did-frame-finish-load", {}, true);
    this.emit("did-finish-load");
  }

  fail(url: string, code: number, description: string, main = true) {
    this.emit("did-fail-load", {}, code, description, url, main);
  }
}

async function running() {
  const service = new BrowserService("navigation-test");
  await service.ensureRunning();
  const wc = views.at(-1);
  if (!wc) throw new Error("No browser view was created");
  wc.loadURL.mockClear();
  return { service, wc };
}

function deferred() {
  let resolve = () => {};
  let reject = (_error: Error) => {};
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  views.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  mocks.openExternal.mockClear();
});

describe("browser navigation", () => {
  it("promptly cancels an older open in flight and ignores its late failure", async () => {
    vi.useFakeTimers();
    const { service, wc } = await running();
    const oldLoad = deferred();
    const oldUrl = "http://localhost:4100/old";
    const newUrl = "https://example.test/new";
    wc.loadURL.mockImplementationOnce((url) => {
      wc.start(url);
      return oldLoad.promise;
    }).mockImplementationOnce(async (url) => {
      wc.start(url);
      wc.finish(url);
    });

    const old = service.open(oldUrl);
    await vi.advanceTimersByTimeAsync(0);
    expect(wc.loadURL).toHaveBeenCalledWith(oldUrl);
    const next = service.open(newUrl);
    const result = Promise.race([old, new Promise((resolve) => setTimeout(() => resolve("pending"), 1))]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ ok: false, cancelled: true });
    expect(wc.stop).toHaveBeenCalledOnce();
    expect(await next).toMatchObject({ ok: true, url: newUrl });

    wc.fail(oldUrl, -102, "ERR_CONNECTION_REFUSED");
    oldLoad.reject(new Error("ERR_CONNECTION_REFUSED"));
    await vi.advanceTimersByTimeAsync(0);
    expect(wc.loadURL.mock.calls).toEqual([[oldUrl], [newUrl]]);
    expect(service.getStatus()).toMatchObject({ url: newUrl, error: undefined });
  });

  it("counts startup and every attempt in one 15-second budget and stops the load", async () => {
    vi.useFakeTimers();
    const { service, wc } = await running();
    const startup = deferred();
    vi.spyOn(service, "ensureRunning").mockImplementation(async () => {
      await startup.promise;
      return service.getStatus();
    });
    wc.loadURL.mockImplementationOnce(async () => { throw new Error("ERR_CONNECTION_REFUSED"); });
    wc.loadURL.mockImplementation(() => new Promise(() => {}));

    const result = service.open("http://localhost:4100/a");
    await vi.advanceTimersByTimeAsync(10_000);
    startup.resolve();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(wc.stop).not.toHaveBeenCalled();
    const completed = Promise.race([result, new Promise((resolve) => setTimeout(() => resolve("pending"), 2))]);
    await vi.advanceTimersByTimeAsync(2);
    expect(await completed).toMatchObject({ ok: false, error: expect.stringContaining("超时") });
    expect(wc.stop).toHaveBeenCalledOnce();
    expect(wc.loadURL.mock.calls).toEqual([["http://localhost:4100/a"], ["http://127.0.0.1:4100/a"]]);
  });

  it("does not dispatch navigation after its pending startup has been superseded", async () => {
    const { service, wc } = await running();
    const startup = deferred();
    vi.spyOn(service, "ensureRunning").mockImplementationOnce(async () => {
      await startup.promise;
      return service.getStatus();
    });
    const old = service.open("https://example.test/old");
    const next = "https://example.test/next";
    expect(await service.open(next)).toMatchObject({ ok: true, url: next });
    expect(await old).toMatchObject({ ok: false, cancelled: true });
    startup.resolve();
    await Promise.resolve();
    expect(wc.loadURL.mock.calls).toEqual([[next]]);
    expect(wc.stop).not.toHaveBeenCalled();
  });

  it("tries a distinct loopback address and ignores the failed document's late finish", async () => {
    vi.useFakeTimers();
    const { service, wc } = await running();
    const target = "http://127.0.0.1:4100/a?key=value#fragment";
    const alternative = "http://[::1]:4100/a?key=value#fragment";
    wc.loadURL.mockImplementationOnce(async (url) => {
      wc.start(url);
      wc.fail(url, -109, "ERR_ADDRESS_UNREACHABLE");
    }).mockImplementationOnce(async (url) => {
      wc.start(url);
      // Electron's loadURL can resolve on the failed document's finish before the alias commits.
      wc.emit("did-finish-load");
    });
    const result = service.open(target);
    const early = Promise.race([result, new Promise((resolve) => setTimeout(() => resolve("pending"), 1))]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await early).toBe("pending");
    expect(wc.loadURL.mock.calls).toEqual([[target], [alternative]]);
    wc.finish(alternative);
    expect(await result).toMatchObject({ ok: true, url: alternative });
    expect(service.getStatus().error).toBeUndefined();
  });

  it.each([
    ["ERR_CERT_AUTHORITY_INVALID", "https://localhost:4100/test"],
    ["ERR_CONNECTION_REFUSED", "https://example.test/redirected"],
  ])("does not try aliases on %s from %s", async (code, failedUrl) => {
    const { service, wc } = await running();
    const target = "https://localhost:4100/test";
    wc.loadURL.mockImplementationOnce(async (url) => {
      wc.start(url);
      if (url !== failedUrl) wc.emit("did-redirect-navigation", { url: failedUrl, isMainFrame: true });
      wc.fail(failedUrl, -2, code);
    });
    expect(await service.open(target)).toMatchObject({ ok: false, error: expect.stringContaining(code) });
    expect(wc.loadURL.mock.calls).toEqual([[target]]);
  });

  it("commits history only from browser events and retains errors until recovery", async () => {
    const { service, wc } = await running();
    const current = "https://example.test/current";
    const failed = "https://example.test/failed";
    await service.open(current);
    expect(await service.goBack()).toEqual({ ok: true });
    expect(wc.navigationHistory.goBack).toHaveBeenCalledOnce();
    expect(service.getStatus().url).toBe(current);

    wc.start(failed);
    wc.fail(failed, -102, "ERR_CONNECTION_REFUSED", false);
    wc.emit("did-navigate-in-page", {}, "https://example.test/iframe", false);
    wc.fail(failed, -3, "ERR_ABORTED");
    expect(service.getStatus().error).toBeUndefined();

    wc.start(failed);
    wc.fail(failed, -102, "ERR_CONNECTION_REFUSED");
    wc.emit("did-frame-finish-load", {}, true);
    wc.emit("did-finish-load");
    expect(service.getStatus()).toMatchObject({ url: current, error: expect.stringContaining("ERR_CONNECTION_REFUSED") });
    expect(await service.reload()).toMatchObject({ ok: true });
    expect(wc.loadURL).toHaveBeenLastCalledWith(failed);
    expect(service.getStatus()).toMatchObject({ url: failed, error: undefined });
    expect(await service.goForward()).toEqual({ ok: true });
    expect(wc.navigationHistory.goForward).toHaveBeenCalledOnce();
    expect(await service.reload(true)).toEqual({ ok: true });
    expect(wc.reloadIgnoringCache).toHaveBeenCalledOnce();
  });

  it("resolves hash opens on the main-frame commit, not Electron's early loadURL rejection", async () => {
    vi.useFakeTimers();
    const { service, wc } = await running();
    const current = "https://example.test/current";
    const target = `${current}#section`;
    await service.open(current);
    wc.loadURL.mockImplementationOnce(async (url) => {
      wc.start(url, true);
      throw new Error("ERR_FAILED (-2)");
    });
    const result = service.open(target);
    await vi.advanceTimersByTimeAsync(0);
    expect(service.getStatus()).toMatchObject({ url: current, error: undefined });
    wc.url = target;
    wc.emit("did-navigate-in-page", {}, target, true);
    expect(await result).toMatchObject({ ok: true, url: target });
  });

  it("leaves running on a renderer crash and ignores stale destruction after recovery", async () => {
    vi.useFakeTimers();
    const { service, wc } = await running();
    const page = "https://example.test/page";
    wc.loadURL.mockImplementationOnce((url) => {
      wc.start(url);
      return new Promise(() => {});
    });
    const result = service.open(page);
    await vi.advanceTimersByTimeAsync(0);
    wc.emit("render-process-gone", {}, { reason: "crashed" });
    expect(service.getStatus()).toMatchObject({ state: "error", pageId: null, error: expect.stringContaining("crashed") });
    expect(await result).toMatchObject({ ok: false, error: expect.stringContaining("crashed") });
    expect(await service.reload()).toMatchObject({ ok: true, url: page });
    wc.emit("destroyed");
    expect(service.getStatus()).toMatchObject({ state: "running", pageId: 2, url: page, error: undefined });
  });

  it("opens foreground links in a separate view and never lets a background page replace the target", async () => {
    const registry = new BrowserServiceRegistry();
    const first = registry.bindScope("ws-a");
    const initial = "https://example.test/first";
    const linked = "https://example.test/second";
    await first.open(initial);
    const popup = views.at(-1)?.setWindowOpenHandler.mock.calls[0]?.[0];
    if (!popup) throw new Error("No popup handler installed");
    expect(popup({ disposition: "foreground-tab", url: linked })).toEqual({ action: "deny" });
    await vi.waitFor(() => expect(registry.active().getStatus().url).toBe(linked));
    expect(first.getStatus().url).toBe(initial);
    expect(registry.active()).not.toBe(first);
    expect(views).toHaveLength(2);
    popup({ disposition: "foreground-tab", url: "https://example.test/unwanted" });
    expect(registry.statusFor("ws-a").tabs?.map((tab) => tab.url)).toEqual([initial, linked]);
    registry.disposeAll();
  });

  it("reuses open only for plain HTTP(S) blank targets; only the explicit action uses the shell", async () => {
    const { service, wc } = await running();
    const open = vi.spyOn(service, "open");
    const popup = wc.setWindowOpenHandler.mock.calls[0]?.[0];
    if (!popup) throw new Error("No popup handler installed");
    const link = { disposition: "foreground-tab", url: "https://example.test/page" } as const;
    expect(popup({ ...link, url: "mailto:test@example.test" })).toEqual({ action: "deny" });
    expect(popup({ ...link, disposition: "new-window", features: "width=400" })).toEqual({ action: "deny" });
    expect(popup({ ...link, frameName: "named" })).toEqual({ action: "deny" });
    expect(popup(link)).toEqual({ action: "deny" });
    expect(open.mock.calls).toEqual([[link.url]]);
    expect(await open.mock.results[0]?.value).toMatchObject({ ok: true, url: link.url });
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(await service.openInSystemBrowser("file:///local")).toMatchObject({ ok: false });
    expect(await service.openInSystemBrowser()).toEqual({ ok: true });
    expect(mocks.openExternal.mock.calls).toEqual([[link.url]]);
  });
});
