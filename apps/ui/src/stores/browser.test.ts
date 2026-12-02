// 浏览器面板按工作区分桶：URL / 新标签页 / 提示 / 历史随工作区恢复，
// 历史按工作区持久化（localStorage 分 key），旧版全局历史作为迁移种子。
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useBrowserStore } from "@/stores/browser";
import type { BrowserOpenResult, BrowserStatus } from "@zen/shared";

import { useChatStore } from "@/stores/chat";
import { LEGACY_HISTORY_KEY } from "@/stores/browser-history";
import { emptyStatus } from "@/stores/browser-utils";
import { useRightPanelStore } from "@/stores/right-panel";

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
});

afterEach(() => vi.unstubAllGlobals());

describe("browser bindWorkspaceScope 按工作区分桶", () => {
  it("切走再切回恢复地址栏 / 新标签页 / 提示", () => {
    const store = useBrowserStore();
    store.bindWorkspaceScope("s1");
    store.urlInput = "https://a.com/docs";
    store.showHome = false;
    store.panelNote = "已打开";

    store.bindWorkspaceScope("s2");
    expect(store.urlInput).toBe("");
    expect(store.showHome).toBe(true);
    expect(store.panelNote).toBe("");

    store.urlInput = "https://b.com";
    store.bindWorkspaceScope("s1");
    expect(store.urlInput).toBe("https://a.com/docs");
    expect(store.showHome).toBe(false);
    expect(store.panelNote).toBe("已打开");
  });

  it("历史按工作区恢复：工作区自己的 key 优先，无数据回落旧版全局历史", () => {
    localStorage.setItem(
      "zen.browser.history:s1",
      JSON.stringify([{ url: "https://own.com", title: "自己的", visitedAt: 2 }]),
    );
    localStorage.setItem(
      LEGACY_HISTORY_KEY,
      JSON.stringify([{ url: "https://legacy.com", title: "旧全局", visitedAt: 1 }]),
    );

    const store = useBrowserStore();
    store.bindWorkspaceScope("s1");
    expect(store.history.map((item) => item.url)).toEqual(["https://own.com"]);

    // 无自己历史的工作区：回落旧版全局历史（迁移种子）
    store.bindWorkspaceScope("s2");
    expect(store.history.map((item) => item.url)).toEqual(["https://legacy.com"]);
  });

  it("历史变更按当前工作区 key 落盘", () => {
    const store = useBrowserStore();
    store.bindWorkspaceScope("s1");
    store.history = [{ url: "https://a.com", title: "A", visitedAt: 1 }];
    store.removeHistory("https://a.com");
    expect(store.history).toHaveLength(0);
    expect(localStorage.getItem("zen.browser.history:s1")).toBe("[]");
  });

  it("浏览器面板未打开时切换不触发视图对齐（无 window.zen 也不抛错）", () => {
    const store = useBrowserStore();
    expect(() => store.bindWorkspaceScope("s1")).not.toThrow();
    expect(() => store.bindWorkspaceScope("s2")).not.toThrow();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function navigationMock() {
  const running: BrowserStatus = { ...emptyStatus(), state: "running" };
  const open = vi.fn<(url: string) => Promise<BrowserOpenResult>>();
  const status = vi.fn(async () => running);
  const debug = vi.fn(async () => ({}));
  let listener: ((status: BrowserStatus) => void) | undefined;
  vi.stubGlobal("zen", {
    browser: {
      open,
      status,
      debug,
      ensureRunning: async () => running,
      onStatus: (handler: typeof listener) => { listener = handler; },
      onElementPicked: vi.fn(),
    },
  });
  return { open, status, debug, emit: (next: Partial<BrowserStatus>) => listener?.({ ...running, ...next }) };
}

describe("browser navigation", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("lets the IPC own the navigation deadline and never waits on diagnostics", async () => {
    const { open, debug } = navigationMock();
    const reply = deferred<BrowserOpenResult>();
    open.mockReturnValue(reply.promise);
    debug.mockRejectedValue(new Error("diagnostics unavailable"));
    const store = useBrowserStore();
    const target = "https://example.test";

    const pending = store.openUrl(target);
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(open).toHaveBeenCalledWith(target);
    await vi.advanceTimersByTimeAsync(16_000);
    expect.soft(store.busy).toBe(true);
    reply.resolve({ ok: true, url: target, title: "Example" });
    await pending;

    expect(debug).not.toHaveBeenCalled();
    expect(store.history.map((item) => item.url)).toEqual([target]);
    expect(store.busy).toBe(false);
  });

  it("ignores old replies, including after switching away and back", async () => {
    const { open } = navigationMock();
    const oldReply = deferred<BrowserOpenResult>();
    const latestReply = deferred<BrowserOpenResult>();
    open.mockReturnValueOnce(oldReply.promise).mockReturnValueOnce(latestReply.promise);
    const store = useBrowserStore();
    const oldUrl = "https://old.test";
    const latestUrl = "https://latest.test";
    store.bindWorkspaceScope("first");
    const first = store.openUrl(oldUrl);
    await vi.advanceTimersByTimeAsync(40);
    expect(open).toHaveBeenCalledWith(oldUrl);

    store.bindWorkspaceScope("second");
    expect.soft(store.busy).toBe(false);
    store.bindWorkspaceScope("first");
    const latest = store.openUrl(latestUrl);
    await vi.advanceTimersByTimeAsync(40);
    expect(open).toHaveBeenCalledWith(latestUrl);
    oldReply.resolve({ ok: true, url: oldUrl, title: "Old" });
    await first;

    expect.soft(store.urlInput).toBe(latestUrl);
    expect.soft(store.busy).toBe(true);
    expect.soft(store.history).toEqual([]);
    latestReply.resolve({ ok: true, url: latestUrl, title: "Latest" });
    await latest;
    expect(store.history.map((item) => item.url)).toEqual([latestUrl]);
  });

  it("ignores old workspace replies and broadcasts while the new scope binds", async () => {
    const { open, status, emit } = navigationMock();
    const old = deferred<BrowserStatus>();
    status.mockReturnValueOnce(old.promise);
    const store = useBrowserStore();
    store.bindEvents();
    useRightPanelStore().ensureTab("browser");
    store.bindWorkspaceScope("first");
    store.bindWorkspaceScope("second");
    const oldUrl = "https://old.test";
    emit({ url: oldUrl });
    old.resolve({ ...emptyStatus(), state: "running", url: oldUrl });
    await vi.advanceTimersByTimeAsync(0);

    expect(store.urlInput).toBe("");
    expect(store.showHome).toBe(true);
    expect(store.history).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });

  it("allows refreshing a committed page after its renderer stops", async () => {
    const reload = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("zen", { browser: { reload } });
    const store = useBrowserStore();
    store.status = { ...emptyStatus(), url: "https://example.test/", error: "crashed" };
    store.showHome = false;

    await store.reloadPage();

    expect(reload).toHaveBeenCalledWith(false);
  });

  it("does not record a cancelled request or a download as a visit", async () => {
    const { open } = navigationMock();
    const target = "https://example.test/report.csv";
    const store = useBrowserStore();
    open.mockResolvedValueOnce({ ok: false, url: target, title: "", cancelled: true });
    await store.openUrl(target);
    expect(store.navigationFailure).toBeNull();
    expect(store.panelNote).toBe("");

    open.mockResolvedValueOnce({ ok: true, url: target, title: "", download: true });
    await store.openUrl(target);
    expect(store.navigationFailure).toBeNull();
    expect(store.panelNote).toBeTruthy();
    expect(store.history).toEqual([]);
    expect(store.showHome).toBe(true);
    expect(store.busy).toBe(false);
  });

  it("does not replace a newer address draft or log intermediate status URLs", async () => {
    const { open, emit } = navigationMock();
    const reply = deferred<BrowserOpenResult>();
    open.mockReturnValue(reply.promise);
    const store = useBrowserStore();
    store.bindEvents();
    const pending = store.openUrl("https://initial.test");
    await vi.advanceTimersByTimeAsync(40);
    store.urlInput = "my next address";
    emit({ url: "https://redirect.test" });
    const final = "https://final.test/";
    reply.resolve({ ok: true, url: final, title: "Final" });
    await pending;

    expect(store.urlInput).toBe("my next address");
    expect(store.history.map((item) => item.url)).toEqual([final]);
  });
});

describe("browser takeScreenshot", () => {
  it.each([
    ["/cache/screenshots/shot.png", "shot.png"],
    ["C:\\cache\\screenshots\\shot.png", "shot.png"],
  ])("将截图 %s 登记为图片附件，而非插入路径文本", async (path, name) => {
    const screenshot = vi.fn().mockResolvedValue({ ok: true, path });
    vi.stubGlobal("zen", { browser: { screenshot } });
    const browser = useBrowserStore();
    const chat = useChatStore();
    browser.showHome = false;

    await browser.takeScreenshot();

    expect(chat.attachments).toEqual([expect.objectContaining({ name, path, isImage: true })]);
    expect(chat.input).toBe("");
    expect(chat.pendingComposerInsert).toBeNull();
    expect(browser.lastScreenshotPath).toBe(path);
    expect(browser.busy).toBe(false);
  });

  it("截图失败或缺少路径时不增加附件", async () => {
    const screenshot = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: "capture failed" })
      .mockResolvedValueOnce({ ok: true });
    vi.stubGlobal("zen", { browser: { screenshot } });
    const browser = useBrowserStore();
    browser.showHome = false;
    const chat = useChatStore();

    await browser.takeScreenshot();
    expect(browser.panelNote).toBe("capture failed");
    await browser.takeScreenshot();
    expect(chat.attachments).toEqual([]);
    expect(browser.lastScreenshotPath).toBe("");
    expect(browser.busy).toBe(false);
  });
});

describe("browser 画中画回到面板后恢复 bounds", () => {
  it("状态从悬浮/后台变回面板内时重新推一次 bounds（悬浮窗按钮不走 store action）", async () => {
    const store = useBrowserStore();
    let pushes = 0;
    store.setBoundsPusher(async () => {
      pushes += 1;
    });

    // 主进程推「已进入悬浮」：此时面板不再接管视图
    store.status = { ...store.status, state: "running", pip: true, pipHidden: false };
    await Promise.resolve();
    expect(pushes).toBe(0);

    // 悬浮窗里的「返回面板」只改状态并广播：渲染层必须自己把视图拉回来
    store.status = { ...store.status, pip: false, pipHidden: false };
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pushes).toBe(1);
  });
});

describe("resyncVisibility 自愈", () => {
  it("页面已加载但视图被隐藏时补推 bounds，恢复可见后停止", async () => {
    vi.useFakeTimers();
    const setBounds = vi.fn(async () => emptyStatus());
    vi.stubGlobal("zen", { browser: { setBounds } });
    const store = useBrowserStore();
    store.showHome = false;
    store.status = { ...emptyStatus(), state: "running", url: "https://a.test/", visible: false };

    let pushes = 0;
    store.setBoundsPusher(async () => {
      pushes += 1;
      // 第二次推送后模拟主进程把视图点亮
      if (pushes >= 2) store.status = { ...store.status, visible: true };
    });

    void store.resyncVisibility(3);
    await vi.advanceTimersByTimeAsync(600);
    expect(pushes).toBe(2);
    vi.useRealTimers();
  });

  it("没有已提交页面时不推 bounds，避免新标签页亮起空白视图", async () => {
    const store = useBrowserStore();
    store.showHome = true;
    store.status = { ...emptyStatus(), visible: false };
    let pushes = 0;
    store.setBoundsPusher(async () => {
      pushes += 1;
    });
    await store.resyncVisibility(2);
    expect(pushes).toBe(0);
  });
});

describe("resyncVisibility 防止回环", () => {
  it("同一地址 2 秒内只自愈一次，避免与主进程广播互相触发", async () => {
    vi.useFakeTimers();
    const store = useBrowserStore();
    store.showHome = false;
    store.status = { ...emptyStatus(), state: "running", url: "https://loop.test/", visible: false };
    let pushes = 0;
    store.setBoundsPusher(async () => {
      pushes += 1;
    });

    void store.resyncVisibility(3);
    await vi.advanceTimersByTimeAsync(400);
    const afterFirst = pushes;
    void store.resyncVisibility(3);
    await vi.advanceTimersByTimeAsync(400);
    expect(pushes).toBe(afterFirst);
    vi.useRealTimers();
  });
});
