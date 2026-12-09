import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MockWindow {
  name: string;
  destroyed: boolean;
  isDestroyed(): boolean;
}

const windows: MockWindow[] = [];
const petWindows = new Set<MockWindow>();
const trayWindows = new Set<MockWindow>();

vi.mock("electron", () => ({
  BrowserWindow: {
    getAllWindows: () => windows.filter((win) => !win.destroyed),
  },
}));
vi.mock("../pet-window", () => ({
  isPetWindow: (win: unknown) => petWindows.has(win as MockWindow),
}));
vi.mock("../pet-tray-window", () => ({
  isPetTrayWindow: (win: unknown) => trayWindows.has(win as MockWindow),
}));

import {
  currentHostWindow,
  isMainHostWindow,
  resolveHostWindow,
  setBrowserHostWindowProvider,
} from "./host-window";

function windowOf(name: string): MockWindow {
  const win: MockWindow = {
    name,
    destroyed: false,
    isDestroyed() {
      return win.destroyed;
    },
  };
  windows.push(win);
  return win;
}

function asWindow(win: MockWindow | null): Electron.BrowserWindow | null {
  return win as unknown as Electron.BrowserWindow | null;
}

beforeEach(() => {
  windows.length = 0;
  petWindows.clear();
  trayWindows.clear();
  setBrowserHostWindowProvider(null);
});

afterEach(() => {
  setBrowserHostWindowProvider(null);
});

describe("宿主窗口解析", () => {
  it("只有桌宠窗 + 托盘窗时返回 null（不把辅助窗口当宿主）", () => {
    const pet = windowOf("pet");
    const tray = windowOf("tray");
    petWindows.add(pet);
    trayWindows.add(tray);

    expect(resolveHostWindow()).toBeNull();
    expect(currentHostWindow()).toBeNull();
  });

  it("主窗口存在时永远选主窗口，而不是先出现的桌宠窗", () => {
    const pet = windowOf("pet");
    const main = windowOf("main");
    petWindows.add(pet);

    expect(resolveHostWindow()).toBe(main);
    expect(isMainHostWindow(asWindow(main))).toBe(true);
    expect(isMainHostWindow(asWindow(pet))).toBe(false);
  });

  it("存在多个普通窗口且没有 provider 时返回 null（说不清是谁就不猜）", () => {
    windowOf("main");
    windowOf("other");
    expect(resolveHostWindow()).toBeNull();
  });

  it("provider 注册后以 provider 为准，多个普通窗口也不影响", () => {
    const main = windowOf("main");
    windowOf("other");
    setBrowserHostWindowProvider(() => asWindow(main));

    expect(resolveHostWindow()).toBe(main);
    expect(currentHostWindow()).toBe(main);
    expect(isMainHostWindow(asWindow(main))).toBe(true);
  });

  it("显式传入的宿主优先（面板 attach 的 sender 窗口）", () => {
    const main = windowOf("main");
    const other = windowOf("other");
    setBrowserHostWindowProvider(() => asWindow(main));

    expect(resolveHostWindow(asWindow(other))).toBe(other);
  });

  it("画中画窗口不会抢宿主：ignore 把它排除后只剩主窗口", () => {
    const main = windowOf("main");
    const pip = windowOf("pip");

    expect(resolveHostWindow(undefined, asWindow(pip))).toBe(main);
  });

  it("已销毁的 provider 窗口回落到唯一候选，或如实返回 null", () => {
    const main = windowOf("main");
    setBrowserHostWindowProvider(() => asWindow(main));
    main.destroyed = true;

    expect(resolveHostWindow()).toBeNull();
    expect(isMainHostWindow(asWindow(main))).toBe(false);
  });
});
