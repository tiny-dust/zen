import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  ready: Promise.resolve(),
  buildMenu: vi.fn((template: Electron.MenuItemConstructorOptions[]) => ({ template })),
  failTray: false,
  trays: [] as Array<{
    setImage: ReturnType<typeof vi.fn>; setTitle: ReturnType<typeof vi.fn>;
    setToolTip: ReturnType<typeof vi.fn>; setContextMenu: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn>;
  }>,
  images: [] as Array<{ setTemplateImage: ReturnType<typeof vi.fn> }>,
}));

vi.mock("electron", () => ({
  app: { whenReady: () => electron.ready },
  Menu: { buildFromTemplate: electron.buildMenu },
  nativeImage: { createFromBitmap: () => {
    const image = { setTemplateImage: vi.fn() }; electron.images.push(image); return image;
  } },
  Tray: class extends EventEmitter {
    setImage = vi.fn(); setTitle = vi.fn(); setToolTip = vi.fn(); setContextMenu = vi.fn(); destroy = vi.fn();
    constructor() {
      super(); if (electron.failTray) throw new Error("No system tray available");
      electron.trays.push({ ...this, on: vi.fn() });
    }
  },
}));

import { buildComputerUseTrayMenu, createComputerUseTray } from "./computer-use-tray";
import type { ComputerUseState } from "@vela/shared";

const active: ComputerUseState = { enabled: true, sessions: [
  { id: "control-a", sessionId: "session-a", runId: "run-a", title: "验证开发页面", app: { id: "com.zen.desktop", name: "Vela" }, phase: "acting", startedAt: 1, updatedAt: 2 },
  { id: "control-b", sessionId: "session-b", runId: "run-b", title: "核对表格", app: { id: "com.apple.Numbers", name: "Numbers" }, phase: "stopping", startedAt: 1, updatedAt: 2 },
] };

function actions() {
  return { onStop: vi.fn((_id: string): unknown => undefined), onStopAll: vi.fn(), onOpen: vi.fn(), onOpenSession: vi.fn(), onQuit: vi.fn(), onError: vi.fn() };
}

function item(template: Electron.MenuItemConstructorOptions[], label: string): Electron.MenuItemConstructorOptions | undefined {
  for (const entry of template) {
    if (entry.label === label) return entry;
    if (Array.isArray(entry.submenu)) {
      const found = item(entry.submenu, label); if (found) return found;
    }
  }
}

beforeEach(() => {
  electron.ready = Promise.resolve(); electron.failTray = false;
  electron.trays.length = 0; electron.images.length = 0; vi.clearAllMocks();
});

describe("Computer Use tray menu", () => {
  it("shows the target apps and routes stop/open actions to their owning control and session", () => {
    const handlers = actions();
    const template = buildComputerUseTrayMenu(active, handlers);
    const stop = item(template, "停止使用 Vela");
    if (stop?.click) Reflect.apply(stop.click, undefined, []);
    expect(handlers.onStop).toHaveBeenCalledWith("control-a");
    expect(item(template, "正在停止 Numbers…")?.enabled).toBe(false);
    const session = item(template, "验证开发页面");
    if (session?.click) Reflect.apply(session.click, undefined, []);
    expect(handlers.onOpenSession).toHaveBeenCalledWith("session-a");
    const stopAll = item(template, "停止全部桌面控制"); if (stopAll?.click) Reflect.apply(stopAll.click, undefined, []);
    expect(handlers.onStopAll).toHaveBeenCalledOnce();
  });

  it("describes idle and blocked states without exposing a false active stop button", () => {
    const template = buildComputerUseTrayMenu({ enabled: true, sessions: [], lastError: "屏幕录制未授权" }, actions(), "en-US");
    expect(item(template, "Not controlling any app")?.enabled).toBe(false);
    expect(item(template, "屏幕录制未授权")?.enabled).toBe(false);
    expect(item(template, "Stop all computer use")).toBeUndefined();
  });
});

describe("Computer Use tray lifecycle", () => {
  it("waits for app readiness and renders the most recent update", async () => {
    let ready!: () => void; electron.ready = new Promise(resolve => { ready = resolve; });
    const tray = createComputerUseTray(actions(), "darwin");
    tray.update(active);
    expect(electron.trays).toHaveLength(0);
    ready(); await Promise.resolve();
    expect(electron.trays).toHaveLength(1);
    expect(electron.trays[0]?.setToolTip).toHaveBeenLastCalledWith(expect.stringContaining("Vela"));
    expect(electron.trays[0]?.setTitle).toHaveBeenLastCalledWith("控制中");
    expect(electron.images.every(image => image.setTemplateImage.mock.calls[0]?.[0] === true)).toBe(true);
    expect(tray.available()).toBe(true);
    tray.destroy();
  });

  it.each(["win32", "linux"] as const)("%s uses a color tray and rebuilds its menu for each status change", async platform => {
    const tray = createComputerUseTray(actions(), platform);
    await Promise.resolve();
    tray.update(active); tray.update({ enabled: true, sessions: [] });
    expect(electron.trays[0]?.setContextMenu).toHaveBeenCalledTimes(3);
    expect(electron.trays[0]?.setTitle).not.toHaveBeenCalled();
    expect(electron.images.every(image => image.setTemplateImage.mock.calls.length === 0)).toBe(true);
    tray.destroy();
  });

  it("is safely destroyed before Electron is ready and never creates a late icon", async () => {
    let ready!: () => void; electron.ready = new Promise(resolve => { ready = resolve; });
    const tray = createComputerUseTray(actions());
    tray.destroy(); tray.destroy(); ready(); await Promise.resolve();
    expect(electron.trays).toHaveLength(0);
    expect(tray.available()).toBe(false);
  });

  it("keeps the app available when the desktop environment cannot create a tray", async () => {
    electron.failTray = true; const handlers = actions();
    const tray = createComputerUseTray(handlers, "linux");
    await Promise.resolve();
    expect(tray.available()).toBe(false);
    expect(handlers.onError).toHaveBeenCalledOnce();
    expect(() => { tray.update(active); tray.destroy(); }).not.toThrow();
  });

  it("does not execute stale menu actions after destruction and observes rejected stop callbacks", async () => {
    const handlers = actions(); handlers.onStop.mockRejectedValueOnce(new Error("cancel failed"));
    const tray = createComputerUseTray(handlers); tray.update(active); await Promise.resolve();
    const template = electron.buildMenu.mock.calls.at(-1)?.[0] ?? [];
    const stop = item(template, "停止使用 Vela"); if (stop?.click) Reflect.apply(stop.click, undefined, []);
    await Promise.resolve(); await Promise.resolve();
    expect(handlers.onError).toHaveBeenCalledOnce();
    tray.destroy();
    const stopAll = item(template, "停止全部桌面控制"); if (stopAll?.click) Reflect.apply(stopAll.click, undefined, []);
    expect(handlers.onStopAll).not.toHaveBeenCalled();
    expect(electron.trays[0]?.destroy).toHaveBeenCalledOnce();
  });
});
