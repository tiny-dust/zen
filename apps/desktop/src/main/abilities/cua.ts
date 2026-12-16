import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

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

import { checkTools } from "./tool-probe";
import { defaultSwiftCacheRoot } from "./swift-tools";

export class CuaService implements CuaAgentBridge {
  private previews = new WeakMap<CuaAppState, string>();
  preview(id: string, previewId: string): string | null {
    const state = this.control.previewState(id, previewId);
    return state ? this.previews.get(state) ?? null : null;
  }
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
    return { ...await this.status(), accessibility, screenRecording, capabilities: { semantic: false, background: true } };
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
      const captured = { ...state, path, width, height };
      try {
        const scale = Math.min(1, 520 / width, 340 / height);
        const thumb = image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
        this.previews.set(captured, "data:image/jpeg;base64," + thumb.toJPEG(75).toString("base64"));
      } catch { /* Preview is optional, and never blocks the observation. */ }
      return captured;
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
    return this.backend.probe();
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

  // Legacy unscoped callers must never fall back to global desktop input.
  private unbound(): CuaActionResult {
    return { ok: false, error: "请先在当前会话选择目标应用，不能向系统桌面发送输入" };
  }
  async mouseMove(_x: number, _y: number) { return this.unbound(); }
  async mouseClick(_button?: CuaMouseButton, x?: number, y?: number) {
    if ((x == null) !== (y == null)) return { ok: false, error: "请提供完整的窗口坐标" };
    return this.unbound();
  }
  async keyboardType(_text: string) { return this.unbound(); }
  async keyboardKey(_key: string) { return this.unbound(); }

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
          if (x == null && y == null) {
            const pointer = scope.current()?.pointer;
            if (!pointer) return Promise.resolve({ ok: false, error: "请先移动虚拟指针或提供目标窗口坐标" });
            ({ x, y } = pointer);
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
