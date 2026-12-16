import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  cacheRoot: "",
  execLog: [] as string[][],
  trusted: false,
  tools: { swiftc: true, osascript: true, powershell: true, xdotool: true },
  capture: vi.fn(),
  captureStatus: "granted",
  nativeApps: vi.fn(), nativeSelect: vi.fn(), nativeObserve: vi.fn(), nativeAct: vi.fn(), nativeProbe: vi.fn(),
  compile: vi.fn<(...args: unknown[]) => Promise<string | null>>(),
}));
vi.mock("electron", () => ({
  screen: { dipToScreenPoint: ({ x, y }: { x: number; y: number }) => ({ x: x * 2, y: y * 2 }), getPrimaryDisplay: () => ({ id: 1, size: { width: 1440, height: 900 } }) },
  systemPreferences: { isTrustedAccessibilityClient: () => state.trusted, getMediaAccessStatus: () => state.captureStatus },
  desktopCapturer: { getSources: state.capture },
}));
vi.mock("./tool-probe", () => ({ checkTools: async () => state.tools, ps1ScriptPath: (name: string) => `${state.cacheRoot}/${name}.ps1` }));
vi.mock("node:child_process", () => ({ execFile: (command: string, args: string[], _options: object, cb: (error: Error | null, stdout: string, stderr: string) => void) => { state.execLog.push([command, ...args]); cb(null, "", ""); } }));
vi.mock("./swift-tools", () => ({ ensureSwiftTool: state.compile, defaultSwiftCacheRoot: () => state.cacheRoot }));
vi.mock("./cua-native", () => ({ NativeCuaBackend: class {
  listApps = state.nativeApps; selectApp = state.nativeSelect; observe = state.nativeObserve; act = state.nativeAct; probe = state.nativeProbe;
} }));
import { CuaService } from "./cua";

beforeEach(async () => {
  state.cacheRoot = await mkdtemp(join(tmpdir(), "zen-cua-test-"));
  state.trusted = false;
  state.execLog.length = 0;
  state.captureStatus = "granted";
  state.capture.mockReset();
  state.compile.mockReset().mockResolvedValue("/tmp/test-cua");
  state.nativeApps.mockReset().mockResolvedValue({ ok: true, apps: [{ id: "app", name: "Editor" }] });
  state.nativeSelect.mockReset().mockResolvedValue({ ok: true, app: { id: "app", name: "Editor" }, snapshotId: "s1",
    text: "中文草稿", window: { id: "42", title: "Editor", bounds: { x: 10, y: 20, width: 600, height: 400 } } });
  state.nativeObserve.mockReset(); state.nativeAct.mockReset(); state.nativeProbe.mockReset().mockResolvedValue({ supported: true });
});
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await rm(state.cacheRoot, { recursive: true, force: true }); });

describe("CUA 实际可用状态", () => {
  it("跨进程桥公开可枚举且绑定实例的方法", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const service = new CuaService();
    const methods = Object.fromEntries(Object.entries(service.bridge()));
    expect(typeof methods.screenshot).toBe("function");
    expect(typeof methods.mouseMove).toBe("function");
    expect(await methods.mouseMove(100, 50)).toMatchObject({ ok: false });
  });
  it("未选择应用时任何平台都不能使用全局输入", async () => {
    const bridge = new CuaService().bridge();
    for (const result of await Promise.all([bridge.mouseMove(1,2),bridge.mouseClick(),bridge.keyboardKey("a"),bridge.keyboardType("a")])) {
      expect(result.ok).toBe(false);
    }
    expect(state.execLog).toEqual([]);
  });

  it("点击沿用会话虚拟指针，选择新窗口时清空，撤销后不能再读取预览", async () => {
    const service = new CuaService();
    const bridge = service.bridge({ sessionId: "chatA", runId: "run", title: "preview" });
    service.setEnabled(true); bridge.beginRun!();
    const image = { resize: () => ({ toJPEG: () => Buffer.from("thumb") }), toPNG: () => Buffer.from("photo") };
    state.capture.mockResolvedValue([{ id: "window:42:0", thumbnail: { isEmpty: () => false, resize: () => image } }]);
    const first = await bridge.selectApp!("app");
    expect((await bridge.mouseClick()).ok).toBe(false);
    state.nativeAct.mockResolvedValueOnce({ ...first, snapshotId: "s2" }).mockResolvedValueOnce({ ...first, snapshotId: "s3" });
    await bridge.mouseMove(18, 25);
    const lease = service.state().sessions[0]!;
    expect(lease.pointer).toEqual({ x: 18, y: 25, width: 600, height: 400 });
    expect(service.preview(lease.id, lease.previewId!)).toContain("data:image/jpeg");
    expect(service.preview("foreign", lease.previewId!)).toBeNull();
    await bridge.mouseClick();
    expect(state.nativeAct.mock.calls[1]?.[1]).toMatchObject({ x: 18, y: 25, type: "click", snapshotId: "s2" });
    expect(service.preview(lease.id, lease.previewId!)).toBeNull();
    await bridge.selectApp!("app");
    expect((await bridge.mouseClick()).ok).toBe(false);
    const last = service.state().sessions[0]!;
    bridge.endRun!();
    expect(service.preview(last.id, last.previewId!)).toBeNull();
  });
  it("主屏截图写入受控缓存，使用 DIP 尺寸消除 Retina 缩放差异", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const resize = vi.fn().mockReturnValue({ toPNG: () => Buffer.from("fixture-png") });
    state.capture.mockResolvedValue([{ display_id: "1", thumbnail: { isEmpty: () => false, resize } }]);
    const result = await new CuaService().screenshot();
    expect(result).toMatchObject({ ok: true, width: 1440, height: 900 });
    expect(resize).toHaveBeenCalledWith({ width: 1440, height: 900 });
    expect(result.path?.startsWith(join(state.cacheRoot, "screenshots"))).toBe(true);
    expect(await readFile(result.path ?? "", "utf8")).toBe("fixture-png");
  });
  it("截图权限不足时不抓屏，并给出屏幕录制授权指引", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    state.captureStatus = "denied";
    const service = new CuaService();
    const result = await service.screenshot();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("屏幕录制");
    expect(state.capture).not.toHaveBeenCalled();
  });
  it("没有桌面捕获源时不能报告成功", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    state.capture.mockResolvedValue([]);
    const result = await new CuaService().screenshot();
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });
  it("macOS 缺辅助功能权限时报告可恢复错误", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const result = await new CuaService().status();
    expect(result.supported).toBe(false);
    expect(result.reason).toContain("辅助功能");
  });
  it("swiftc 存在但编译失败时不能报告可用", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    state.trusted = true;
    state.nativeProbe.mockResolvedValue({ supported: false, reason: "编译失败" });
    const result = await new CuaService().status();
    expect(result.supported).toBe(false);
    expect(result.reason).toContain("编译");
  });
  it("Wayland 不把 xdotool 误报为整个桌面可控", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.stubEnv("XDG_SESSION_TYPE", "wayland");
    vi.stubEnv("DISPLAY", ":0");
    const result = await new CuaService().status();
    expect(result.supported).toBe(false);
    expect(result.reason).toContain("Wayland");
  });
  it("点击只传一个坐标时返回错误，不能在当前位置误点", async () => {
    const result = await new CuaService().mouseClick("left", 10);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("坐标");
  });

  it("应用控制仅捕获指定窗口，并保持窗口内 DIP 坐标", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const resize = vi.fn().mockReturnValue({ toPNG: () => Buffer.from("editor-png") });
    const unrelated = vi.fn();
    state.capture.mockResolvedValue([
      { id: "window:123:0", thumbnail: { isEmpty: () => false, resize: unrelated } },
      { id: "window:42:0", thumbnail: { isEmpty: () => false, resize } },
    ]);
    const service = new CuaService(); service.setEnabled(true);
    const bridge = service.bridge({ sessionId: "A", runId: "run", title: "编辑中文" });
    bridge.beginRun!();
    const result = await bridge.selectApp!("app");
    expect(result).toMatchObject({ ok: true, text: "中文草稿", width: 600, height: 400 });
    expect(await readFile(result.path!, "utf8")).toBe("editor-png");
    expect(resize).toHaveBeenCalledWith({ width: 600, height: 400 });
    expect(unrelated).not.toHaveBeenCalled();
    bridge.endRun!(); expect(service.state().sessions).toEqual([]);
  });

  it("窗口缺失或录屏未授权时保留真实控件树，不回退到其他窗口", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    state.captureStatus = "denied";
    const service = new CuaService(); service.setEnabled(true);
    const bridge = service.bridge({ sessionId: "A", runId: "run", title: "Observe" }); bridge.beginRun!();
    const denied = await bridge.selectApp!("app");
    expect(denied).toMatchObject({ ok: true, text: "中文草稿", screenshotError: expect.stringContaining("未授权") });
    expect(denied.path).toBeUndefined(); expect(state.capture).not.toHaveBeenCalled();
    state.captureStatus = "granted";
    state.capture.mockResolvedValue([{ id: "window:999:0", thumbnail: { isEmpty: () => false } }]);
    const missing = await bridge.selectApp!("app");
    expect(missing.screenshotError).toContain("目标窗口"); expect(missing.path).toBeUndefined();
    service.dispose();
  });

  it("宿主已授权仍需检查原生helper自己的权限", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin"); state.trusted = true;
    state.nativeProbe.mockResolvedValue({ supported: false, reason: "桌面控制组件未获辅助功能权限" });
    expect(await new CuaService().probe()).toMatchObject({ supported: false, accessibility: "granted", reason: expect.stringContaining("组件") });
  });
});
