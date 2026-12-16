import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { WebContents } from "electron";

import type {
  AbilityProbe,
  VoiceStartResult,
  VoiceTranscribeResult,
} from "@vela/shared";

import {
  buildArecordCommand,
  buildWhisperCommand,
  resolveVoiceBackend,
  whisperTextPath,
} from "./commands";
import { checkTools, ps1ScriptPath } from "./tool-probe";
import { defaultSwiftCacheRoot, ensureSwiftTool } from "./swift-tools";

import VOICE_SWIFT_SOURCE from "./voice.swift?raw";
import VOICE_SWIFT_PLIST from "./voice.plist?raw";

const execFileAsync = promisify(execFile);

// 发布版内置已签名的原生听写组件；开发版在本机按源码哈希编译缓存。
function bundledVoiceApp(): string | undefined {
  if (process.platform !== "darwin" || !process.resourcesPath) return;
  const path = join(process.resourcesPath, "..", "Helpers", "Vela Voice.app");
  if (existsSync(join(path, "Contents", "MacOS", "zen-voice"))) return path;
}

export const VOICE_PS1 = `param([string]$Dir, [string]$Locale)
$ErrorActionPreference = "Stop"
try {
  Add-Type -AssemblyName System.Speech
  $recognizer = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers() |
    Where-Object { $_.Culture.Name -eq $Locale } | Select-Object -First 1
  if ($null -ne $recognizer) {
    $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine -ArgumentList $recognizer
  } else {
    $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine
  }
  $rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  $rec.SetInputToDefaultAudioDevice()
  [System.IO.File]::WriteAllText((Join-Path $Dir "partial"), "")
  [System.IO.File]::WriteAllText((Join-Path $Dir "ready"), "1")
  while (!(Test-Path -LiteralPath (Join-Path $Dir "stop"))) {
    $res = $rec.Recognize([TimeSpan]::FromSeconds(1))
    if ($null -ne $res -and $res.Text) {
      [System.IO.File]::AppendAllText((Join-Path $Dir "partial"), $res.Text + " ")
    }
  }
} catch {
  [System.IO.File]::WriteAllText((Join-Path $Dir "error"), "WINDOWS_SPEECH")
  exit 1
} finally {
  if ($null -ne $rec) { $rec.Dispose() }
}
`;

interface VoiceSession {
  sender: WebContents;
  dir: string;
  locale?: string;
  cancel: () => void;
  controller: AbortController;
  child?: ChildProcess;
  exit?: Promise<void>;
  exited?: boolean;
  stopping?: boolean;
  timer?: ReturnType<typeof setInterval>;
}

const readText = (dir: string, name: string) =>
  readFile(join(dir, name), "utf8").then((text) => text.trim()).catch(() => undefined);

export class VoiceService {
  private session: VoiceSession | null = null;

  async probe(): Promise<AbilityProbe> {
    if (bundledVoiceApp()) return { supported: true, backend: "swift" };
    const names = process.platform === "darwin" ? ["swiftc"]
      : process.platform === "win32" ? ["powershell"] : ["arecord", "whisper"];
    const tools = await checkTools(names);
    return resolveVoiceBackend(process.platform, { ...tools, swift: tools["swiftc"] === true });
  }

  async start(sender: WebContents, locale?: string, workspaceName?: string): Promise<VoiceStartResult> {
    if (this.session) return { ok: false, error: "BUSY" };
    const dir = join(defaultSwiftCacheRoot(), "voice", randomUUID());
    const session: VoiceSession = {
      sender, dir, controller: new AbortController(),
      locale: typeof locale === "string" && /^[a-z]{2,3}(-[a-z]{2,8}){0,2}$/i.test(locale) ? locale : undefined,
      cancel: () => this.dispose(session),
    };
    // 在首次 await 之前占用录音槽，以便授权、编译和转写期间随时取消。
    this.session = session;
    sender.once("destroyed", session.cancel);
    sender.once("render-process-gone", session.cancel);
    sender.once("did-start-loading", session.cancel);
    try {
      const probe = await this.probe();
      if (!probe.supported) {
        throw new Error(process.platform === "darwin" ? "SWIFT_TOOL"
          : process.platform === "win32" ? "TOOLS_WINDOWS" : "TOOLS_LINUX");
      }
      if (this.session !== session) return { ok: false };
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (this.session !== session) {
        await rm(dir, { recursive: true, force: true });
        return { ok: false };
      }
      // 仅传递短名称给本地听写引擎，不把路径、草稿或会话正文写进进程参数。
      if (process.platform === "darwin" && typeof workspaceName === "string"
        && /^[\p{L}\p{N}][\p{L}\p{N}. _-]{0,39}$/u.test(workspaceName)) {
        await writeFile(join(dir, "workspace"), workspaceName, { mode: 0o600 }).catch(() => {});
        if (this.session !== session) return { ok: false };
      }
      const child = await this.launch(session);
      if (!child) return { ok: false };
      session.child = child;
      session.exit = new Promise<void>((resolve) => {
        const ended = () => {
          session.exited = true;
          resolve();
        };
        child.once("error", ended);
        child.once("exit", ended);
      });
      // open/PowerShell 创建成功不等于麦克风可用。等待真实音频输入就绪或原生错误。
      const deadline = Date.now() + 120_000;
      while (this.session === session && Date.now() < deadline) {
        if (session.exited) {
          throw new Error(await readText(dir, "error") || "NO_INPUT");
        }
        const ready = process.platform === "linux"
          ? await stat(join(dir, "input.wav")).then((s) => s.size > 0).catch(() => false)
          : !!(await readText(dir, "ready"));
        if (this.session !== session) return { ok: false };
        if (ready) {
          this.watch(session);
          return { ok: true };
        }
        await delay(100);
      }
      throw new Error("START_TIMEOUT");
    } catch (error) {
      this.dispose(session);
      return { ok: false, error: error instanceof Error ? error.message : "NO_INPUT" };
    }
  }

  private async launch(session: VoiceSession): Promise<ChildProcess | undefined> {
    const { dir, locale } = session;
    if (process.platform === "darwin") {
      // 使用带隐私声明的独立 bundle，避免开发环境下 TCC 将权限归到 Electron 启动器。
      const bundle = bundledVoiceApp()
        ?? (await ensureSwiftTool("zen-voice", VOICE_SWIFT_SOURCE, VOICE_SWIFT_PLIST))
          ?.split("/Contents/MacOS/")[0];
      if (!bundle?.endsWith(".app")) throw new Error("SWIFT_TOOL");
      if (this.session !== session) return;
      const args = ["-n", "-W", bundle, "--args", dir];
      if (locale) args.push(locale);
      return spawn("open", args, { stdio: "ignore" });
    }
    if (process.platform === "win32") {
      const script = ps1ScriptPath("zen-voice-rec");
      await mkdir(join(script, ".."), { recursive: true });
      await writeFile(script, VOICE_PS1, "utf8");
      if (this.session !== session) return;
      return spawn("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Dir", dir,
        ...(locale ? ["-Locale", locale] : []),
      ], { stdio: "ignore", windowsHide: true });
    }
    const spec = buildArecordCommand(join(dir, "input.wav"));
    return spawn(spec.command, spec.args, { stdio: "ignore" });
  }

  private watch(session: VoiceSession): void {
    const { dir, sender } = session;
    const deadline = Date.now() + 300_000;
    let previous = "";
    let reading = false;
    session.timer = setInterval(async () => {
      if (reading || sender.isDestroyed()) return;
      if (session.exited || Date.now() >= deadline) {
        clearInterval(session.timer);
        sender.send("voice:ended");
        return;
      }
      if (process.platform === "linux") return;
      reading = true;
      const text = await readText(dir, "partial");
      const level = process.platform === "darwin" ? await readText(dir, "ready") : undefined;
      reading = false;
      if (this.session !== session || session.stopping || sender.isDestroyed()) return;
      if (text && text !== previous) {
        sender.send("voice:partial", text);
        previous = text;
      }
      if (level) sender.send("voice:level", Number(level));
    }, 120);
  }

  async stop(sender: WebContents): Promise<VoiceTranscribeResult> {
    const session = this.session;
    if (!session || session.sender !== sender || !session.child || session.stopping) {
      return { ok: false, error: "NOT_RECORDING" };
    }
    session.stopping = true;
    clearInterval(session.timer);
    const { child, dir, controller } = session;
    try {
      if (!session.exited) {
        if (process.platform === "linux") child.kill("SIGINT");
        else await writeFile(join(dir, "stop"), "");
        const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
        await session.exit;
        clearTimeout(timeout);
      }
      if (this.session !== session) return { ok: false };
      const error = await readText(dir, "error");
      if (error) return { ok: false, error };
      if (process.platform === "linux") {
        const path = join(dir, "input.wav");
        // 优先复用已缓存的多语模型，避免因升级而额外下载较大权重。
        const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "whisper");
        const model = (["small", "base"] as const).find(name => existsSync(join(cache, name + ".pt")));
        const whisper = buildWhisperCommand(path, dir, session.locale, model);
        await execFileAsync(whisper.command, whisper.args, { timeout: 300_000, signal: controller.signal });
        return { ok: true, text: (await readFile(whisperTextPath(path, dir), "utf8")).trim() };
      }
      const result = await readText(dir, "result") ?? await readText(dir, "partial");
      return result === undefined ? { ok: false, error: "RECOGNITION" } : { ok: true, text: result };
    } catch {
      return { ok: false, error: "RECOGNITION" };
    } finally {
      this.dispose(session);
    }
  }

  cancel(sender: WebContents): void {
    if (this.session?.sender === sender) this.dispose(this.session);
  }

  shutdown(): void {
    if (this.session) this.dispose(this.session);
  }

  private dispose(session: VoiceSession): void {
    if (this.session !== session) return;
    this.session = null;
    clearInterval(session.timer);
    session.sender.off("destroyed", session.cancel);
    session.sender.off("render-process-gone", session.cancel);
    session.sender.off("did-start-loading", session.cancel);
    session.controller.abort();
    if (!session.exited) session.child?.kill();
    // macOS 的 open 仅是启动器，删除专属目录也会通知真正持有麦克风的进程退出。
    try {
      rmSync(session.dir, { recursive: true, force: true });
    } catch {
      void rm(session.dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
  }
}

let singleton: VoiceService | null = null;

export function getVoiceService(): VoiceService {
  if (!singleton) {
    singleton = new VoiceService();
  }
  return singleton;
}

export function shutdownVoiceService(): void {
  singleton?.shutdown();
  singleton = null;
}
