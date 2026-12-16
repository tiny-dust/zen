import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * preload 的工作区 scope 同步边界：
 * 本地种子来自 localStorage，主进程「活动工作区」可能停在别的工作区，
 * 所以首次同步即使字符串相同也必须真的 invoke 一次 browser:bind-scope。
 */
vi.mock("electron", () => ({
  ipcRenderer: {
    invoke: vi.fn(async () => ({})),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}));

type Invoke = ReturnType<typeof vi.fn>;

/** 重新加载 preload 模块（种子在模块加载时读取），返回模块与它拿到的 invoke mock */
async function loadModule(seed: string): Promise<{
  mod: typeof import("./browser");
  invoke: Invoke;
}> {
  vi.resetModules();
  const storage = new Map<string, string>([["zen.activeWorkspace", seed]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  const electron = await import("electron");
  const invoke = electron.ipcRenderer.invoke as unknown as Invoke;
  invoke.mockClear();
  invoke.mockImplementation(async () => ({}));
  const mod = await import("./browser");
  return { mod, invoke };
}

/** 等 bind 的 promise 链跑完（then/catch 各一次微任务） */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.unstubAllGlobals();
});

/** 调用的通道序列，便于断言 bind 与业务请求的先后顺序 */
function channels(invoke: Invoke): string[] {
  return invoke.mock.calls.map((call) => call[0] as string);
}

function countBind(invoke: Invoke): number {
  return channels(invoke).filter((channel) => channel === "browser:bind-scope").length;
}

describe("syncBrowserScope（preload）", () => {
  it("密码、导入及自动填充设置始终携带发起请求时的工作区", async () => {
    const { mod, invoke } = await loadModule("ws-alpha");
    const browser = mod.browserApi.browser;
    await browser.listPasswords();
    await browser.revealPassword("a");
    await browser.fillPassword("b");
    await browser.removePassword("c");
    await browser.clearPasswords();
    await browser.importPasswordsCsv();
    await browser.getSettings();
    await browser.setSettings({ autoFillPasswords: false });
    expect(invoke.mock.calls).toEqual([
      ["browser:bind-scope", "ws-alpha"],
      ["browser:passwords-list", "ws-alpha"],
      ["browser:passwords-reveal", "a", "ws-alpha"],
      ["browser:passwords-fill", "b", "ws-alpha"],
      ["browser:passwords-remove", "c", "ws-alpha"],
      ["browser:passwords-clear", "ws-alpha"],
      ["browser:import-passwords-csv", "ws-alpha"],
      ["browser:get-settings", "ws-alpha"],
      ["browser:set-settings", { autoFillPasswords: false }, "ws-alpha"],
    ]);
  });

  it("标签操作绑定调用时的工作区，标签 id 不会被误传为工作区", async () => {
    const { mod, invoke } = await loadModule("ws-alpha");
    const browser = mod.browserApi.browser;
    await browser.newTab();
    await browser.selectTab("one");
    await browser.closeTab("two");
    expect(invoke.mock.calls).toEqual([
      ["browser:bind-scope", "ws-alpha"],
      ["browser:new-tab", "ws-alpha"],
      ["browser:select-tab", "one", "ws-alpha"],
      ["browser:close-tab", "two", "ws-alpha"],
    ]);
  });

  it("首次同步：即使与本地种子相同也只通知主进程一次", async () => {
    const { mod, invoke } = await loadModule("ws-alpha");

    mod.syncBrowserScope("ws-alpha");
    await flush();

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("browser:bind-scope", "ws-alpha");
  });

  it("绑定成功后同一 scope 不重复通知", async () => {
    const { mod, invoke } = await loadModule("ws-alpha");

    mod.syncBrowserScope("ws-alpha");
    await flush();
    mod.syncBrowserScope("ws-alpha");
    mod.syncBrowserScope("ws-alpha");
    await flush();

    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("绑定期间重复调用同一 scope 不会堆积 invoke", async () => {
    const { mod, invoke } = await loadModule("ws-alpha");

    // 还没 await：promise 仍在飞
    mod.syncBrowserScope("ws-alpha");
    mod.syncBrowserScope("ws-alpha");
    await flush();

    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("绑定失败后下次相同时刻重试（失败不置「已绑定」）", async () => {
    const { mod, invoke } = await loadModule("ws-alpha");
    invoke.mockRejectedValueOnce(new Error("ipc down"));

    mod.syncBrowserScope("ws-alpha");
    await flush();
    expect(invoke).toHaveBeenCalledTimes(1);

    mod.syncBrowserScope("ws-alpha");
    await flush();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith("browser:bind-scope", "ws-alpha");
  });

  it("切到不同工作区会再次通知主进程", async () => {
    const { mod, invoke } = await loadModule("ws-alpha");

    mod.syncBrowserScope("ws-alpha");
    await flush();
    mod.syncBrowserScope("ws-beta");
    await flush();

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith("browser:bind-scope", "ws-beta");
  });

  it("空值回落公共区，且随后的 browser:* 调用带上同一 scope", async () => {
    const { mod, invoke } = await loadModule("ws-alpha");

    mod.syncBrowserScope("   ");
    await flush();
    expect(invoke).toHaveBeenCalledWith("browser:bind-scope", "common");

    void mod.browserApi.browser.status();
    expect(invoke).toHaveBeenLastCalledWith("browser:status", "common");
  });
});

/**
 * 冷启动后右栏从未打开、也没切会话时 setScope 一次都不会调用：
 * 首个 browser:* 调用必须自己先把 scope 绑定好，否则主进程可能还在 common，
 * 页面开在别的工作区 → 提示「已打开」但看不到内容。
 */
describe("browser:* 首次调用自动绑定 scope", () => {
  it("模块加载时不自动 bind（画中画种子 common 不劫持主窗口）", async () => {
    const { invoke } = await loadModule("common");
    await flush();

    expect(invoke).not.toHaveBeenCalled();
  });

  it("未绑定时先发 browser:bind-scope，再发业务请求", async () => {
    const { mod, invoke } = await loadModule("ws-alpha");

    const pending = mod.browserApi.browser.status();
    // bind 同步发出，业务请求要等它落地
    expect(channels(invoke)).toEqual(["browser:bind-scope"]);
    await pending;

    expect(channels(invoke)).toEqual(["browser:bind-scope", "browser:status"]);
    expect(invoke.mock.calls[1]).toEqual(["browser:status", "ws-alpha"]);
  });

  it("已绑定后连调 3 次不再 bind（放行无额外 IPC）", async () => {
    const { mod, invoke } = await loadModule("ws-alpha");
    await mod.browserApi.browser.status();
    expect(countBind(invoke)).toBe(1);

    await Promise.all([
      mod.browserApi.browser.status(),
      mod.browserApi.browser.status(),
      mod.browserApi.browser.status(),
    ]);

    expect(countBind(invoke)).toBe(1);
    expect(channels(invoke)).toEqual([
      "browser:bind-scope",
      "browser:status",
      "browser:status",
      "browser:status",
      "browser:status",
    ]);
  });

  it("绑定失败：业务请求照发、结果可辨认、下次调用重试绑定", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { mod, invoke } = await loadModule("ws-alpha");
    invoke.mockRejectedValueOnce(new Error("ipc down"));

    const first = await mod.browserApi.browser.status();
    expect(channels(invoke)).toEqual(["browser:bind-scope", "browser:status"]);
    expect(first).toMatchObject({ scopeBindFailed: true });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("绑定失败");

    // 失败没有置「已绑定」：下一次调用会重试 bind，成功后不再打标
    const second = await mod.browserApi.browser.status();
    expect(countBind(invoke)).toBe(2);
    expect(second).not.toHaveProperty("scopeBindFailed");
  });

  it("并发 3 个调用只 bind 一次", async () => {
    const { mod, invoke } = await loadModule("ws-alpha");

    await Promise.all([
      mod.browserApi.browser.status(),
      mod.browserApi.browser.ensureRunning(),
      mod.browserApi.browser.open("https://example.com"),
    ]);

    expect(countBind(invoke)).toBe(1);
    expect(channels(invoke)).toEqual([
      "browser:bind-scope",
      "browser:status",
      "browser:ensure-running",
      "browser:open",
    ]);
  });
});

it("后台会话读写和迟到的打开结果不会改变前台浏览器分区", async () => {
  const { mod, invoke } = await loadModule("ws-a");
  const { sessionApi } = await import("./session");
  let finish!: (result: unknown) => void;
  invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const previous = sessionApi.session.open("session-a");
  mod.syncBrowserScope("ws-b");
  await sessionApi.session.create("ws-c");
  await sessionApi.session.setWorkspace("other", "ws-d");
  finish({ session: { workspaceId: "ws-a" } });
  await previous;
  await mod.browserApi.browser.status();
  expect(countBind(invoke)).toBe(1);
  expect(invoke).toHaveBeenLastCalledWith("browser:status", "ws-b");
});
