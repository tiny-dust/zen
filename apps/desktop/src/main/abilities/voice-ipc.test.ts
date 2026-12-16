import type { WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerSystemAbilitiesIpc } from "./ipc";

const { handlers, openExternal, start } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  openExternal: vi.fn(),
  start: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, callback: (...args: unknown[]) => unknown) => handlers.set(channel, callback) },
  shell: { openExternal },
}));
vi.mock("../feature-catalog", () => ({ registerFeatureProbe: vi.fn() }));
vi.mock("./voice", () => ({ getVoiceService: () => ({ start }) }));
vi.mock("./tts", () => ({ getTtsService: vi.fn() }));
vi.mock("./cua", () => ({ getCuaService: vi.fn() }));
vi.mock("./ocr", () => ({ getOcrService: vi.fn() }));

describe("系统听写权限", () => {
  const frame = {};
  const sender = { mainFrame: frame } as WebContents;
  const event = { sender, senderFrame: frame };
  beforeEach(() => registerSystemAbilitiesIpc(() => sender));
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    handlers.clear();
  });

  it("仅 Vela 主窗口的主 frame 可以启动听写", () => {
    const record = handlers.get("voice:start")!;
    expect(() => record({ ...event, sender: {} })).toThrow();
    expect(() => record({ ...event, senderFrame: {} })).toThrow();
    expect(start).not.toHaveBeenCalled();
    record(event, "zh-CN");
    expect(start).toHaveBeenCalledWith(sender, "zh-CN", undefined);
    record(event, "zh-CN", "Vela");
    expect(start).toHaveBeenCalledWith(sender, "zh-CN", "Vela");
  });

  it("受限系统入口只允许打开指定的麦克风或语音隐私面板", async () => {
    const settings = handlers.get("voice:settings")!;
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    await expect(settings({ ...event, sender: {} }, "microphone")).rejects.toThrow();
    expect(openExternal).not.toHaveBeenCalled();
    await settings(event, "speech");
    expect(openExternal).toHaveBeenLastCalledWith("x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition");
    await settings(event, "https://example.org");
    expect(openExternal).toHaveBeenLastCalledWith("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone");
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    await settings(event, "microphone");
    expect(openExternal).toHaveBeenLastCalledWith("ms-settings:privacy-microphone");
  });
});
