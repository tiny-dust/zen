// 终端面板按工作区分桶：切换恢复（PTY 不销毁）+ 后台桶内终端退出摘除。
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TerminalSessionInfo } from "@vela/shared";

import { useChatStore } from "@/stores/chat";
import { useLayoutStore } from "@/stores/layout";
import { useTerminalStore } from "@/stores/terminal";

function termOf(id: string): TerminalSessionInfo {
  return { id, shell: "/bin/zsh", pid: 1000 + Number(id.replace(/\D/g, "") || 0) } as TerminalSessionInfo;
}

type ExitHandler = (event: { sessionId: string; exitCode: number }) => void;
type DataHandler = (event: { sessionId: string; data: string }) => void;

let exitHandlers: ExitHandler[] = [];
let dataHandlers: DataHandler[] = [];

function stubTerminalZen() {
  exitHandlers = [];
  dataHandlers = [];
  vi.stubGlobal("vela", {
    terminal: {
      onData: vi.fn((handler: DataHandler) => {
        dataHandlers.push(handler);
        return () => undefined;
      }),
      onExit: vi.fn((handler: ExitHandler) => {
        exitHandlers.push(handler);
        return () => undefined;
      }),
    },
  });
}

beforeEach(() => {
  setActivePinia(createPinia());
  stubTerminalZen();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("terminal bindWorkspaceScope 按工作区分桶", () => {
  it("切换工作区再切回：恢复终端列表 / 活动终端 / 命名 / 分屏", () => {
    const store = useTerminalStore();
    store.bindWorkspaceScope("s1");
    // 直接布置现场（绕过 IPC 创建路径）
    store.sessions = [termOf("t1"), termOf("t2")];
    store.activeId = "t2";
    store.rename("t1", "build");
    store.splitMode = "columns";
    store.paneIds = ["t1", "t2"];

    store.bindWorkspaceScope("s2");
    expect(store.sessions).toHaveLength(0);
    expect(store.activeId).toBe("");
    expect(store.splitMode).toBe("none");

    // 新工作区里另有一组终端
    store.sessions = [termOf("t9")];
    store.activeId = "t9";

    store.bindWorkspaceScope("s1");
    expect(store.sessions.map((item) => item.id)).toEqual(["t1", "t2"]);
    expect(store.activeId).toBe("t2");
    expect(store.names["t1"]).toBe("build");
    expect(store.splitMode).toBe("columns");
    expect(store.paneIds).toEqual(["t1", "t2"]);
  });

  it("输出缓冲跨工作区全局共享：切走再切回按 id 回放", () => {
    const store = useTerminalStore();
    store.bindWorkspaceScope("s1");
    store.bindEvents();
    // 模拟主进程 PTY 输出（含后台会话的终端）
    for (const handler of dataHandlers) {
      handler({ sessionId: "t1", data: "hello " });
      handler({ sessionId: "t1", data: "zen" });
    }
    // 缓冲跨工作区全局共享：切走不销毁（后台终端继续写），切回直接按 id 读取
    store.bindWorkspaceScope("s2");
    for (const handler of dataHandlers) {
      handler({ sessionId: "t1", data: "!" });
    }
    store.bindWorkspaceScope("s1");
    expect(store.getBuffer("t1")).toBe("hello zen!");
  });

  it("后台工作区桶里的终端退出：从对应桶摘除，切回后不再出现", () => {
    const store = useTerminalStore();
    store.bindWorkspaceScope("s1");
    store.sessions = [termOf("t1"), termOf("t2")];
    store.activeId = "t1";
    store.paneIds = ["t1"];

    // 切走：t1/t2 进入 s1 桶；当前视图切到 s2（自己的一组终端）
    store.bindWorkspaceScope("s2");
    store.sessions = [termOf("t9")];
    store.activeId = "t9";
    store.paneIds = ["t9"];
    store.bindEvents();

    // 后台工作区 s1 的终端 t1 退出
    for (const handler of exitHandlers) {
      handler({ sessionId: "t1", exitCode: 0 });
    }
    // 当前视图（s2）不受影响
    expect(store.sessions.map((item) => item.id)).toEqual(["t9"]);
    expect(store.activeId).toBe("t9");

    // 切回 s1：t1 已摘除，t2 保留
    store.bindWorkspaceScope("s1");
    expect(store.sessions.map((item) => item.id)).toEqual(["t2"]);
    expect(store.names["t1"]).toBeUndefined();
  });

  it("底部面板已打开时切到空工作区，自动补一个终端；已有终端不重复创建", async () => {
    const create = vi.fn().mockImplementation(async () => ({
      ok: true,
      session: termOf(`t${create.mock.calls.length}`),
    }));
    vi.stubGlobal("vela", {
      terminal: { shell: vi.fn().mockResolvedValue({ path: "/bin/sh", args: [], label: "sh" }), create },
    });
    const layout = useLayoutStore();
    const store = useTerminalStore();
    store.bindWorkspaceScope("s1");
    layout.toggleBottom();
    await store.ensureForWorkspace();
    expect(store.sessions).toHaveLength(1);

    store.bindWorkspaceScope("s2");
    await vi.waitFor(() => expect(store.sessions).toHaveLength(1));
    expect(create).toHaveBeenCalledTimes(2);

    store.bindWorkspaceScope("s1");
    await store.ensureForWorkspace();
    expect(store.sessions).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(2);

    layout.toggleBottom();
    store.bindWorkspaceScope("s3");
    expect(store.sessions).toHaveLength(0);
    expect(create).toHaveBeenCalledTimes(2);
    layout.toggleBottom();
    await store.ensureForWorkspace();
    expect(store.sessions).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(3);
  });

  it("当前工作区的活动终端退出：refs 清理（含命名摘除）", () => {
    const store = useTerminalStore();
    store.bindWorkspaceScope("s1");
    store.sessions = [termOf("t1"), termOf("t2")];
    store.activeId = "t1";
    store.paneIds = ["t1"];
    store.rename("t1", "dev");
    store.bindEvents();

    for (const handler of exitHandlers) {
      handler({ sessionId: "t1", exitCode: 1 });
    }
    expect(store.sessions.map((item) => item.id)).toEqual(["t2"]);
    expect(store.activeId).toBe("t2");
    expect(store.names["t1"]).toBeUndefined();
    // 退出提示写进缓冲（切回/重挂时可见）
    expect(store.getBuffer("t1")).toContain("1");
  });

  it("活动快照、推送与退出按终端 ID 同步，不把空闲 shell 计入", async () => {
    let onActivity: ((event: { terminalId: string; ownerSessionId: string | null; active: boolean }) => void) | undefined;
    let resolveSnapshot!: (items: Array<{ terminalId: string; ownerSessionId: string | null; active: boolean }>) => void;
    const listActivities = vi.fn(() => new Promise<Awaited<Parameters<typeof resolveSnapshot>[0]>>((resolve) => {
      resolveSnapshot = resolve;
    }));
    vi.stubGlobal("vela", {
      terminal: {
        onData: vi.fn(() => () => undefined),
        onExit: vi.fn((handler: ExitHandler) => { exitHandlers.push(handler); return () => undefined; }),
        onActivity: vi.fn((handler: typeof onActivity) => { onActivity = handler; return () => undefined; }),
        listActivities,
      },
    });
    const store = useTerminalStore();
    store.bindEvents();
    onActivity?.({ terminalId: "t2", ownerSessionId: "s2", active: true });
    exitHandlers[0]?.({ sessionId: "old", exitCode: 0 });
    resolveSnapshot([
      { terminalId: "idle", ownerSessionId: "s1", active: false },
      { terminalId: "old", ownerSessionId: "s1", active: true },
      { terminalId: "t1", ownerSessionId: "s1", active: true },
    ]);
    await vi.waitFor(() => expect(store.activeActivities.map((item) => item.terminalId)).toEqual(["t1", "t2"]));
    onActivity?.({ terminalId: "t2", ownerSessionId: "s2", active: true });
    store.bindWorkspaceScope("different-workspace");
    expect(store.activeActivities.map((item) => item.terminalId)).toEqual(["t1", "t2"]);
    onActivity?.({ terminalId: "t1", ownerSessionId: "s1", active: false });
    exitHandlers[0]?.({ sessionId: "t2", exitCode: 0 });
    expect(store.activeActivities).toEqual([]);
  });

  it("新建及写入终端附带当前会话归属", async () => {
    const create = vi.fn().mockResolvedValue({ ok: true, session: termOf("t1") });
    const write = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("vela", {
      terminal: { shell: vi.fn().mockResolvedValue({ path: "/bin/zsh", args: [], label: "zsh" }), create, write },
    });
    const chat = useChatStore();
    chat.sessionId = "owner-session";
    const store = useTerminalStore();
    await store.start();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ ownerSessionId: "owner-session" }));
    await store.write("npm run dev\\r", "t1");
    expect(write).toHaveBeenCalledWith("t1", "npm run dev\\r", "owner-session");
  });
});

describe("关闭终端不被主进程拖住", () => {
  it("kill 一直不返回时，标签立即移除且 close 不挂起", async () => {
    const store = useTerminalStore();
    store.sessions = [termOf("1"), termOf("2")];
    store.activeId = "1";
    store.paneIds = ["1"];

    const kill = vi.fn(() => new Promise<{ ok: boolean }>(() => undefined));
    vi.stubGlobal("vela", { terminal: { onData: vi.fn(), onExit: vi.fn(), kill } });

    await expect(store.close("1")).resolves.toBeUndefined();
    expect(store.sessions.map((item) => item.id)).toEqual(["2"]);
    expect(kill).toHaveBeenCalledWith("1");
  });
});

it("isolates aggregate workcopy terminals from source PTYs even for the same session", async () => {
  const { useWorkspaceStore } = await import("@/stores/workspace");
  const { useSessionWorktreeStore } = await import("@/stores/session-worktree");
  let root = "/source";
  vi.stubGlobal("vela", { session: { worktree: async () => null, root: async () => root }, terminal: { write: vi.fn() } });
  const chat = useChatStore(); chat.sessionId = "a"; chat.sessionWorkspaceId = "workspace";
  useWorkspaceStore().groups = [{ id: "workspace", name: "Source", path: "/source", kind: "workspace", pinned: false, archived: false, createdAt: 1, sessions: [] }];
  const worktrees = useSessionWorktreeStore();
  await worktrees.load("a");
  const terminal = useTerminalStore();
  terminal.bindWorkspaceScope("workspace");
  terminal.sessions = [termOf("source-pty")]; terminal.activeId = "source-pty";
  root = "/copies/a";
  await worktrees.load("a");
  await terminal.write("echo wrong", "source-pty");
  expect(window.vela!.terminal.write).not.toHaveBeenCalled();
  terminal.bindWorkspaceScope("workspace");
  expect(terminal.sessions).toEqual([]);
  terminal.sessions = [termOf("copy-pty")]; terminal.activeId = "copy-pty";
  root = "/source";
  await worktrees.load("a");
  terminal.bindWorkspaceScope("workspace");
  expect(terminal.sessions.map((item) => item.id)).toEqual(["source-pty"]);
});

it("does not create, attach or open an external terminal after host root resolution fails", async () => {
  const { useSessionWorktreeStore } = await import("@/stores/session-worktree");
  const create = vi.fn(); const external = vi.fn();
  vi.stubGlobal("vela", { session: { worktree: async () => null, root: async () => { throw new Error("Missing aggregate checkout"); } }, terminal: { shell: async () => ({ path: "sh", args: [], label: "sh" }), create, openExternal: external } });
  const chat = useChatStore(); chat.sessionId = "a";
  const roots = useSessionWorktreeStore();
  await expect(roots.load("a")).rejects.toThrow("Missing aggregate checkout");
  const terminal = useTerminalStore();
  await terminal.start();
  await terminal.openExternal();
  expect(create).not.toHaveBeenCalled();
  expect(external).not.toHaveBeenCalled();
  expect(terminal.error).toContain("Missing aggregate checkout");
});

it("a newly started aggregate terminal attaches to its actual root bucket before App rebinding", async () => {
  const { useWorkspaceStore } = await import("@/stores/workspace");
  const { useSessionWorktreeStore } = await import("@/stores/session-worktree");
  let root = "/source";
  vi.stubGlobal("vela", { session: { worktree: async () => null, root: async () => root }, terminal: {
    shell: async () => ({ path: "sh", args: [], label: "sh" }),
    create: async ({ cwd }: { cwd: string }) => { if (cwd !== "/copies/a") throw new Error("Wrong root"); return { ok: true, session: termOf("copy-pty") }; },
  } });
  const chat = useChatStore(); chat.sessionId = "a"; chat.sessionWorkspaceId = "workspace";
  useWorkspaceStore().groups = [{ id: "workspace", name: "Source", path: "/source", kind: "workspace", pinned: false, archived: false, createdAt: 1, sessions: [] }];
  const roots = useSessionWorktreeStore();
  await roots.load("a");
  const terminal = useTerminalStore(); terminal.bindWorkspaceScope("workspace");
  terminal.sessions = [termOf("source-pty")]; terminal.activeId = "source-pty";
  root = "/copies/a";
  await roots.load("a");
  await terminal.start();
  expect(terminal.sessions.map((item) => item.id)).toEqual(["copy-pty"]);
  terminal.bindWorkspaceScope("workspace");
  expect(terminal.sessions.map((item) => item.id)).toEqual(["copy-pty"]);
});

it("ignores delayed restarts and queued starts after switching workspaces", async () => {
  const chat = useChatStore();
  chat.sessionId = "s1"; chat.sessionWorkspaceId = "project";
  let finish!: () => void;
  const kill = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const create = vi.fn(async () => ({ ok: true, session: termOf("new") }));
  vi.stubGlobal("vela", { terminal: { kill, create, shell: async () => ({ path: "sh", args: [], label: "sh" }) } });
  const store = useTerminalStore();
  store.bindWorkspaceScope("project");
  store.sessions = [termOf("one")];
  store.activeId = "one";
  const restarting = store.restart();
  const queued = store.start("/project");
  chat.sessionId = "s2"; chat.sessionWorkspaceId = "other";
  store.bindWorkspaceScope("other");
  store.sessions = [termOf("two")];
  store.activeId = "two";
  finish();
  await Promise.all([restarting, queued]);
  expect(create).not.toHaveBeenCalled();
  expect(store.activeId).toBe("two");
  expect(store.sessions.map(item => item.id)).toEqual(["two"]);
});
