import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import type { AbilityProbe, CuaAppAction, CuaApplication, CuaAppsResult, CuaAppState, CuaBounds, CuaElement } from "@vela/shared";
import { parseKeyCombo } from "./commands";
import { CUA_NATIVE_MACOS_SOURCE } from "./cua-native-macos";
import { executePortableCua } from "./cua-native-platforms";
import { defaultSwiftCacheRoot, swiftToolPaths } from "./swift-tools";

export interface NativeCuaRequest {
  operation: "probe" | "apps" | "select" | "observe" | "act";
  appId?: string;
  windowId?: string;
  action?: Record<string, unknown>;
  elementPath?: number[];
  fingerprint?: string;
  keyCode?: number;
  expectedPid?: number;
  modifiers?: string[];
  expectedWindow?: { title: string; bounds: CuaBounds };
}
type NativeExecutor = (request: NativeCuaRequest, signal?: AbortSignal) => Promise<unknown>;
interface PrivateElement extends CuaElement { path: number[]; fingerprint: string }
interface Snapshot { state: CuaAppState; nodes: Map<number, PrivateElement>; expiresAt: number }
const exec = promisify(execFile);
const MAC_KEY_CODES: Record<string, number> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
  "]": 30, o: 31, u: 32, "[": 33, i: 34, p: 35, enter: 36, return: 36, l: 37, j: 38, "'": 39, k: 40, ";": 41,
  "\\": 42, ",": 43, "/": 44, n: 45, m: 46, ".": 47, tab: 48, space: 49, "`": 50, delete: 51, backspace: 51,
  esc: 53, escape: 53, home: 115, pageup: 116, end: 119, pagedown: 121, left: 123, right: 124, down: 125, up: 126,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function application(value: unknown): CuaApplication | null {
  const data = record(value);
  if (!data || typeof data.id !== "string" || typeof data.name !== "string" || !data.id || data.id.length > 4096) return null;
  return { id: data.id, name: data.name.slice(0, 512), ...(typeof data.pid === "number" && Number.isInteger(data.pid) ? { pid: data.pid } : {}) };
}
function bounds(value: unknown): CuaBounds | undefined {
  const data = record(value);
  if (!data || ![data.x, data.y, data.width, data.height].every(n => typeof n === "number" && Number.isFinite(n))) return;
  if (typeof data.x !== "number" || typeof data.y !== "number" || typeof data.width !== "number" || typeof data.height !== "number" || data.width <= 0 || data.height <= 0 || data.width > 32768 || data.height > 32768) return;
  return { x: data.x, y: data.y, width: data.width, height: data.height };
}
function nativeError(value: unknown): string {
  const data = record(value);
  return typeof data?.error === "string" ? data.error.slice(0, 2000) : "无法读取目标应用，请检查辅助功能授权并重试";
}
function validAppId(id: string): boolean { return typeof id === "string" && id.length > 0 && id.length <= 4096 && !id.includes("\0"); }

/** Only the latest observation can authorize an action. Native AX paths never cross IPC. */
export class NativeCuaBackend {
  private readonly snapshots = new Map<string, Snapshot>();
  constructor(private readonly execute: NativeExecutor = executeNative) {}

  async probe(signal?: AbortSignal): Promise<AbilityProbe> {
    try {
      signal?.throwIfAborted();
      const raw = record(await this.execute({ operation: "probe" }, signal));
      if (signal?.aborted) return { supported: false, reason: "桌面操作已取消" };
      if (raw?.ok !== true) return { supported: false, reason: nativeError(raw) };
      if (raw.accessibility === false) return { supported: false, reason: "请在系统设置 → 隐私与安全性 → 辅助功能中允许 Vela 及其桌面控制组件" };
      return { supported: true, backend: process.platform === "darwin" ? "macOS Accessibility" : process.platform === "win32" ? "Windows window messages" : "X11 XSendEvent" };
    } catch (error) { return { supported: false, reason: error instanceof Error ? error.message : "桌面控制组件不可用" }; }
  }

  async listApps(signal?: AbortSignal): Promise<CuaAppsResult> {
    if (signal?.aborted) return { ok: false, apps: [], error: "桌面操作已取消" };
    try {
      const raw = record(await this.execute({ operation: "apps" }, signal));
      if (!raw?.ok || !Array.isArray(raw.apps)) return { ok: false, apps: [], error: nativeError(raw) };
      return { ok: true, apps: raw.apps.map(application).filter((app): app is CuaApplication => app !== null).slice(0, 200) };
    } catch (error) { return { ok: false, apps: [], error: error instanceof Error ? error.message : "无法列出应用" }; }
  }

  selectApp(appId: string, signal?: AbortSignal): Promise<CuaAppState> { return this.read(appId, "select", signal); }
  observe(appId: string, signal?: AbortSignal): Promise<CuaAppState> { return this.read(appId, "observe", signal); }

  private async read(appId: string, operation: "select" | "observe", signal?: AbortSignal): Promise<CuaAppState> {
    if (signal?.aborted) return { ok: false, error: "桌面操作已取消" };
    if (!validAppId(appId)) return { ok: false, error: "应用标识不合法" };
    this.snapshots.delete(appId);
    try {
      const raw = record(await this.execute({ operation, appId }, signal));
      if (signal?.aborted) return { ok: false, error: "桌面操作已取消" };
      const app = application(raw?.app);
      if (!raw?.ok || !app || !Array.isArray(raw.elements)) return { ok: false, error: nativeError(raw) };
      if (app.id !== appId && !(operation === "select" && appId.startsWith("/"))) return { ok: false, error: "原生后端返回的应用与目标不一致" };
      const nodes = new Map<number, PrivateElement>();
      for (const value of raw.elements.slice(0, 400)) {
        const node = record(value);
        if (!node || !Number.isInteger(node.id) || typeof node.id !== "number" || node.id < 0 || typeof node.role !== "string" || typeof node.label !== "string" || !Array.isArray(node.actions)) return { ok: false, error: "原生控件数据格式不合法" };
        if (!Array.isArray(node.path) || node.path.length > 24 || !node.path.every(index => Number.isInteger(index) && typeof index === "number" && index >= 0 && index < 10000) || typeof node.fingerprint !== "string") return { ok: false, error: "原生控件定位数据不合法" };
        nodes.set(node.id, { id: node.id, role: node.role.slice(0, 128), label: node.label.slice(0, 1200), actions: node.actions.filter((action): action is string => typeof action === "string"),
          ...(typeof node.value === "string" ? { value: node.value.slice(0, 1200) } : {}), ...(typeof node.editable === "boolean" ? { editable: node.editable } : {}),
          ...(bounds(node.bounds) ? { bounds: bounds(node.bounds) } : {}), path: node.path, fingerprint: node.fingerprint });
      }
      const rect = bounds(raw.bounds);
      const capabilities = record(raw.capabilities);
      const state: CuaAppState = { ok: true, app, snapshotId: randomUUID(), text: typeof raw.text === "string" ? raw.text.slice(0, 120000) : "",
        elements: [...nodes.values()].map(({ path: _path, fingerprint: _fingerprint, ...node }) => node),
        capabilities: { semantic: capabilities?.semantic === true, background: capabilities?.background === true },
        ...(rect && typeof raw.windowId === "string" ? { window: { id: raw.windowId, title: typeof raw.title === "string" ? raw.title.slice(0, 1200) : app.name, bounds: rect } } : {}),
      };
      this.snapshots.set(app.id, { state, nodes, expiresAt: Date.now() + 60_000 });
      if (this.snapshots.size > 32) this.snapshots.delete(this.snapshots.keys().next().value ?? "");
      return state;
    } catch (error) { return { ok: false, error: signal?.aborted ? "桌面操作已取消" : error instanceof Error ? error.message : "无法读取应用状态" }; }
  }

  async act(appId: string, action: CuaAppAction, signal?: AbortSignal): Promise<CuaAppState> {
    if (signal?.aborted) return { ok: false, error: "桌面操作已取消" };
    if (!action || typeof action !== "object") return { ok: false, error: "桌面操作参数不合法" };
    const snapshot = this.snapshots.get(appId);
    if (!snapshot || snapshot.state.snapshotId !== action.snapshotId || snapshot.expiresAt < Date.now()) return { ok: false, error: "应用状态已失效，请先重新观察目标应用" };
    const request: NativeCuaRequest = { operation: "act", appId, windowId: snapshot.state.window?.id, expectedPid: snapshot.state.app?.pid,
      expectedWindow: snapshot.state.window ? { title: snapshot.state.window.title, bounds: snapshot.state.window.bounds } : undefined,
      action: { ...action } };
    if (!["click", "move", "type", "key", "scroll", "drag"].includes(action.type)) return { ok: false, error: "不支持的桌面操作" };
    if (action.elementId !== undefined) {
      if (!Number.isInteger(action.elementId)) return { ok: false, error: "控件编号不合法" };
      const node = snapshot.nodes.get(action.elementId);
      if (!node) return { ok: false, error: "控件编号已失效，请重新观察目标应用" };
      request.elementPath = node.path; request.fingerprint = node.fingerprint;
      if (action.type === "click") {
        if (action.clickCount === 2 || action.button === "middle") return { ok: false, error: "该鼠标操作需要窗口坐标，不能使用控件编号" };
        request.action = { ...action, type: "press", ...(action.button === "right" ? { action: "AXShowMenu" } : {}) };
      }
      else if (action.type === "type") request.action = { ...action, type: "setValue" };
      else return { ok: false, error: "该操作需要窗口坐标，不能使用控件编号" };
    }
    if (action.elementId === undefined && !snapshot.state.window) return { ok: false, error: "目标应用没有可操作窗口，请重新观察或使用语义控件编号" };
    if (["click", "move", "scroll", "drag"].includes(action.type) && action.elementId === undefined) {
      const frame = snapshot.state.window?.bounds;
      const point = (x: unknown, y: unknown) => frame && typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y) && x >= 0 && y >= 0 && x < frame.width && y < frame.height;
      if (!point(action.x, action.y) || (action.type === "drag" && !point(action.toX, action.toY))) return { ok: false, error: "坐标必须位于最近观察的目标窗口内" };
    }
    if (action.type === "type" && (typeof action.text !== "string" || action.text.length > 16000 || action.text.includes("\0"))) return { ok: false, error: "输入文字不合法或超过 16000 字符" };
    if (action.type === "key") {
      const combo = typeof action.key === "string" ? parseKeyCombo(action.key) : null;
      if (!combo || MAC_KEY_CODES[combo.key] === undefined) return { ok: false, error: "不支持的按键" };
      request.keyCode = MAC_KEY_CODES[combo.key]; request.modifiers = combo.modifiers;
    }
    if (action.type === "scroll") {
      if (!Number.isFinite(action.amount ?? 300) || (action.amount ?? 300) <= 0 || (action.amount ?? 300) > 3000 || !["up", "down", "left", "right"].includes(action.direction ?? "down")) return { ok: false, error: "滚动参数不合法" };
      request.action = { ...action, delta: (action.direction === "up" || action.direction === "left" ? 1 : -1) * (action.amount ?? 300), horizontal: action.direction === "left" || action.direction === "right" };
    }
    if (action.button && !["left", "right", "middle"].includes(action.button)) return { ok: false, error: "鼠标按键不合法" };
    if (action.clickCount !== undefined && action.clickCount !== 1 && action.clickCount !== 2) return { ok: false, error: "点击次数不合法" };
    this.snapshots.delete(appId);
    try {
      const result = record(await this.execute(request, signal));
      if (result?.ok !== true) return { ok: false, error: nativeError(result) };
      return await this.observe(appId, signal);
    } catch (error) { return { ok: false, error: signal?.aborted ? "桌面操作已取消" : error instanceof Error ? error.message : "应用操作失败" }; }
  }
}

let compiling: Promise<string> | undefined;
async function macHelper(signal?: AbortSignal): Promise<string> {
  const paths = swiftToolPaths(defaultSwiftCacheRoot(), "vela-cua-app", CUA_NATIVE_MACOS_SOURCE);
  try { await access(paths.bin); return paths.bin; } catch { /* Compile atomically below. */ }
  if (compiling) return compiling;
  const pending = (async () => {
    await mkdir(dirname(paths.src), { recursive: true }); await mkdir(dirname(paths.bin), { recursive: true });
    await writeFile(paths.src, CUA_NATIVE_MACOS_SOURCE, "utf8");
    const temporary = `${paths.bin}.${randomUUID()}.tmp`;
    try {
      await exec("swiftc", ["-o", temporary, paths.src], { signal, timeout: 20_000, maxBuffer: 2 * 1024 * 1024 });
      await rename(temporary, paths.bin); return paths.bin;
    } finally { await rm(temporary, { force: true }).catch(() => undefined); }
  })();
  compiling = pending;
  try { return await pending; } finally { if (compiling === pending) compiling = undefined; }
}
async function executeNative(request: NativeCuaRequest, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  if (process.platform !== "darwin") return executePortableCua(request, signal);
  const binary = await macHelper(signal);
  signal?.throwIfAborted();
  // Keep typed text, control values and window titles out of process arguments and error messages.
  const pending = exec(binary, [], { signal, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
  pending.child.stdin?.on("error", () => { /* exec reports helper failure or cancellation */ });
  pending.child.stdin?.end(JSON.stringify(request));
  const { stdout } = await pending;
  return JSON.parse(stdout);
}
