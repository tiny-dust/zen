import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComputerUseState } from "@vela/shared";
import type { ComputerUseTrayOptions } from "./computer-use-tray";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  listener: undefined as undefined | ((state: ComputerUseState) => void),
  state: { enabled: false, sessions: [] } as ComputerUseState,
  settings: vi.fn<() => Promise<{ cuaEnabled: boolean }>>(),
  locale: vi.fn<() => Promise<"zh-CN" | "en-US">>(),
  createTray: vi.fn<(options: ComputerUseTrayOptions) => { update: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }>(),
  updateTray: vi.fn(), destroyTray: vi.fn(), unsubscribe: vi.fn(), dispose: vi.fn(),
  stop: vi.fn<(id?: string) => Promise<{ ok: boolean }>>(),
  setEnabled: vi.fn<(enabled: boolean) => void>(),
}));

vi.mock("electron", () => ({ ipcMain: {
  handle: (name: string, handler: (...args: unknown[]) => unknown) => mocks.handlers.set(name, handler),
  removeHandler: (name: string) => mocks.handlers.delete(name),
} }));
vi.mock("./abilities/cua", () => ({ getCuaService: () => ({
  state: () => mocks.state, stop: mocks.stop, setEnabled: mocks.setEnabled, dispose: mocks.dispose,
  subscribe: (listener: (state: ComputerUseState) => void) => { mocks.listener = listener; return mocks.unsubscribe; },
}) }));
vi.mock("./computer-use-tray", () => ({ createComputerUseTray: mocks.createTray }));
vi.mock("./zen-dir", () => ({ loadAgentSettings: mocks.settings }));
vi.mock("./i18n", () => ({ currentLocale: mocks.locale }));

import { registerComputerUseIpc, shutdownComputerUse } from "./computer-use-ipc";

function register() {
  const options = { broadcast: vi.fn(), open: vi.fn(), openSession: vi.fn(), quit: vi.fn() };
  registerComputerUseIpc(options);
  return options;
}

async function initialState(): Promise<unknown> {
  return await mocks.handlers.get("cua:state")?.({});
}

beforeEach(() => {
  vi.clearAllMocks(); mocks.handlers.clear(); mocks.listener = undefined;
  mocks.state = { enabled: false, sessions: [] };
  mocks.settings.mockResolvedValue({ cuaEnabled: true }); mocks.locale.mockResolvedValue("en-US");
  mocks.stop.mockResolvedValue({ ok: true });
  mocks.createTray.mockReturnValue({ update: mocks.updateTray, destroy: mocks.destroyTray });
  mocks.setEnabled.mockImplementation(enabled => {
    mocks.state = { ...mocks.state, enabled }; mocks.listener?.(mocks.state);
  });
});
afterEach(() => shutdownComputerUse());

describe("Computer Use IPC wiring", () => {
  it("loads the current locale and configured initial state into the tray and state IPC", async () => {
    register();
    expect(await initialState()).toEqual({ enabled: true, sessions: [] });
    expect(mocks.createTray).toHaveBeenCalledWith(expect.objectContaining({ locale: "en-US" }));
    expect(mocks.updateTray).toHaveBeenLastCalledWith({ enabled: true, sessions: [] });
  });

  it("keeps every window and the tray in sync and routes open actions", async () => {
    const options = register(); await initialState();
    const tray = mocks.createTray.mock.calls[0]?.[0];
    vi.clearAllMocks();
    const state: ComputerUseState = { enabled: true, sessions: [{
      id: "lease-a", sessionId: "chat-a", runId: "run-a", title: "验证页面", phase: "acting", startedAt: 1, updatedAt: 2,
    }] };
    mocks.listener?.(state);
    expect(mocks.updateTray).toHaveBeenCalledWith(state);
    expect(options.broadcast).toHaveBeenCalledWith("cua:changed", state);
    tray?.onOpen(); tray?.onOpenSession("chat-a"); tray?.onQuit();
    expect(options.open).toHaveBeenCalledOnce();
    expect(options.openSession).toHaveBeenCalledWith("chat-a");
    expect(options.quit).toHaveBeenCalledOnce();
  });

  it("passes exact run ids to stop and rejects invalid ids without invoking the controller", async () => {
    register(); await initialState();
    const stop = mocks.handlers.get("cua:stop");
    expect(await stop?.({}, "lease-a")).toEqual({ ok: true });
    expect(mocks.stop).toHaveBeenLastCalledWith("lease-a");
    const tray = mocks.createTray.mock.calls[0]?.[0];
    await tray?.onStop("lease-b"); expect(mocks.stop).toHaveBeenLastCalledWith("lease-b");
    await tray?.onStopAll(); expect(mocks.stop).toHaveBeenLastCalledWith();
    mocks.stop.mockClear();
    expect(stop?.({}, 42)).toEqual({ ok: false, error: "无效的桌面控制标识" });
    expect(stop?.({}, "")).toEqual({ ok: false, error: "无效的桌面控制标识" });
    expect(mocks.stop).not.toHaveBeenCalled();
  });

  it("does not recreate a tray or re-enable control after shutdown while initialization is pending", async () => {
    let settingsReady!: (settings: { cuaEnabled: boolean }) => void;
    let localeReady!: (locale: "en-US") => void;
    mocks.settings.mockReturnValue(new Promise(resolve => { settingsReady = resolve; }));
    mocks.locale.mockReturnValue(new Promise(resolve => { localeReady = resolve; }));
    const options = register(); const pendingState = initialState();
    shutdownComputerUse(); shutdownComputerUse();
    settingsReady({ cuaEnabled: true }); localeReady("en-US"); await pendingState;
    expect(mocks.setEnabled).not.toHaveBeenCalled();
    expect(mocks.createTray).not.toHaveBeenCalled();
    expect(mocks.unsubscribe).toHaveBeenCalledOnce(); expect(mocks.dispose).toHaveBeenCalledOnce();
    expect(mocks.handlers.size).toBe(0);
    mocks.listener?.({ enabled: true, sessions: [] });
    expect(options.broadcast).not.toHaveBeenCalled();
  });
});
