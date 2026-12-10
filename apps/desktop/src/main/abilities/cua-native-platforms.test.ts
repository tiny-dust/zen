import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

  it("releases a Windows drag using an independent budget after helper cancellation", async () => {
    usePlatform("win32");
    run.mockRejectedValueOnce(new Error("aborted")).mockResolvedValueOnce({ stdout: "", stderr: "" });
    await expect(executePortableCua({ ...drag, appId: "win:17:42" })).rejects.toThrow("aborted");
    expect(run).toHaveBeenCalledTimes(2);
    const [, args, options] = callAt(1);
    expect(options).toMatchObject({ timeout: 1500 });
    expect(options.signal).toBeUndefined();
    expect(Buffer.from(args.at(-1), "base64").toString("utf16le")).toContain("mouse_event(4");
  });

  it("releases a Linux drag even when cancellation interrupts the held button", async () => {
    usePlatform("linux");
    const controller = new AbortController();
    run.mockImplementation((command, args) => {
      if (args[0] === "mousedown") { controller.abort(); throw new Error("aborted"); }
      return linuxFixture(command, args);
    });
    await expect(executePortableCua(drag, controller.signal)).rejects.toThrow("aborted");
    const cleanup = run.mock.calls.find(([, args]) => args[0] === "mouseup");
    expect(cleanup?.[2]).toMatchObject({ timeout: 1500 });
    expect(cleanup?.[2].signal).toBeUndefined();
  });

  it.each([{ button: "left", up: 4 }, { button: "right", up: 16 }, { button: "middle", up: 64 }])("releases the Windows $button button if click helper is killed", async ({ button, up }) => {
    usePlatform("win32");
    const controller = new AbortController();
    run.mockImplementationOnce(() => { controller.abort(); throw new Error("aborted during click"); }).mockResolvedValueOnce({ stdout: "", stderr: "" });
    await expect(executePortableCua({ operation: "act", appId: "win:17:42", action: { type: "click", button, clickCount: 2, x: 1, y: 2 } }, controller.signal)).rejects.toThrow("aborted during click");
    expect(run).toHaveBeenCalledTimes(2);
    const [, args, options] = callAt(1);
    expect(options).toMatchObject({ timeout: 1500 });
    expect(options.signal).toBeUndefined();
    expect(Buffer.from(args.at(-1), "base64").toString("utf16le")).toContain(`mouse_event(${up},`);
  });

  it.each([{ button: "left", number: "1" }, { button: "right", number: "3" }, { button: "middle", number: "2" }])("releases the Linux $button button if repeated click is cancelled", async ({ button, number }) => {
    usePlatform("linux");
    const controller = new AbortController();
    run.mockImplementation((command, args) => {
      if (args[0] === "click") { controller.abort(); throw new Error("aborted during click"); }
      return linuxFixture(command, args);
    });
    await expect(executePortableCua({ ...drag, action: { type: "click", button, clickCount: 2, x: 1, y: 2 } }, controller.signal)).rejects.toThrow("aborted during click");
    const cleanup = run.mock.calls.find(([, args]) => args[0] === "mouseup");
    expect(cleanup?.[1]).toEqual(["mouseup", number]);
    expect(cleanup?.[2]).toMatchObject({ timeout: 1500 });
    expect(cleanup?.[2].signal).toBeUndefined();
  });

  it("refuses a recycled X11 window before activation or injection", async () => {
    usePlatform("linux"); run.mockImplementation(linuxFixture);
    expect(await executePortableCua({ ...drag, expectedPid: 18 })).toMatchObject({ ok: false });
    expect(run.mock.calls.some(([, args]) => args[0] === "windowactivate")).toBe(false);
  });

  it("checks Linux focus between Unicode chunks and stops when the user switches windows", async () => {
    usePlatform("linux"); let typed = false;
    run.mockImplementation((command, args) => {
      if (args[0] === "type") typed = true;
      if (args[0] === "getactivewindow" && typed) return Promise.resolve({ stdout: "99", stderr: "" });
      return linuxFixture(command, args);
    });
    await expect(executePortableCua({ ...drag, action: { type: "type", text: "中文😀测试输入你好接着继续" } })).rejects.toThrow("前台");
    const calls = run.mock.calls.filter(([, args]) => args[0] === "type");
    expect(calls).toHaveLength(1);
    const first = calls[0]; if (!first) throw new Error("Expected a Unicode chunk");
    expect(Array.from(first[1].at(-1))).toHaveLength(8);
    expect(first[1].at(-1)).toContain("😀");
  });

  it("rejects changed window coordinates after X11 activation", async () => {
    usePlatform("linux"); let activated = false;
    run.mockImplementation((command, args) => {
      if (args[0] === "windowactivate") activated = true;
      if (args[0] === "getwindowgeometry" && activated) return Promise.resolve({ stdout: "X=10\nY=20\nWIDTH=700\nHEIGHT=600", stderr: "" });
      return linuxFixture(command, args);
    });
    expect(await executePortableCua(drag)).toMatchObject({ ok: false });
    expect(run.mock.calls.some(([, args]) => args[0] === "mousedown")).toBe(false);
  });

  it("reports Wayland limitations without attempting global input", async () => {
    usePlatform("linux"); vi.stubEnv("XDG_SESSION_TYPE", "wayland");
    expect(await executePortableCua(drag)).toMatchObject({ ok: false, error: expect.stringContaining("Wayland") });
    expect(run).not.toHaveBeenCalled();
  });
});
