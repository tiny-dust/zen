import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { desktopCapturer, screen, systemPreferences } from "electron";

import type {
  AbilityProbe,
  CuaActionResult,
  CuaAgentBridge,
  CuaMouseButton,
  CuaScreenSize,
  CuaScreenshotResult,
  ComputerUseProbe,
  ComputerUseState,
  CuaAppState,
  CuaAppAction,
} from "@vela/shared";
import { ComputerUseController } from "../computer-use-control";
import type { ComputerUseOwner } from "../computer-use-control";
import { NativeCuaBackend } from "./cua-native";

import {
  buildAppleScriptKeyScript,
  buildAppleScriptTypeScript,
  buildSendKeysSequence,
  buildXdotoolKeyArg,
  buildXdotoolMouseArgs,
  buildXdotoolTypeArgs,
  escapeSendKeysText,
  resolveCuaBackend,
  type ToolAvailability,
} from "./commands";
import { checkTools, ps1ScriptPath } from "./tool-probe";
import { defaultSwiftCacheRoot, ensureSwiftTool } from "./swift-tools";

const execFileAsync = promisify(execFile);

/**
 * CUA 桌面自动化（第一版 = agent 工具，见 cua-ipc 注册与 agent-runner 桥接）。三平台：
 * - macOS：鼠标用 Swift 小工具（CoreGraphics CGEvent；osascript 无法直接移动光标），
 *   键盘用 osascript System Events（keystroke / key code），均需辅助功能权限；
 * - Windows：静态 ps1（user32 mouse_event + SendKeys SendWait），坐标/序列走参数；
 * - Linux：xdotool（不存在则不可用）。
 * 全部 execFile 数组参数。总开关：~/.zen/config.json 的 agent settings cuaEnabled（默认 off）。
 */

const CUA_SWIFT_SOURCE = `import ApplicationServices
import CoreGraphics

let args = CommandLine.arguments
guard args.count >= 2 else {
    FileHandle.standardError.write("usage: zen-cua <move|click|dblclick|rightclick|middleclick> [x] [y]\\n".data(using: .utf8)!)
    exit(64)
}

// 辅助功能权限预检（合成鼠标事件需要；提示用户到系统设置开启）
let axOptions = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: false] as CFDictionary
if !AXIsProcessTrustedWithOptions(axOptions) {
    FileHandle.standardError.write("需要在系统设置中为 Vela 开启辅助功能权限\\n".data(using: .utf8)!)
    exit(2)
}

let command = args[1]
func coord(_ index: Int) -> Double? {
    if args.count > index, let value = Double(args[index]) {
        return value
    }
    return nil
}
var point = CGPoint(x: coord(2) ?? -1, y: coord(3) ?? -1)
if point.x < 0 || point.y < 0 {
    point = CGEvent(source: nil)?.location ?? .zero
}

func post(_ type: CGEventType, button: CGMouseButton, click: Int64 = 1) -> Void {
    if let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) {
        if click > 1 {
            event.setIntegerValueField(.mouseEventClickState, value: click)
        }
        event.post(tap: CGEventTapLocation.cghidEventTap)
    }
}

switch command {
case "probe":
    break
case "move":
    post(.mouseMoved, button: .left)
case "click":
    post(.leftMouseDown, button: .left)
    post(.leftMouseUp, button: .left)
case "dblclick":
    post(.leftMouseDown, button: .left, click: 2)
    post(.leftMouseUp, button: .left, click: 2)
case "rightclick":
    post(.rightMouseDown, button: .right)
    post(.rightMouseUp, button: .right)
case "middleclick":
    post(.otherMouseDown, button: .center)
    post(.otherMouseUp, button: .center)
default:
    FileHandle.standardError.write("unknown action\\n".data(using: .utf8)!)
    exit(64)
}
exit(0)
`;

// Windows 桌面自动化脚本（导出供 scripts-static.test.ts 静态校验；运行时落盘为 zen-cua.ps1）
export const CUA_PS1 = `param([string]$Action, [int]$X = -1, [int]$Y = -1, [string]$Seq = "")
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
if ($Action -in @("move", "click", "dblclick", "rightclick", "middleclick")) {
  Add-Type -MemberDefinition '[DllImport("user32.dll", SetLastError = true)] public static extern bool SetPhysicalCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);' -Name Native -Namespace ZenCua
  if ($X -ge 0 -and $Y -ge 0) {
    if (-not [ZenCua.Native]::SetPhysicalCursorPos($X, $Y)) { throw "无法移动鼠标，请确认当前桌面可交互后重试" }
  }
  if ($Action -ne "move") {
    $down = 2; $up = 4
    if ($Action -eq "rightclick") { $down = 8; $up = 16 }
    if ($Action -eq "middleclick") { $down = 32; $up = 64 }
    [ZenCua.Native]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
    [ZenCua.Native]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
    if ($Action -eq "dblclick") {
      [ZenCua.Native]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
      [ZenCua.Native]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
    }
  }
  exit 0
}
if ($Action -eq "type" -or $Action -eq "key") {
  [System.Windows.Forms.SendKeys]::SendWait($Seq)
  exit 0
}
exit 64
`;

const CUA_MOUSE_ACTIONS: Record<CuaMouseButton, string> = {
  left: "click",
  right: "rightclick",
  middle: "middleclick",
};

async function ensureCuaPs1(): Promise<string> {
  const script = ps1ScriptPath("zen-cua");
  await mkdir(join(script, ".."), { recursive: true });
  await writeFile(script, CUA_PS1, "utf8");
  return script;
}

export class CuaService implements CuaAgentBridge {
  private backend = new NativeCuaBackend();
  private control = new ComputerUseController({ backend: this.backend, capture: (state, signal) => this.captureWindow(state, signal) });

  state(): ComputerUseState { return this.control.state(); }
  subscribe(listener: (state: ComputerUseState) => void): () => void { return this.control.subscribe(listener); }
  setEnabled(enabled: boolean): void { this.control.setEnabled(enabled); }
  stop(id?: string): Promise<CuaActionResult> { return this.control.stop(id); }
  dispose(): void { this.control.dispose(); }

  async probe(): Promise<ComputerUseProbe> {
    const mac = process.platform === "darwin";
    const accessibility = mac ? (systemPreferences.isTrustedAccessibilityClient(false) ? "granted" : "denied") : "not-required";
    const screenRecording = mac ? (systemPreferences.getMediaAccessStatus("screen") === "granted" ? "granted" : "denied") : "not-required";
    if (mac) {
      const tools = await checkTools(["swiftc"]);
      const reason = accessibility !== "granted" ? "请在系统设置中允许 Vela 使用辅助功能"
        : screenRecording !== "granted" ? "请在系统设置中允许 Vela 录制屏幕，再重启 Vela"
        : !tools["swiftc"] ? "请安装 Xcode 命令行工具以启用应用控件读取" : undefined;
      if (reason) return { supported: false, backend: "macOS Accessibility", accessibility, screenRecording, reason, capabilities: { semantic: true, background: true } };
      return { ...await this.backend.probe(), accessibility, screenRecording, capabilities: { semantic: true, background: true } };
    }
    return { ...await this.status(), accessibility, screenRecording, capabilities: { semantic: false, background: false } };
  }

  private async captureWindow(state: CuaAppState, signal: AbortSignal): Promise<CuaAppState> {
    if (!state.ok || !state.window || signal.aborted) return state;
    if (process.platform === "darwin" && systemPreferences.getMediaAccessStatus("screen") !== "granted")
      return { ...state, screenshotError: "屏幕录制未授权，当前只有控件树；不能声称已经看到窗口截图" };
    const width = Math.max(1, Math.round(state.window.bounds.width));
    const height = Math.max(1, Math.round(state.window.bounds.height));
    try {
      const sources = await desktopCapturer.getSources({ types: ["window"], thumbnailSize: { width, height } });
      if (signal.aborted) return { ok: false, error: "桌面截图已取消" };
      const source = sources.find(item => item.id.split(":")[1] === state.window?.id);
      if (!source || source.thumbnail.isEmpty()) return { ...state, screenshotError: "目标窗口截图不可用，请确认窗口未最小化后重新观察" };
      const image = source.thumbnail.resize({ width, height });
      const dir = join(defaultSwiftCacheRoot(), "screenshots");
      await mkdir(dir, { recursive: true });
      const path = join(dir, `cua-window-${randomUUID()}.png`);
      await writeFile(path, image.toPNG(), { signal });
      return { ...state, path, width, height };
    } catch {
      return { ...state, screenshotError: "目标应用截图失败，请检查屏幕录制权限并重新观察" };
    }
  }
  async status(): Promise<AbilityProbe> {
    if (process.platform === "darwin" && !systemPreferences.isTrustedAccessibilityClient(false)) {
      return { supported: false, reason: "请在系统设置 → 隐私与安全性 → 辅助功能中允许 Vela，然后重试" };
    }
    // Linux 的 xdotool 仅能控制 X11；XWayland 不能代表整个 Wayland 桌面可控。
    if (process.platform === "linux") {
      if (process.env.XDG_SESSION_TYPE === "wayland" || process.env.WAYLAND_DISPLAY) {
        return { supported: false, reason: "Wayland 不支持当前 xdotool 桌面控制，请切换到 X11 会话后重试" };
      }
      if (!process.env.DISPLAY) {
        return { supported: false, reason: "未连接 X11 显示会话（DISPLAY），请在桌面会话内启动 Vela" };
      }
    }
    const names = process.platform === "darwin" ? ["swiftc", "osascript"]
      : process.platform === "win32" ? ["powershell"] : ["xdotool"];
    const tools = await checkTools(names);
    const availability: ToolAvailability = { ...tools, swift: tools["swiftc"] === true };
    const probe = resolveCuaBackend(process.platform, availability);
    if (!probe.supported) return probe;
    if (process.platform === "darwin") {
      if (!tools["osascript"]) return { supported: false, reason: "未找到 macOS osascript 键盘控制工具" };
      const bin = await ensureSwiftTool("zen-cua", CUA_SWIFT_SOURCE);
      if (!bin) return { supported: false, reason: "鼠标控制组件编译失败，请检查 Xcode 命令行工具后重启 Vela 重试" };
      // 只检查辅助工具自身的 TCC 权限，不发送鼠标或键盘事件。
      const result = await run(bin, ["probe"]);
      if (!result.ok) return { supported: false, reason: result.error };
    }
    return probe;
  }

  async screenshot(): Promise<CuaScreenshotResult> {
    try {
      if (process.platform === "darwin" && systemPreferences.getMediaAccessStatus("screen") !== "granted") {
        return { ok: false, error: "请在系统设置 → 隐私与安全性 → 屏幕录制中允许 Vela，再重启应用后重试截图" };
      }
      const display = screen.getPrimaryDisplay();
      const { width, height } = display.size;
      const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width, height } });
      const source = sources.find((item) => item.display_id === String(display.id)) ?? (sources.length === 1 ? sources[0] : undefined);
      if (!source || source.thumbnail.isEmpty()) return { ok: false, error: "无法捕获主显示器，请检查屏幕共享权限和桌面会话后重试" };
      const image = source.thumbnail.resize({ width, height });
      const dir = join(defaultSwiftCacheRoot(), "screenshots");
      await mkdir(dir, { recursive: true });
      const path = join(dir, `cua-${randomUUID()}.png`);
      await writeFile(path, image.toPNG());
      return { ok: true, path, width, height };
    } catch {
      return { ok: false, error: "桌面截图失败，请检查屏幕录制/共享授权及显示会话后重试" };
    }
  }

  async screenSize(): Promise<CuaScreenSize> {
    try {
      const size = screen.getPrimaryDisplay().size;
      return { ok: true, width: size.width, height: size.height };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "无法读取屏幕尺寸" };
    }
  }

  async mouseMove(x: number, y: number): Promise<CuaActionResult> {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { ok: false, error: "坐标不合法" };
    }
    const probe = await this.status();
    if (!probe.supported) return { ok: false, error: probe.reason };
    if (process.platform === "darwin") {
      const bin = await ensureSwiftTool("zen-cua", CUA_SWIFT_SOURCE);
      if (!bin) {
        return { ok: false, error: "Swift 鼠标工具编译失败" };
      }
      return run(bin, ["move", String(Math.round(x)), String(Math.round(y))]);
    }
    if (process.platform === "win32") {
      const script = await ensureCuaPs1();
      const point = physicalPoint(x, y);
      return run("powershell.exe", ps1MouseArgs(script, "move", point.x, point.y));
    }
    const point = physicalPoint(x, y);
    return run("xdotool", buildXdotoolMouseArgs("move", point.x, point.y));
  }

  async mouseClick(button?: CuaMouseButton, x?: number, y?: number): Promise<CuaActionResult> {
    if ((x == null) !== (y == null) || (x != null && (!Number.isFinite(x) || !Number.isFinite(y)))) {
      return { ok: false, error: "点击坐标需同时提供有效的 x 和 y" };
    }
    const action = CUA_MOUSE_ACTIONS[button ?? "left"];
    if (!action) return { ok: false, error: "鼠标按键不合法" };
    const probe = await this.status();
    if (!probe.supported) return { ok: false, error: probe.reason };
    if (process.platform === "darwin") {
      const bin = await ensureSwiftTool("zen-cua", CUA_SWIFT_SOURCE);
      if (!bin) {
        return { ok: false, error: "Swift 鼠标工具编译失败" };
      }
      const args =
        x != null && y != null
          ? [action, String(Math.round(x)), String(Math.round(y))]
          : [action];
      return run(bin, args);
    }
    if (process.platform === "win32") {
      const script = await ensureCuaPs1();
      // x/y 缺省用 -1 哨兵：ps1 内跳过 SetCursorPos，在当前位置点击
      const point = x != null && y != null ? physicalPoint(x, y) : { x: -1, y: -1 };
      return run("powershell.exe", ps1MouseArgs(script, action, point.x, point.y));
    }
    if (x != null && y != null) {
      const point = physicalPoint(x, y);
      return run("xdotool", buildXdotoolMouseArgs("click", point.x, point.y, button ?? "left"));
    }
    const buttonNumber = button === "right" ? 3 : button === "middle" ? 2 : 1;
    return run("xdotool", ["click", String(buttonNumber)]);
  }

  async keyboardType(text: string): Promise<CuaActionResult> {
    const input = text ?? "";
    if (!input) {
      return { ok: false, error: "没有可输入的文本" };
    }
    const probe = await this.status();
    if (!probe.supported) return { ok: false, error: probe.reason };
    if (process.platform === "darwin") {
      return run("osascript", ["-e", buildAppleScriptTypeScript(input)]);
    }
    if (process.platform === "win32") {
      const script = await ensureCuaPs1();
      return run("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script,
        "-Action",
        "type",
        "-Seq",
        escapeSendKeysText(input),
      ]);
    }
    return run("xdotool", buildXdotoolTypeArgs(input));
  }

  async keyboardKey(key: string): Promise<CuaActionResult> {
    const probe = await this.status();
    if (!probe.supported) return { ok: false, error: probe.reason };
    if (process.platform === "darwin") {
      const built = buildAppleScriptKeyScript(key);
      if ("error" in built) {
        return { ok: false, error: built.error };
      }
      return run("osascript", ["-e", built.script]);
    }
    if (process.platform === "win32") {
      const built = buildSendKeysSequence(key);
      if ("error" in built) {
        return { ok: false, error: built.error };
      }
      const script = await ensureCuaPs1();
      return run("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script,
        "-Action",
        "key",
        "-Seq",
        built.sequence,
      ]);
    }
    const built = buildXdotoolKeyArg(key);
    if ("error" in built) {
      return { ok: false, error: built.error };
    }
    return run("xdotool", ["key", built.arg]);
  }

  /** agent-core 桥接入口（runAgentRequest 注入；cuaEnabled 总开关控制） */
  bridge(owner?: ComputerUseOwner): CuaAgentBridge {
    if (owner) {
      const scope = this.control.createScope(owner);
      const action = (input: Omit<CuaAppAction, "snapshotId">): Promise<CuaActionResult> => {
        const current = scope.current();
        if (!current?.snapshotId) return Promise.resolve({ ok: false, error: "请先使用 cuaSelectApp 选择并观察目标应用" });
        return scope.act({ ...input, snapshotId: current.snapshotId });
      };
      return {
        beginRun: scope.beginRun, endRun: scope.endRun,
        listApps: scope.listApps, selectApp: scope.selectApp, observe: scope.observe, act: scope.act, stop: scope.stop,
        status: () => this.probe(),
        screenshot: scope.observe,
        screenSize: async () => {
          const window = scope.current()?.window;
          return window ? { ok: true, width: window.bounds.width, height: window.bounds.height } : this.screenSize();
        },
        mouseMove: (x, y) => action({ type: "move", x, y }),
        mouseClick: (button, x, y) => {
          const window = scope.current()?.window;
          if (x == null && y == null && window) {
            const cursor = screen.getCursorScreenPoint(); x = cursor.x - window.bounds.x; y = cursor.y - window.bounds.y;
          }
          return action({ type: "click", button, x, y });
        },
        keyboardType: text => action({ type: "type", text }),
        keyboardKey: key => action({ type: "key", key }),
      };
    }
    // IPC broker 仅传递显式可枚举的方法名；包装器同时保留服务实例的 this。
    return {
      status: () => this.status(),
      screenSize: () => this.screenSize(),
      screenshot: () => this.screenshot(),
      mouseMove: (x, y) => this.mouseMove(x, y),
      mouseClick: (button, x, y) => this.mouseClick(button, x, y),
      keyboardType: (text) => this.keyboardType(text),
      keyboardKey: (key) => this.keyboardKey(key),
    };
  }
}

/** Windows / Linux 原生后端使用物理像素；截图与公开工具统一使用 DIP。 */
function physicalPoint(x: number, y: number): { x: number; y: number } {
  return screen.dipToScreenPoint({ x: Math.round(x), y: Math.round(y) });
}

function ps1MouseArgs(script: string, action: string, x: number, y: number): string[] {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    script,
    "-Action",
    action,
    "-X",
    String(Math.round(x)),
    "-Y",
    String(Math.round(y)),
  ];
}

async function run(command: string, args: string[]): Promise<CuaActionResult> {
  try {
    await execFileAsync(command, args, { timeout: 30_000 });
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error && "stderr" in error && typeof error.stderr === "string" && error.stderr.trim()
        ? error.stderr.trim()
        : "桌面操作执行失败，请检查系统权限和桌面会话后重试",
    };
  }
}

let singleton: CuaService | null = null;

export function getCuaService(): CuaService {
  if (!singleton) {
    singleton = new CuaService();
  }
  return singleton;
}

export function shutdownCuaService(): void {
  singleton?.dispose();
  singleton = null;
}
