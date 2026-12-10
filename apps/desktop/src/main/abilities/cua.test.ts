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
import { CuaService } from "./cua";

beforeEach(async () => {
  state.cacheRoot = await mkdtemp(join(tmpdir(), "zen-cua-test-"));
  state.trusted = false;
  state.execLog.length = 0;
  state.captureStatus = "granted";
  state.capture.mockReset();
  state.compile.mockReset().mockResolvedValue("/tmp/test-cua");
});
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await rm(state.cacheRoot, { recursive: true, force: true }); });

describe("CUA 实际可用状态", () => {
  it("跨进程桥公开可枚举且绑定实例的方法", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const service = new CuaService();
    const methods = Object.fromEntries(Object.entries(service.bridge()));
    expect(typeof methods.screenshot).toBe("function");
    expect(typeof methods.mouseMove).toBe("function");
    expect(await methods.mouseMove(100, 50)).toEqual({ ok: true });
  });
  it("Windows 鼠标坐标把截图 DIP 转成显示器实际像素", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const result = await new CuaService().mouseMove(300, 200);
    expect(result.ok).toBe(true);
    expect(state.execLog[0]).toEqual(expect.arrayContaining(["-X", "600", "-Y", "400"]));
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
    state.compile.mockResolvedValue(null);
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
});
