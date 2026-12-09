import type { BrowserWindow } from "electron";
import { BrowserWindow as Windows } from "electron";

import { isPetTrayWindow } from "../pet-tray-window";
import { isPetWindow } from "../pet-window";

/**
 * 浏览器视图宿主解析：只认主窗口，绝不猜。
 * 旧实现用 `getAllWindows()[0]` 兜底，窗口重建/画中画/桌宠同时存在时会把页面挂到辅助窗口上
 * （页面「已打开但看不见」的来源之一）。现在的来源优先级：
 * 1. 调用方显式传入的宿主（面板 attach 的 sender 窗口）；
 * 2. index.ts 注册的主窗口 provider（窗口重建后读到新值）；
 * 3. 现有窗口里**唯一**的普通窗口（排除桌宠/托盘/画中画）；多于一个候选就返回 null。
 * 都拿不到就 null，由调用方按 no-window 如实上报。
 */
let hostProvider: (() => BrowserWindow | null) | null = null;

/** 由 index.ts 注册主窗口来源（跨窗口重建读取最新值）；传入 null 清除 */
export function setBrowserHostWindowProvider(provider: (() => BrowserWindow | null) | null): void {
  hostProvider = provider;
}

function usable(win: BrowserWindow | null | undefined): BrowserWindow | null {
  if (!win || win.isDestroyed()) {
    return null;
  }
  // 桌宠浮窗 / 托盘面板不是主界面：浏览器视图挂上去会盖住它们且随其关闭丢失
  if (isPetWindow(win) || isPetTrayWindow(win)) {
    return null;
  }
  return win;
}

function uniqueWindow(ignore: BrowserWindow | null): BrowserWindow | null {
  const candidates = Windows.getAllWindows().filter((win) => usable(win) && win !== ignore);
  // 只有一个候选才是可确定的主窗口；多个就说不清是谁，宁可报 no-window
  return candidates.length === 1 ? candidates[0] ?? null : null;
}

/**
 * 解析宿主窗口。ignore：本服务自己的画中画窗口（它不是主界面，也不该被当成候选）。
 */
export function resolveHostWindow(
  explicit?: BrowserWindow | null,
  ignore?: BrowserWindow | null,
): BrowserWindow | null {
  return (
    usable(explicit) ??
    usable(hostProvider?.() ?? null) ??
    uniqueWindow(ignore ?? null)
  );
}

/** 当前主窗口（诊断/IPC 判断 sender 是否主窗口用），不含桌宠/托盘窗 */
export function currentHostWindow(): BrowserWindow | null {
  return usable(hostProvider?.() ?? null) ?? uniqueWindow(null);
}

/** sender 窗口是否是主窗口（scope 绑定采集用，不认画中画/桌宠窗） */
export function isMainHostWindow(win: BrowserWindow | null): boolean {
  const target = usable(win);
  if (!target) {
    return false;
  }
  const preferred = usable(hostProvider?.() ?? null);
  if (preferred) {
    return preferred === target;
  }
  return uniqueWindow(target) === null && Windows.getAllWindows().filter((w) => usable(w)).length === 1;
}
