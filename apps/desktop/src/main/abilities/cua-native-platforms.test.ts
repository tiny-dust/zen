import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CUA_NATIVE_MACOS_SOURCE } from "./cua-native-macos";
import { X11_INPUT } from "./cua-x11";
import type { NativeCuaRequest } from "./cua-native";

const run = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({
  execFile: Object.assign(() => undefined, { [Symbol.for("nodejs.util.promisify.custom")]: run }),
}));
import { CUA_NATIVE_WINDOWS_SOURCE, executePortableCua } from "./cua-native-platforms";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
function usePlatform(value: string) { Object.defineProperty(process, "platform", { ...platform, value }); }
function callAt(index: number) { const call = run.mock.calls[index]; if (!call) throw new Error(`Missing native call ${index}`); return call; }
const drag: NativeCuaRequest = { operation: "act", appId: "x11:42", expectedPid: 17, action: { type: "drag", x: 1, y: 2, toX: 10, toY: 20 } };
function linuxFixture(_command: string, args: string[]) {
  const output: Record<string, string> = { getwindowname: "测试窗口", getwindowpid: "17", getwindowgeometry: "WINDOW=42\nX=10\nY=20\nWIDTH=800\nHEIGHT=600", getactivewindow: "42" };
  return Promise.resolve({ stdout: output[args[0] ?? ""] ?? "", stderr: "" });
}

beforeEach(() => { run.mockReset(); vi.stubEnv("DISPLAY", ":1"); vi.stubEnv("WAYLAND_DISPLAY", ""); vi.stubEnv("XDG_SESSION_TYPE", "x11"); });
afterEach(() => { Object.defineProperty(process, "platform", platform); vi.unstubAllEnvs(); });

describe("portable computer use targeting and interruption", () => {
  it("keeps Windows user text in a JSON payload and decodes UTF-8 window names", async () => {
    usePlatform("win32");
    run.mockResolvedValue({ stdout: '\uFEFF{"ok":true,"title":"中文窗口"}', stderr: "" });
    const text = '中文😀 $(Get-Process); "quoted"';
    expect(await executePortableCua({ operation: "act", appId: "win:17:42", action: { type: "type", text } })).toMatchObject({ title: "中文窗口" });
    const [, args, options] = callAt(0);
    expect(Buffer.from(args.at(-1), "base64").toString("utf16le")).toBe(CUA_NATIVE_WINDOWS_SOURCE);
    expect(CUA_NATIVE_WINDOWS_SOURCE).not.toContain(text);
    expect(JSON.parse(options.env.VELA_CUA_NATIVE_REQUEST).action.text).toBe(text);
  });

  it("uses only process or window directed input, even for cancellation", () => {
    expect(CUA_NATIVE_MACOS_SOURCE).toContain("postToPid(");
    expect(CUA_NATIVE_MACOS_SOURCE).not.toMatch(/post\(tap:|\.activate\(|kAXRaiseAction|WarpMouse/);
    expect(CUA_NATIVE_WINDOWS_SOURCE).toContain("PostMessageW");
    expect(CUA_NATIVE_WINDOWS_SOURCE).not.toMatch(/SetForegroundWindow|SetPhysicalCursorPos|SendInput|mouse_event|SetCursorPos/);
    expect(X11_INPUT).toContain("XSendEvent");
    expect(X11_INPUT).not.toMatch(/XTestFake|XWarpPointer|XSetInputFocus/);
  });

  it.each(["click", "drag", "move", "scroll", "type", "key"])("never sends global cleanup after cancelled Windows %s", async type => {
    usePlatform("win32");
    run.mockRejectedValueOnce(new Error("aborted"));
    await expect(executePortableCua({ ...drag, appId: "win:17:42", action: { type, key: "enter" } })).rejects.toThrow("aborted");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each(["click", "drag", "move", "scroll", "type", "key"])("targets the observed X11 window for %s", async type => {
    usePlatform("linux");
    run.mockImplementation((command, args) => command === "python3" ? { stdout: '{"ok":true}' } : linuxFixture(command,args));
    expect(await executePortableCua({ ...drag, action: { type, key: "enter" } })).toMatchObject({ ok: true });
    expect(run.mock.calls.filter(([cmd]) => cmd === "xdotool").map(([,args]) => args[0])).toEqual(["getwindowname","getwindowpid","getwindowgeometry"]);
    const [cmd, args, opts] = callAt(3);
    expect(cmd).toBe("python3");
    expect(args.at(-1)).toBe(X11_INPUT);
    expect(JSON.parse(opts.env.VELA_CUA_NATIVE_REQUEST)).toMatchObject({ expectedPid: 17, windowId: "42", action: { type } });
  });

  it("rejects recycled or moved X11 windows before delivery", async () => {
    usePlatform("linux"); run.mockImplementation(linuxFixture);
    expect(await executePortableCua({ ...drag, expectedPid: 18 })).toMatchObject({ ok: false });
    expect(await executePortableCua({ ...drag, expectedWindow: { title: "测试窗口", bounds: { x: 10, y: 20, width: 790, height: 600 } } })).toMatchObject({ ok: false });
    expect(run.mock.calls.every(([cmd]) => cmd === "xdotool")).toBe(true);
  });

  it("does not advertise X11 support when libX11 is absent", async () => {
    usePlatform("linux");
    run.mockImplementation((command, args) => command === "python3"
      ? { stdout: '{"ok":false,"error":"缺少 libX11"}' } : linuxFixture(command,args));
    expect(await executePortableCua({ operation: "probe" })).toEqual({ ok: false, error: "缺少 libX11" });
  });

  it("reports Wayland limitations without attempting global input", async () => {
    usePlatform("linux"); vi.stubEnv("XDG_SESSION_TYPE", "wayland");
    expect(await executePortableCua(drag)).toMatchObject({ ok: false, error: expect.stringContaining("Wayland") });
    expect(run).not.toHaveBeenCalled();
  });
});
