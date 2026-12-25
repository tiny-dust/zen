// 浏览器面板按工作区分桶：URL / 新标签页 / 提示 / 历史随工作区恢复，
// 历史按工作区持久化（localStorage 分 key），旧版全局历史仅迁到公共区。
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useBrowserStore } from "@/stores/browser";
import type { BrowserHiddenReason, BrowserOpenResult, BrowserStatus } from "@vela/shared";

import { useChatStore } from "@/stores/chat";
import { LEGACY_HISTORY_KEY } from "@/stores/browser-history";
import { emptyStatus } from "@/stores/browser-utils";
import { useRightPanelStore } from "@/stores/right-panel";
import { NAV_RAIL_W, useLayoutStore } from "@/stores/layout";

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
});

afterEach(() => vi.unstubAllGlobals());

it("Agent browser tools open their panel through the narrow-window layout policy", async () => {
  vi.stubGlobal("innerWidth", 880);
  vi.stubGlobal("innerHeight", 600);
  const layout = useLayoutStore();
  layout.syncViewport();
  expect(layout.rightCollapsed).toBe(true);
  await useBrowserStore().onAgentBrowserTool("browserSnapshot", {});
  expect(useRightPanelStore().activeTab?.kind).toBe("browser");
  expect(layout.rightCollapsed).toBe(false);
  expect(layout.leftCollapsed).toBe(true);
  expect(880 - NAV_RAIL_W - layout.rightWidth - 18).toBeGreaterThanOrEqual(420);
});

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

  it("历史按工作区恢复：无数据的工作区不会看到公共区的旧版全局历史", () => {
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

    store.bindWorkspaceScope("s2");
    expect(store.history).toEqual([]);
    store.bindWorkspaceScope("common");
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

  it("浏览器面板未打开时切换不触发视图对齐（无 window.vela 也不抛错）", () => {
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
  vi.stubGlobal("vela", {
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

describe("内置标签按工作区恢复", () => {
  it("切区立即清除密码元数据，丢弃原页面迟到的列表和明文", async () => {
    const reveal = deferred<string>();
    const item = { id: "one", title: "Example", origin: "https://example.test", username: "test", createdAt: 1 };
    const entries = deferred<Array<typeof item>>();
    vi.stubGlobal("vela", {
      browser: {
        listPasswords: () => entries.promise,
        revealPassword: () => reveal.promise,
      },
    });
    const store = useBrowserStore();
    store.bindWorkspaceScope("ws-a");
    store.passwords = [item];
    const loading = store.loadPasswords();
    const copying = store.revealPassword(item.id);
    store.bindWorkspaceScope("ws-b");
    expect(store.passwords).toEqual([]);
    entries.resolve([item]);
    reveal.resolve("dummy");
    await loading;
    expect(await copying).toBeNull();
    expect(store.passwords).toEqual([]);
    store.bindWorkspaceScope("ws-a");
    expect(store.passwords).toEqual([]);
  });

  it("应用内打开链接复用同网址，否则新建标签保留当前页面", async () => {
    const one = { id: "1", title: "A", url: "https://a.test/" };
    const two = { id: "2", title: "B", url: "https://b.test/" };
    const blank = { id: "3", title: "", url: "" };
    const base = { ...emptyStatus(), state: "running", tabs: [one, two] };
    const selectTab = vi.fn(async () => ({ ...base, ...two, activeTabId: two.id }));
    const newTab = vi.fn(async () => ({ ...emptyStatus(), activeTabId: blank.id, tabs: [one, two, blank] }));
    const open = vi.fn(async (url: string) => ({ ok: true, url, title: "C" }));
    vi.stubGlobal("vela", {
      browser: {
        status: async () => ({ ...base, ...one, activeTabId: one.id }),
        newTab,
        open,
        selectTab,
      },
    });
    const store = useBrowserStore();
    await store.openLink("https://b.test");
    expect(selectTab).toHaveBeenCalledWith(two.id);
    expect(newTab).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    await store.openLink("https://c.test/");
    expect(newTab).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith("https://c.test/");
    expect(store.activeTabId).toBe(blank.id);
  });

  it("切换时保留草稿和页面信息，迟到的截图、导航和旧工作区广播不能污染当前标签", async () => {
    const one = { id: "a", title: "A", url: "https://a.test/" };
    const two = { id: "b", title: "B", url: "https://b.test/" };
    const other = { id: "c", title: "C", url: "https://c.test/" };
    const state = (tab: typeof one): BrowserStatus => ({
      ...emptyStatus(),
      state: "running",
      activeScope: tab === other ? "ws-b" : "ws-a",
      activeTabId: tab.id,
      tabs: tab === other ? [other] : [one, two],
      title: tab.title,
      url: tab.url,
    });
    let active = one;
    const opened = deferred<BrowserOpenResult>();
    const screenshot = deferred<{ ok: boolean; path: string }>();
    let emit!: (status: BrowserStatus) => void;
    vi.stubGlobal("vela", {
      browser: {
        status: async () => state(active),
        newTab: vi.fn(),
        onStatus: (fn: typeof emit) => { emit = fn; },
        onElementPicked: vi.fn(),
        open: () => opened.promise,
        screenshot: () => screenshot.promise,
        selectTab: async (id: string) => {
          active = id === one.id ? one : two;
          emit(state(active));
          return state(active);
        },
      },
    });
    const store = useBrowserStore();
    store.bindEvents();
    store.bindWorkspaceScope("ws-a");
    await store.reconcileView();
    expect(store.activeTabId).toBe(one.id);
    store.lastScreenshotPath = "saved-a";
    const capture = store.takeScreenshot();
    const opening = store.openUrl("https://loading.test/");
    store.urlInput = "draft A";
    expect(await store.selectTab(two.id)).toBe(true);
    expect(store.urlInput).toBe(two.url);
    expect(store.lastScreenshotPath).toBe("");
    opened.resolve({ ok: true, url: "https://loading.test/", title: "late" });
    screenshot.resolve({ ok: true, path: "late-a" });
    await Promise.all([opening, capture]);
    expect(store.urlInput).toBe(two.url);
    expect(store.lastScreenshotPath).toBe("");
    expect(store.busy).toBe(false);
    expect(store.history).toEqual([]);
    active = other;
    store.bindWorkspaceScope("ws-b");
    await store.reconcileView();
    emit(state(two));
    expect(store.tabs).toEqual([other]);
    expect(store.urlInput).toBe(other.url);
    active = two;
    store.bindWorkspaceScope("ws-a");
    await store.reconcileView();
    expect(store.tabs).toEqual([one, two]);
    expect(store.activeTabId).toBe(two.id);
    await store.selectTab(one.id);
    expect(store.urlInput).toBe("draft A");
    expect(store.lastScreenshotPath).toBe("saved-a");
  });
});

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

  it("提交地址后立即离开新标签页进入加载视图，打开失败再退回历史页", async () => {
    const { open } = navigationMock();
    const reply = deferred<BrowserOpenResult>();
    open.mockReturnValue(reply.promise);
    const store = useBrowserStore();
    expect(store.showHome).toBe(true);

    const pending = store.openUrl("https://loading.test");
    await vi.advanceTimersByTimeAsync(0);
    expect(store.showHome).toBe(false);

    reply.resolve({ ok: false, url: "https://loading.test", title: "", error: "ERR_NAME_NOT_RESOLVED" });
    await pending;
    expect(store.showHome).toBe(true);
    expect(store.navigationFailure?.url).toBe("https://loading.test");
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
    vi.stubGlobal("vela", { browser: { reload } });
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
    vi.stubGlobal("vela", { browser: { screenshot } });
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
    vi.stubGlobal("vela", { browser: { screenshot } });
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

describe("rescueVisibility 一次性补救（定时重推已删除）", () => {
  function stubRescueZen() {
    const setVisible = vi.fn(async () => emptyStatus());
    const setBounds = vi.fn(async () => emptyStatus());
    vi.stubGlobal("vela", { browser: { setVisible, setBounds } });
    return { setVisible, setBounds };
  }

  /** 有已提交页面、主进程诊断为「页面在但视图没显示」的 store */
  function hiddenStore(reason: BrowserHiddenReason, patch: Partial<BrowserStatus> = {}) {
    const store = useBrowserStore();
    store.showHome = false;
    store.status = {
      ...emptyStatus(),
      state: "running",
      url: "https://a.test/",
      pageAlive: true,
      attached: false,
      hiddenReason: reason,
      ...patch,
    };
    return store;
  }

  it("attached:false + hiddenReason=hidden 时只补一次 setVisible(true)", async () => {
    const { setVisible } = stubRescueZen();
    const store = hiddenStore("hidden");

    await store.rescueVisibility();
    // 主进程继续广播同样的隐藏诊断：不应再补第二次
    store.status = { ...store.status };
    await store.rescueVisibility();

    expect(setVisible).toHaveBeenCalledTimes(1);
    expect(setVisible).toHaveBeenCalledWith(true);
  });

  it("5 秒内没有任何重复 setBounds（自愈循环已删除）", async () => {
    vi.useFakeTimers();
    const { setVisible, setBounds } = stubRescueZen();
    const store = hiddenStore("detached");
    let pushes = 0;
    store.setBoundsPusher(async () => {
      pushes += 1;
      await setBounds();
    });

    // 先让「离开新标签页」排的那次正常几何同步落地，再只看补救之后的行为
    await vi.advanceTimersByTimeAsync(100);
    setBounds.mockClear();
    pushes = 0;

    await store.rescueVisibility();
    await vi.advanceTimersByTimeAsync(5000);

    expect(pushes).toBe(0);
    expect(setBounds).not.toHaveBeenCalled();
    expect(setVisible).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("hiddenReason=other-workspace 时不补 setVisible：切工作区不该被 UI 拉回", async () => {
    const { setVisible } = stubRescueZen();
    const store = hiddenStore("other-workspace");

    await store.rescueVisibility();

    expect(setVisible).not.toHaveBeenCalled();
  });

  it("画中画后台运行（pipHidden）不把页面抢回面板", async () => {
    const { setVisible } = stubRescueZen();
    const store = hiddenStore("hidden", { pipHidden: true });

    await store.rescueVisibility();

    expect(setVisible).not.toHaveBeenCalled();
  });

  it("没有已提交页面时不补，避免新标签页亮起空白视图", async () => {
    const { setVisible } = stubRescueZen();
    const store = useBrowserStore();
    store.showHome = true;
    store.status = { ...emptyStatus(), state: "running", visible: false };

    await store.rescueVisibility();

    expect(setVisible).not.toHaveBeenCalled();
  });

  it("确认可见后再次隐藏仍能再补一次（标记按可见态复位）", async () => {
    const { setVisible } = stubRescueZen();
    const store = hiddenStore("hidden");
    await store.rescueVisibility();

    store.status = { ...store.status, attached: true, hiddenReason: null };
    await store.rescueVisibility();
    store.status = { ...store.status, attached: false, hiddenReason: "hidden" };
    await store.rescueVisibility();

    expect(setVisible).toHaveBeenCalledTimes(2);
  });
});

describe("browser 可见性诊断（visibility）", () => {
  it("透传 pageAlive / attached / hiddenReason / activeScope", () => {
    const store = useBrowserStore();
    store.status = {
      ...emptyStatus(),
      state: "running",
      url: "https://a.test/",
      pageAlive: true,
      attached: true,
      hiddenReason: null,
      activeScope: "ws-a",
    };

    expect(store.pageAlive).toBe(true);
    expect(store.attached).toBe(true);
    expect(store.hiddenReason).toBeNull();
    expect(store.activeScope).toBe("ws-a");
    expect(store.visibility).toEqual({ state: "visible", reason: null });
  });

  it.each(["detached", "hidden", "no-window", "crashed", "pip-moved"] as const)(
    "hiddenReason=%s 时结论为 hidden 并保留原因",
    (reason) => {
      const store = useBrowserStore();
      store.status = { ...emptyStatus(), state: "running", url: "https://a.test/", pageAlive: true, attached: false, hiddenReason: reason };

      // state=running 只代表导航可用，不能推断页面可见
      expect(store.isRunning).toBe(true);
      expect(store.visibility).toEqual({ state: "hidden", reason });
    },
  );

  it("渲染层工作区与 activeScope 不一致时按 other-workspace 处理（attached 为 true 也一样）", () => {
    const store = useBrowserStore();
    store.bindWorkspaceScope("ws-a");
    store.status = {
      ...emptyStatus(),
      state: "running",
      url: "https://a.test/",
      pageAlive: true,
      attached: true,
      hiddenReason: null,
      activeScope: "ws-b",
    };

    expect(store.visibility).toEqual({ state: "hidden", reason: "other-workspace" });
  });

  it("工作区一致时不误判 other-workspace", () => {
    const store = useBrowserStore();
    store.bindWorkspaceScope("ws-a");
    store.status = {
      ...emptyStatus(),
      state: "running",
      url: "https://a.test/",
      pageAlive: true,
      attached: true,
      hiddenReason: null,
      activeScope: "ws-a",
    };

    expect(store.visibility).toEqual({ state: "visible", reason: null });
  });

  it("旧主进程缺诊断字段时是 unknown：既不算可见也不算已隐藏", () => {
    const store = useBrowserStore();
    store.status = { ...emptyStatus(), state: "running", url: "https://a.test/" };

    expect(store.visibility).toEqual({ state: "unknown", reason: null });
  });

  it("showView 复用 setVisible 通道并重推一次几何", async () => {
    const setVisible = vi.fn(async () => emptyStatus());
    vi.stubGlobal("vela", { browser: { setVisible } });
    const store = useBrowserStore();
    let pushes = 0;
    store.setBoundsPusher(async () => {
      pushes += 1;
    });

    await store.showView();

    expect(setVisible).toHaveBeenCalledWith(true);
    expect(pushes).toBe(1);
  });
});
