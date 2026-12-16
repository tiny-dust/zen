import { defineStore } from "pinia";
import { computed, ref } from "vue";

import type {
  TerminalActivity,
  TerminalFontSettings,
  TerminalSessionInfo,
  TerminalShellInfo,
} from "@vela/shared";
import { useChatStore } from "@/stores/chat";
import { useLayoutStore } from "@/stores/layout";
import { createSessionBuckets } from "@/stores/session-buckets";
import { useSessionWorktreeStore } from "@/stores/session-worktree";
import { useWorkspaceStore } from "@/stores/workspace";
import { i18n } from "@/locales";

/** 分屏：none=单栏；columns=左右；rows=上下 */
export type TerminalSplitMode = "none" | "columns" | "rows";

const fallbackFont: TerminalFontSettings = {
  fontFamily:
    '"MesloLGS NF", "0xProto Nerd Font", "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
  fontSize: 12,
  primaryFamily: "MesloLGS NF",
  source: "fallback",
  isNerdFont: true,
};

export const useTerminalStore = defineStore("terminal", () => {
  const shellInfo = ref<TerminalShellInfo | null>(null);
  const fontInfo = ref<TerminalFontSettings>(fallbackFont);
  const sessions = ref<TerminalSessionInfo[]>([]);
  /** 所有工作区的活跃命令快照；空闲 shell 不在其中。 */
  const activeActivities = ref<TerminalActivity[]>([]);
  const activeId = ref("");
  /** 自定义名称（按会话）；未命名时用 shell + 序号 */
  const names = ref<Record<string, string>>({});
  /** 分屏布局：pane 槽位对应 sessionId */
  const splitMode = ref<TerminalSplitMode>("none");
  const paneIds = ref<string[]>([]);
  const buffers = new Map<string, string>();
  const error = ref("");

  /** 单个工作区的终端面板状态（分桶快照）；输出缓冲 buffers 跨工作区全局共享 */
  interface TerminalBucketState {
    sessions: TerminalSessionInfo[];
    activeId: string;
    names: Record<string, string>;
    splitMode: TerminalSplitMode;
    paneIds: string[];
  }

  const workspaceBuckets = createSessionBuckets<TerminalBucketState>({
    initial: () => ({ sessions: [], activeId: "", names: {}, splitMode: "none", paneIds: [] }),
    capture: () => ({
      sessions: sessions.value,
      activeId: activeId.value,
      names: names.value,
      splitMode: splitMode.value,
      paneIds: paneIds.value,
    }),
    restore: (state) => {
      sessions.value = state.sessions;
      activeId.value = state.activeId;
      names.value = state.names;
      splitMode.value = state.splitMode;
      paneIds.value = state.paneIds;
    },
  });

  /**
   * 工作区切换：终端列表 / 活动终端 / 分屏 / 命名按工作区恢复——
   * 同一工作目录的会话共享终端现场（不按会话隔离）。
   * 主进程 PTY 与输出缓冲不销毁——其它工作区的终端继续在后台跑，
   * 切回时 useTerminalPanes 重新挂载 xterm 并回放缓冲。
   */
  function executionScope(workspaceId: string) {
    const chat = useChatStore();
    const roots = useSessionWorktreeStore();
    const localPath = useWorkspaceStore().pathOf(chat.sessionWorkspaceId);
    const root = roots.cwd(chat.sessionId, localPath);
    const blocked = roots.rootBlocked(chat.sessionId);
    const isolated = !!roots.current(chat.sessionId) || (!!root && root !== localPath);
    const key = blocked
      ? `${workspaceId}:unresolved:${chat.sessionId}`
      : `${workspaceId}:root:${root ?? "legacy"}${isolated ? `:session:${chat.sessionId}` : ""}`;
    return { key, root, blocked, sessionId: chat.sessionId, error: roots.rootError(chat.sessionId) };
  }

  function bindWorkspaceScope(workspaceId: string) {
    const scope = executionScope(workspaceId);
    const changed = workspaceBuckets.switchTo(scope.key);
    error.value = scope.error;
    if (changed && !scope.blocked && !useLayoutStore().bottomCollapsed && !sessions.value.length) {
      void ensureForWorkspace();
    }
  }

  /** 活跃会话的终端面板状态视图：getter/setter 直连 refs，可复用桶内的 prune 逻辑 */
  const liveState: TerminalBucketState = {
    get sessions() {
      return sessions.value;
    },
    set sessions(next) {
      sessions.value = next;
    },
    get activeId() {
      return activeId.value;
    },
    set activeId(next) {
      activeId.value = next;
    },
    get names() {
      return names.value;
    },
    set names(next) {
      names.value = next;
    },
    get splitMode() {
      return splitMode.value;
    },
    set splitMode(next) {
      splitMode.value = next;
    },
    get paneIds() {
      return paneIds.value;
    },
    set paneIds(next) {
      paneIds.value = next;
    },
  };

  /** 从某个工作区桶里摘除已退出的终端（后台工作区的终端退出时同步其桶） */
  function pruneTerminalFromBucket(state: TerminalBucketState, id: string) {
    if (!state.sessions.some((item) => item.id === id)) {
      return;
    }
    state.sessions = state.sessions.filter((item) => item.id !== id);
    const nextNames = { ...state.names };
    delete nextNames[id];
    state.names = nextNames;
    state.paneIds = state.paneIds.filter((item) => item !== id);
    if (state.paneIds.length <= 1) {
      state.splitMode = "none";
      if (state.paneIds[0]) {
        state.activeId = state.paneIds[0];
      }
    }
    if (state.activeId === id) {
      state.activeId = state.sessions[0]?.id ?? "";
      if (state.splitMode === "none") {
        state.paneIds = state.activeId ? [state.activeId] : [];
      }
    }
  }

  /** 终端退出/关闭时：活跃工作区走 refs 清理，其余工作区桶统一摘除该终端 */
  function pruneTerminalEverywhere(id: string) {
    workspaceBuckets.editAll((state) => {
      pruneTerminalFromBucket(state, id);
    });
  }

  const shellLabel = computed(
    () => shellInfo.value?.label || shellInfo.value?.path || i18n.global.t("app.terminal.defaultShell"),
  );
  const session = computed(
    () => sessions.value.find((item) => item.id === activeId.value) ?? null,
  );
  const sessionId = computed(() => activeId.value);
  const buffer = computed(() => buffers.get(activeId.value) || "");
  const ready = computed(() => sessions.value.length > 0);
  /** 当前可见 pane 中的会话（分屏时 2 个，单栏时 1 个） */
  const visibleSessions = computed(() => {
    if (splitMode.value === "none" || !paneIds.value.length) {
      return activeId.value
        ? sessions.value.filter((item) => item.id === activeId.value)
        : sessions.value.slice(0, 1);
    }
    return paneIds.value
      .map((id) => sessions.value.find((item) => item.id === id))
      .filter((item): item is TerminalSessionInfo => Boolean(item));
  });

  function getBuffer(id: string): string {
    return buffers.get(id) || "";
  }

  function displayName(id: string, fallbackIndex?: number): string {
    const custom = names.value[id]?.trim();
    if (custom) {
      return custom;
    }
    const index =
      fallbackIndex ?? sessions.value.findIndex((item) => item.id === id);
    const info = sessions.value.find((item) => item.id === id);
    const shellName = info?.shell.split("/").pop() || "sh";
    return `${(index < 0 ? 0 : index) + 1}: ${shellName}`;
  }

  function rename(id: string, name: string) {
    const trimmed = name.trim();
    names.value = { ...names.value, [id]: trimmed };
  }

  function appendData(id: string, data: string) {
    const prev = buffers.get(id) || "";
    const next = prev.length > 200_000 ? `${prev.slice(-150_000)}${data}` : `${prev}${data}`;
    buffers.set(id, next);
  }

  function removeFromPanes(id: string) {
    paneIds.value = paneIds.value.filter((item) => item !== id);
    if (paneIds.value.length <= 1) {
      splitMode.value = "none";
      if (paneIds.value[0]) {
        activeId.value = paneIds.value[0];
      }
    }
  }

  let eventsUnbind: (() => void) | null = null;

  function applyActivity(event: TerminalActivity) {
    activeActivities.value = activeActivities.value.filter((item) => item.terminalId !== event.terminalId);
    if (event.active && event.ownerSessionId) activeActivities.value.push(event);
  }

  /**
   * 终端事件跟随应用生命周期只绑一次（底部面板/右栏终端模块都可能挂载）；
   * 返回的清理函数保留兼容旧调用方，但不真正解绑，避免面板收起后丢事件。
   */
  function bindEvents() {
    const zen = window.vela;
    if (!zen?.terminal || eventsUnbind) {
      return () => undefined;
    }
    const offData = zen.terminal.onData((event) => {
      appendData(event.sessionId, event.data);
    });
    let pending: Map<string, TerminalActivity> | null = new Map();
    const handleActivity = (event: TerminalActivity) => {
      pending?.set(event.terminalId, event);
      applyActivity(event);
    };
    const offActivity = zen.terminal.onActivity?.(handleActivity);
    void zen.terminal.listActivities?.().then((list) => {
      const merged = new Map(list.map((item) => [item.terminalId, item]));
      for (const [id, event] of pending ?? []) merged.set(id, event);
      activeActivities.value = [...merged.values()].filter((item) => item.active && item.ownerSessionId);
      pending = null;
    }).catch(() => undefined);
    const offExit = zen.terminal.onExit((event) => {
      handleActivity({ terminalId: event.sessionId, ownerSessionId: null, active: false });
      appendData(
        event.sessionId,
        `\n${i18n.global.t("app.terminal.processExited", { code: event.exitCode })}\n`,
      );
      // 活跃工作区走 refs 清理（终端不在当前列表时 prune 内部直接跳过）；
      // 不在这里自动新建：与 close()/restart() 的创建路径并发会一次冒出两个终端
      pruneTerminalFromBucket(liveState, event.sessionId);
      // 后台工作区桶里的同一终端一并摘除（退出事件对全部 PTY 生效）
      pruneTerminalEverywhere(event.sessionId);
    });
    eventsUnbind = () => {
      offData();
      offActivity?.();
      offExit();
    };
    return () => undefined;
  }

  async function loadShell() {
    if (!window.vela?.terminal) {
      return;
    }
    shellInfo.value = await window.vela.terminal.shell();
  }

  /** 读取系统终端字体（VS Code / iTerm / Terminal.app），并带 Nerd Font 回退 */
  async function loadFont() {
    if (!window.vela?.terminal?.font) {
      return;
    }
    try {
      const result = await window.vela.terminal.font();
      if (result?.fontFamily) {
        fontInfo.value = result;
      }
    } catch {
      // 保留 fallback
    }
  }

  /** 队列只串行化同一个工作区的创建。切走之后，旧请求不得在新目录执行。 */
  function requestScope() {
    const chat = useChatStore();
    return JSON.stringify([workspaceBuckets.activeKey, chat.sessionId, executionScope(chat.sessionWorkspaceId).key]);
  }
  const starts = new Map<string, Promise<void>>();

  function start(cwd?: string, cols = 80, rows = 24): Promise<void> {
    const origin = requestScope();
    const previous = starts.get(origin) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => {
      if (requestScope() === origin) return doStart(cwd, cols, rows);
    }).finally(() => {
      if (starts.get(origin) === run) starts.delete(origin);
    });
    starts.set(origin, run);
    return run;
  }

  async function doStart(cwd?: string, cols = 80, rows = 24) {
    if (!window.vela?.terminal) {
      error.value = i18n.global.t("app.terminal.ipcUnavailable");
      return;
    }
    const chat = useChatStore();
    const workspaceId = chat.sessionWorkspaceId;
    const scope = executionScope(workspaceId);
    if (scope.blocked) { error.value = scope.error; return; }
    // Keep start safe even when its caller runs before the App scope watcher.
    if (typeof window.vela.session?.root === "function") workspaceBuckets.switchTo(scope.key);
    const origin = requestScope();
    error.value = "";
    await loadShell();
    await loadFont();
    if (requestScope() !== origin) return;
    const result = await window.vela.terminal.create({
      cwd: cwd || scope.root,
      cols,
      rows,
      ownerSessionId: scope.sessionId || undefined,
    });
    if (!result.ok || !result.session) {
      if (requestScope() !== origin) return;
      error.value = result.error || i18n.global.t("app.terminal.startFailed");
      return;
    }
    if (requestScope() !== origin) {
      // A terminal created for a stale directory must never attach to the new scope.
      await window.vela.terminal.kill(result.session.id);
      return;
    }
    const created = result.session;
    sessions.value = [...sessions.value, created];
    buffers.set(created.id, "");
    activeId.value = created.id;
    if (splitMode.value === "none") {
      paneIds.value = [created.id];
    } else {
      // 分屏中新建：替换当前活动 pane
      const index = paneIds.value.indexOf(activeId.value);
      if (index >= 0) {
        paneIds.value = paneIds.value.map((id, i) => (i === index ? created.id : id));
      } else if (paneIds.value.length < 2) {
        paneIds.value = [...paneIds.value, created.id];
      } else {
        paneIds.value = [paneIds.value[0]!, created.id];
      }
    }
  }

  /** 水平/垂直分屏：在相邻 pane 新建终端 */
  async function split(direction: "columns" | "rows") {
    if (splitMode.value === direction && paneIds.value.length >= 2) {
      return;
    }
    const origin = requestScope();
    let baseId = activeId.value || sessions.value[0]?.id;
    if (!baseId) {
      await start();
      if (requestScope() !== origin) return;
      baseId = activeId.value;
      if (!baseId) {
        return;
      }
    }
    await start();
    const created = activeId.value;
    if (requestScope() !== origin || !created || created === baseId) {
      return;
    }
    splitMode.value = direction;
    paneIds.value = [baseId, created];
  }

  /** 取消分屏：保留活动终端为单栏，其它会话仍在 Tab 列表 */
  function unsplit() {
    splitMode.value = "none";
    if (activeId.value) {
      paneIds.value = [activeId.value];
    } else if (sessions.value[0]) {
      activeId.value = sessions.value[0].id;
      paneIds.value = [activeId.value];
    } else {
      paneIds.value = [];
    }
  }

  function setActive(id: string) {
    if (sessions.value.some((item) => item.id === id)) {
      activeId.value = id;
      if (splitMode.value === "none") {
        paneIds.value = [id];
      } else if (!paneIds.value.includes(id)) {
        // 分屏时点击其它 Tab：替换活动 pane
        const activeInPane = paneIds.value.findIndex((pid) => pid === activeId.value);
        if (activeInPane >= 0 && paneIds.value.length === 2) {
          paneIds.value = paneIds.value.map((pid, i) => (i === activeInPane ? id : pid));
        } else {
          paneIds.value = [paneIds.value[0] || id, id];
        }
      }
    }
  }

  async function write(data: string, id = activeId.value) {
    if (!window.vela?.terminal || !id) {
      return;
    }
    const chat = useChatStore();
    const scope = executionScope(chat.sessionWorkspaceId);
    if (scope.blocked || (workspaceBuckets.activeKey && workspaceBuckets.activeKey !== scope.key)) {
      error.value = scope.error || i18n.global.t("workspaceManagement.rootUnavailable");
      return;
    }
    if (!sessions.value.some((item) => item.id === id)) return;
    await window.vela.terminal.write(id, data, chat.sessionId || undefined);
  }

  async function resize(cols: number, rows: number, id = activeId.value) {
    if (!window.vela?.terminal || !id) {
      return;
    }
    await window.vela.terminal.resize(id, cols, rows);
  }

  async function restart(cwd?: string) {
    const origin = requestScope();
    const id = activeId.value;
    if (id && window.vela?.terminal) {
      await window.vela.terminal.kill(id);
      pruneTerminalFromBucket(liveState, id);
      buffers.delete(id);
      // kill 不触发 onExit 事件：手动从其它工作区桶里摘除
      pruneTerminalEverywhere(id);
    }
    if (origin === requestScope()) await start(cwd);
  }

  async function close(id: string) {
    if (!window.vela?.terminal || !id || !sessions.value.some(item => item.id === id)) {
      return;
    }
    // 先移除界面再杀进程：主进程忙于跑 Agent 时，kill 的 IPC 可能迟迟不回，
    // 不能让「关闭终端」看起来没生效、甚至把整个面板卡住。
    void window.vela.terminal.kill(id).catch(() => undefined);
    buffers.delete(id);
    const nextNames = { ...names.value };
    delete nextNames[id];
    names.value = nextNames;
    const index = sessions.value.findIndex((item) => item.id === id);
    sessions.value = sessions.value.filter((item) => item.id !== id);
    removeFromPanes(id);
    if (activeId.value === id) {
      const neighbor = sessions.value[Math.min(index, sessions.value.length - 1)];
      activeId.value = neighbor?.id ?? "";
      if (splitMode.value === "none") {
        paneIds.value = activeId.value ? [activeId.value] : [];
      }
    }
    // kill 不触发 onExit 事件：手动从其它工作区桶里摘除
    pruneTerminalEverywhere(id);
    // 全部关掉后不自动补建：面板保留「暂无终端」，由 Plus / ensureForWorkspace 显式创建
  }

  /** 展开底部面板时：保证至少有一个终端；并发去重，已有会话则不新建（避免新开冒出两个） */
  const ensureInFlight = new Map<string, Promise<void>>();
  function ensureForWorkspace(): Promise<void> {
    const origin = requestScope();
    const pending = ensureInFlight.get(origin);
    if (pending) return pending;
    const run = doEnsureForWorkspace(origin).finally(() => ensureInFlight.delete(origin));
    ensureInFlight.set(origin, run);
    return run;
  }

  async function doEnsureForWorkspace(origin: string) {
    await starts.get(origin)?.catch(() => undefined);
    if (requestScope() !== origin || sessions.value.length) return;
    await start();
  }

  async function openExternal() {
    if (!window.vela?.terminal) {
      return { ok: false, error: i18n.global.t("app.terminal.ipcUnavailable") };
    }
    const scope = executionScope(useChatStore().sessionWorkspaceId);
    if (scope.blocked) {
      error.value = scope.error;
      return { ok: false, error: scope.error };
    }
    return window.vela.terminal.openExternal(scope.root);
  }

  return {
    shellInfo,
    fontInfo,
    sessions,
    activeActivities,
    session,
    sessionId,
    activeId,
    shellLabel,
    buffer,
    error,
    ready,
    names,
    splitMode,
    paneIds,
    visibleSessions,
    getBuffer,
    displayName,
    rename,
    bindEvents,
    bindWorkspaceScope,
    loadShell,
    loadFont,
    start,
    split,
    unsplit,
    setActive,
    write,
    resize,
    restart,
    close,
    ensureForWorkspace,
    openExternal,
  };
});
