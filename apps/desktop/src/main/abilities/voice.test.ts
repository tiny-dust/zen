import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VoiceService } from "./voice";

const { spawn, execFile, checkTools } = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn(), checkTools: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn,
  execFile,
}));
vi.mock("./swift-tools", () => ({
  defaultSwiftCacheRoot: () => root,
  ensureSwiftTool: async () => "/tmp/voice.app/Contents/MacOS/zen-voice",
}));
vi.mock("./tool-probe", () => ({
  checkTools,
  ps1ScriptPath: () => join(root, "voice.ps1"),
}));

let root: string;
let dir: string;
let service: VoiceService;
let child: EventEmitter & { kill: ReturnType<typeof vi.fn> };
const owner = () => Object.assign(new EventEmitter(), {
  send: vi.fn(),
  isDestroyed: () => false,
}) as unknown as WebContents;
let sender: WebContents;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vela-test-voice-"));
  service = new VoiceService();
  sender = owner();
  child = Object.assign(new EventEmitter(), { kill: vi.fn() });
  checkTools.mockResolvedValue({ swiftc: true, powershell: true, arecord: true, whisper: true });
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  spawn.mockImplementation((_command: string, args: string[]) => {
    dir = args[args.indexOf("--args") + 1]!;
    return child;
  });
});

afterEach(() => {
  service.shutdown();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe("VoiceService", () => {
  it("麦克风就绪后才开始，字幕和音量只送给发起窗口，结束后回收文件", async () => {
    let ready = false;
    const starting = service.start(sender, "zh-CN", "Vela Desk").then((result) => {
      ready = true;
      return result;
    });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    expect(ready).toBe(false);
    expect(spawn.mock.calls[0]![1]).toContain("zh-CN");
    expect(spawn.mock.calls[0]![1]).not.toContain("Vela Desk");
    expect(readFileSync(join(dir, "workspace"), "utf8")).toBe("Vela Desk");
    expect(await service.start(sender)).toMatchObject({ ok: false, error: "BUSY" });
    writeFileSync(join(dir, "ready"), "0.56");
    writeFileSync(join(dir, "partial"), "你好");
    expect(await starting).toEqual({ ok: true });
    await vi.waitFor(() => expect(sender.send).toHaveBeenCalledWith("voice:partial", "你好"));
    expect(sender.send).toHaveBeenCalledWith("voice:level", 0.56);
    service.cancel(owner());
    expect(await service.stop(owner())).toMatchObject({ ok: false });
    const stopping = service.stop(sender);
    await vi.waitFor(() => expect(existsSync(join(dir, "stop"))).toBe(true));
    writeFileSync(join(dir, "result"), "你好，世界");
    child.emit("exit", 0);
    expect(await stopping).toEqual({ ok: true, text: "你好，世界" });
    expect(existsSync(dir)).toBe(false);
  });

  it("无效语言和项目路径不进入识别器，录音仍可启动", async () => {
    const starting = service.start(sender, "--locale", "/private/demo");
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    expect(spawn.mock.calls[0]![1]).not.toContain("--locale");
    expect(existsSync(join(dir, "workspace"))).toBe(false);
    writeFileSync(join(dir, "ready"), "0");
    expect(await starting).toEqual({ ok: true });
    service.cancel(sender);
  });

  it("启动前的权限拒绝立即回传，不必再点击结束", async () => {
    const starting = service.start(sender);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    writeFileSync(join(dir, "error"), "MIC_DENIED");
    child.emit("exit", 1);
    expect(await starting).toEqual({ ok: false, error: "MIC_DENIED" });
    expect(existsSync(dir)).toBe(false);
  });

  it("渲染窗口退出会中断仍在等待权限的录音", async () => {
    const starting = service.start(sender);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    sender.emit("destroyed");
    expect((await starting).ok).toBe(false);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(existsSync(dir)).toBe(false);
  });

  it("原生识别提前结束后直接读结果，避免再次等待已经发生的 exit", async () => {
    const starting = service.start(sender);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    writeFileSync(join(dir, "ready"), "0");
    await starting;
    writeFileSync(join(dir, "result"), "已结束");
    child.emit("exit", 0);
    await vi.waitFor(() => expect(sender.send).toHaveBeenCalledWith("voice:ended"));
    expect(await service.stop(sender)).toEqual({ ok: true, text: "已结束" });
  }, 2000);

  it("Windows 等引擎就绪，用增量结果收尾", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    spawn.mockImplementationOnce((command: string, args: string[]) => {
      expect(command).toBe("powershell.exe");
      expect(args.slice(-2)).toEqual(["-Locale", "zh-CN"]);
      dir = args[args.indexOf("-Dir") + 1]!;
      writeFileSync(join(dir, "ready"), "1");
      writeFileSync(join(dir, "partial"), "草稿");
      return child;
    });
    expect(await service.start(sender, "zh-CN")).toEqual({ ok: true });
    const stopping = service.stop(sender);
    await vi.waitFor(() => expect(existsSync(join(dir, "stop"))).toBe(true));
    child.emit("exit", 0);
    expect(await stopping).toEqual({ ok: true, text: "草稿" });
  });

  it("Linux 从缓存选用已有模型，转写使用录音开始时的语言且不暴露工作区名", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.stubEnv("XDG_CACHE_HOME", root);
    mkdirSync(join(root, "whisper"));
    writeFileSync(join(root, "whisper", "base.pt"), "model");
    spawn.mockImplementationOnce((_command: string, args: string[]) => {
      writeFileSync(args.at(-1)!, "RIFF");
      child.kill.mockImplementationOnce(() => child.emit("exit", 0));
      return child;
    });
    execFile.mockImplementationOnce((_command, args: string[], _options, callback) => {
      writeFileSync(join(args[args.indexOf("--output_dir") + 1]!, "input.txt"), "回归测试");
      callback(null);
    });
    expect(await service.start(sender, "zh-CN", "private")).toEqual({ ok: true });
    expect(await service.stop(sender)).toEqual({ ok: true, text: "回归测试" });
    const args = execFile.mock.calls[0]![1] as string[];
    expect(args.slice(0, 4)).toEqual(["--model", "base", "--language", "zh"]);
    expect(args).not.toContain("private");
  });

  it("Linux 依赖缺失可以重试，取消录音不执行转写且移除音频", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    checkTools.mockResolvedValueOnce({ arecord: true });
    expect(await service.start(sender)).toEqual({ ok: false, error: "TOOLS_LINUX" });
    let file = "";
    spawn.mockImplementationOnce((command: string, args: string[]) => {
      expect(command).toBe("arecord");
      file = args.at(-1)!;
      writeFileSync(file, "RIFF");
      return child;
    });
    expect(await service.start(sender)).toEqual({ ok: true });
    service.cancel(sender);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(execFile).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(false);
  });
});
