import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * 外部 CLI 运行时：把本机已安装的 Claude Code / Codex 当作会话底座。
 * 只探测已安装的可执行文件，不安装、不读取登录凭据；执行权限显式映射用户选择。
 */

import { isResumableCliRuntime, type CliRuntimeId, type ExternalAgentClient, type PermissionMode } from "@vela/shared";

import { startAcpRun, type AcpPermissionRequest } from "./cli-acp";
import { cliExecutionEnv, cliSearchPath, stripAnsi } from "./cli-env";

export { cliExecutionEnv, cliSearchPath, stripAnsi } from "./cli-env";

export type { CliRuntimeId };

export interface CliRuntimeInfo {
  id: CliRuntimeId;
  label: string;
  command: string;
  /** PATH 解析到的绝对路径；null = 未安装 */
  path: string | null;
  /** 是否输出结构化流（解析后只剩正文，不再混入进度行） */
  structured: boolean;
}

/** 一行结构化输出的解析结果：正文、结构化但无需显示、或不是结构化输出（按原文透传） */
export type CliLineResult = string | "skip" | "raw";

interface CliCandidate {
  id: CliRuntimeId;
  label: string;
  command: string;
  /**
   * 非交互单轮的参数；提示词作为独立参数传入，不做 shell 拼接。
   * resumeSessionId 只有 claude / codex 会用到（原生续聊），其余适配器忽略。
   */
  args: (prompt: string, resumeSessionId?: string) => string[];
  /** 解析一行 stdout；缺省表示这是纯文本 CLI，不做解析 */
  extract?: (line: string) => CliLineResult;
  /** 从一行结构化输出里取出厂商会话 ID（原生续聊用）；缺省表示该 CLI 没有会话 ID */
  sessionOf?: (line: string) => string | null;
  /** 是否双向 ACP 协议：给了就按 JSON-RPC 驱动，不再走单向 stdout 解析 */
  acp?: true;
}

/** 解析一行 JSON 对象；非 JSON 返回 null（CLI 的警告/登录提示都是纯文本） */
function jsonObject(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(trimmed);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Claude Code / Cursor 的 stream-json：assistant 消息中的 text 块（工具块忽略） */
function assistantText(line: string): CliLineResult {
  const event = jsonObject(line);
  if (!event) {
    return "raw";
  }
  if (event.type !== "assistant") {
    return "skip";
  }
  const message = event.message;
  const content =
    message && typeof message === "object" && Array.isArray((message as { content?: unknown }).content)
      ? ((message as { content: unknown[] }).content)
      : [];
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const { type, text } = block as { type?: unknown; text?: unknown };
    if (type === "text" && typeof text === "string" && text) {
      parts.push(text);
    }
  }
  return parts.length ? parts.join("\n") : "skip";
}

/**
 * Claude Code / Cursor 的会话 ID：system/init 与最终 result 事件都带 session_id，
 * 两处同值（上层按 id 去重，只回传一次）。
 */
function claudeSessionId(line: string): string | null {
  const event = jsonObject(line);
  if (!event || (event.type !== "system" && event.type !== "result")) {
    return null;
  }
  return typeof event.session_id === "string" && event.session_id ? event.session_id : null;
}

/** Codex 的会话 ID：thread.started 事件的 thread_id（exec resume 用它续聊） */
function codexSessionId(line: string): string | null {
  const event = jsonObject(line);
  if (!event || event.type !== "thread.started") {
    return null;
  }
  return typeof event.thread_id === "string" && event.thread_id ? event.thread_id : null;
}

/** Pi 的会话 ID：首行 {"type":"session","id":...}（本机无续聊配方，只记录不续聊） */
function piSessionId(line: string): string | null {
  const event = jsonObject(line);
  if (!event || event.type !== "session") {
    return null;
  }
  return typeof event.id === "string" && event.id ? event.id : null;
}

const CANDIDATES: readonly CliCandidate[] = [
  {
    id: "claude",
    label: "Claude Code",
    command: "claude",
    // --verbose 是 -p 下使用 stream-json 的前提；续聊用 --resume <session_id>
    args: (prompt, resumeSessionId) =>
      resumeSessionId
        ? ["-p", prompt, "--resume", resumeSessionId, "--output-format", "stream-json", "--verbose"]
        : ["-p", prompt, "--output-format", "stream-json", "--verbose"],
    extract: assistantText,
    sessionOf: claudeSessionId,
  },
  {
    id: "codex",
    label: "Codex CLI",
    command: "codex",
    // 实测（codex 0.146）：thread.started / item.completed / turn.* 三种事件；
    // 续聊用 exec resume（线程 id 来自 thread.started 的 thread_id）
    args: (prompt, resumeSessionId) =>
      resumeSessionId
        ? ["exec", "resume", "--json", resumeSessionId, prompt]
        : ["exec", "--json", prompt],
    extract: (line) => {
      const event = jsonObject(line);
      if (!event) {
        return "raw";
      }
      if (event.type !== "item.completed") {
        return "skip";
      }
      const item = event.item;
      if (!item || typeof item !== "object") {
        return "skip";
      }
      const { type, text } = item as { type?: unknown; text?: unknown };
      // agent_message 才是正文；error/reasoning 是诊断信息，不进聊天记录
      return type === "agent_message" && typeof text === "string" && text ? text : "skip";
    },
    sessionOf: codexSessionId,
  },
  {
    id: "cursor",
    label: "Cursor Agent",
    command: "cursor-agent",
    // 与 Claude 相同的 stream-json 结构；不加 --stream-partial-output，避免同一段正文重复
    args: (prompt) => ["-p", prompt, "--output-format", "stream-json"],
    extract: assistantText,
    // cursor 有会话 ID，但没有核实过续聊配方：只记录，不续聊
    sessionOf: claudeSessionId,
  },
  {
    id: "pi",
    label: "Pi",
    command: "pi",
    // 实测：首行是 {"type":"session","id":...}；消息格式未取到样本（本机无 provider 凭据）
    args: (prompt) => ["-p", prompt, "--mode", "json"],
    extract: (line) => {
      const event = jsonObject(line);
      if (!event) {
        return "raw";
      }
      if (typeof event.text === "string" && event.text) {
        return event.text;
      }
      return "skip";
    },
    sessionOf: piSessionId,
  },
  // ACP 系：本机装了才可选；未安装时 path 为 null。工具权限默认拒绝，直到审批接入
  {
    id: "opencode",
    label: "OpenCode",
    command: "opencode",
    args: () => ["acp"],
    acp: true,
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    command: "gemini",
    args: () => ["--acp"],
    acp: true,
  },
  {
    id: "kimi",
    label: "Kimi Code",
    command: "kimi",
    args: () => ["acp"],
    acp: true,
  },
  {
    id: "codebuddy",
    label: "CodeBuddy",
    command: "codebuddy",
    args: () => ["--acp"],
    acp: true,
  },
  {
    id: "omp",
    label: "omp",
    command: "omp",
    args: () => ["acp"],
    acp: true,
  },
];

/** 可执行文件后缀：Windows 需要按 PATHEXT 逐个试，其它平台为空 */
function executableSuffixes(): string[] {
  if (process.platform !== "win32") {
    return [""];
  }
  const pathext = process.env.PATHEXT ?? ".EXE;.CMD;.BAT";
  return ["", ...pathext.split(";").filter(Boolean).map((ext) => ext.toLowerCase())];
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 在 PATH 中解析命令；找不到返回 null（不抛错，缺装是正常状态） */
export function resolveOnPath(command: string, pathEnv = cliSearchPath()): string | null {
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) {
      continue;
    }
    for (const suffix of executableSuffixes()) {
      const candidate = join(dir, command + suffix);
      if (isExecutable(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/** 探测全部受支持的 CLI（结果稳定按候选顺序，便于 UI 直接渲染） */
export function detectCliRuntimes(pathEnv?: string): CliRuntimeInfo[] {
  return CANDIDATES.map((candidate) => ({
    id: candidate.id,
    label: candidate.label,
    command: candidate.command,
    path: resolveOnPath(candidate.command, pathEnv),
    structured: Boolean(candidate.extract),
  }));
}

export interface CliRunOptions {
  /** 已解析的绝对路径（来自 detectCliRuntimes） */
  path: string;
  id: CliRuntimeId;
  prompt: string;
  cwd: string;
  /** 应用权限选择；未传仅供兼容旧调用，正式会话必须显式传入。 */
  permissionMode?: PermissionMode;
  /** 增量正文回调；已去掉 ANSI 控制序列 */
  onDelta: (text: string) => void;
  /** ACP 适配器：工具权限请求交上层决定；缺省一律拒绝 */
  onPermission?: (request: AcpPermissionRequest) => boolean | Promise<boolean>;
  /**
   * 已绑定的厂商会话 ID：只有 claude / codex 会用它续聊，
   * 其余适配器（含 ACP 系）收到也忽略，行为与不带时一致。
   */
  resumeSessionId?: string;
  /** 从结构化输出里解析到厂商会话 ID 时回调；同一次运行同一 id 只回调一次 */
  onSession?: (id: string) => void;
}

export interface CliRun {
  /** Actual process-group root; host retains mutation authority through descendant cleanup. */
  pid?: number;
  /** 进程退出（正常结束或被杀）后 resolve；close 只发生一次 */
  done: Promise<{ ok: boolean; exitCode: number | null; error?: string }>;
  /** 停止：先 SIGTERM，3s 未退再强杀；Windows 用 taskkill 结束进程树 */
  stop: () => void;
}

/** 失败时回传给界面判断原因的 stderr 保留量（字符） */
const STDERR_TAIL_LIMIT = 4000;

export interface CliProcessOptions {
  /** 已解析的绝对路径（resolveOnPath 结果） */
  path: string;
  /** 参数数组：直接交给 spawn，不经过 shell */
  args: string[];
  cwd: string;
  /** 增量正文回调；已去掉 ANSI 控制序列 */
  onDelta: (text: string) => void;
  /** 结构化输出解析器；给了就按行分帧，只回传正文 */
  extract?: (line: string) => CliLineResult;
  /** 从一行输出里取厂商会话 ID；配合 onSession 使用 */
  sessionOf?: (line: string) => string | null;
  /** 会话 ID 回调：同一 id 只回调一次（system/init 与 result 重复也只在首次触发） */
  onSession?: (id: string) => void;
}

/**
 * 按给定参数启动 CLI 子进程：单轮执行与「在原厂商会话里续聊」共用这一层，
 * 停止策略只有一份实现。
 */
export function spawnCliProcess(options: CliProcessOptions): CliRun {
  const child: ChildProcessWithoutNullStreams = spawn(options.path, options.args, {
    cwd: options.cwd,
    env: cliExecutionEnv(options.path),
    // 不经过 shell：参数里有用户输入，拼接会带来注入面
    shell: false,
    // POSIX 下自成一个进程组，停止时能连 CLI 拉起的后代一起收掉
    detached: process.platform !== "win32",
  });

  // 关掉 stdin：`-p` / `exec` 这类非交互模式不读输入，留着管道会让 CLI 干等 EOF
  child.stdin.end();

  let stopped = false;
  let exited = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  const done = new Promise<{ ok: boolean; exitCode: number | null; error?: string }>((resolve) => {
    child.stdout.setEncoding("utf8");
    if (options.extract) {
      // 结构化流：一次 data 可能是半行或多行，先分帧再解析；只把正文交给上层
      const extract = options.extract;
      const sessionOf = options.sessionOf;
      const onSession = options.onSession;
      // 同一 id 只回传一次：claude 的 system/init 与 result 会各带一次
      const seenSessionIds = new Set<string>();
      let buffer = "";
      const reportSession = (line: string) => {
        if (!sessionOf || !onSession) {
          return;
        }
        const sessionId = sessionOf(line);
        if (!sessionId || seenSessionIds.has(sessionId)) {
          return;
        }
        seenSessionIds.add(sessionId);
        onSession(sessionId);
      };
      const emitLine = (line: string) => {
        reportSession(line);
        const result = extract(line);
        if (result === "skip") {
          return;
        }
        const text = stripAnsi(result === "raw" ? line : result);
        if (text) {
          options.onDelta(text.endsWith("\n") ? text : `${text}\n`);
        }
      };
      const feed = (chunk: string, final = false) => {
        buffer += chunk;
        let index = buffer.indexOf("\n");
        while (index >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          if (line.trim()) {
            emitLine(line);
          }
          index = buffer.indexOf("\n");
        }
        if (final && buffer.trim()) {
          emitLine(buffer);
          buffer = "";
        }
      };
      child.stdout.on("data", (chunk: string) => feed(stripAnsi(chunk)));
      // 收尾：最后一行可能没有换行符
      child.on("close", () => feed("", true));
    } else {
      child.stdout.on("data", (chunk: string) => {
        const text = stripAnsi(chunk);
        if (text) {
          options.onDelta(text);
        }
      });
    }

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      // 只留尾部：CLI 可能长时间刷日志，全量累积会撑爆内存
      stderr = (stderr + stripAnsi(chunk)).slice(-STDERR_TAIL_LIMIT);
    });

    child.on("error", (error) => {
      resolve({ ok: false, exitCode: null, error: error.message });
    });

    child.on("close", (code) => {
      exited = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      const ok = code === 0;
      // 失败时透出 stderr 尾部，方便判断是未登录还是参数错误
      const error = ok ? undefined : (stderr.trim().slice(-500) || `cli exited with code ${code}`);
      resolve({ ok, exitCode: code, error });
    });
  });

  function stop() {
    // 进程已退出或已停过：不再发信号，避免 pid 被系统复用时误杀无关进程
    if (stopped || exited) {
      return;
    }
    stopped = true;
    const pid = child.pid;
    if (!pid) {
      return;
    }
    if (process.platform === "win32") {
      // Windows 下 SIGTERM 不可用：结束整棵进程树
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
      return;
    }
    // 子进程已是进程组组长（detached），按负 pid 终止整组，连带 CLI 拉起的后代
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
    killTimer = setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, 3000);
  }

  return { done, stop, pid: child.pid };
}

/** 单向 CLI 没有审批回传通道，只有已核实的参数映射才能启动。 */
export function cliPermissionArgs(id: CliRuntimeId | ExternalAgentClient, mode: PermissionMode | undefined): string[] {
  if (mode === undefined) return [];
  if (mode === "default") {
    throw new Error("该外部 CLI 尚不支持应用内逐工具审批，无法使用默认审批模式；请改用内置 Agent 或该 CLI 支持的权限模式。");
  }
  if (id === "claude") {
    return ["--permission-mode", mode === "full" ? "bypassPermissions" : "acceptEdits"];
  }
  if (id === "codex") {
    // 使用全局参数前缀，使 exec 与 exec resume 均显式覆盖 CLI 配置中的默认值。
    return ["--ask-for-approval", "never", "--sandbox", mode === "full" ? "danger-full-access" : "workspace-write"];
  }
  throw new Error(`外部 CLI ${id} 尚未接入应用权限模式，无法保证 ${mode} 生效；请改用内置 Agent 或支持权限映射的 CLI。`);
}

/** 单轮执行（新建对话或续聊）：参数由候选表决定；ACP 系忽略 resumeSessionId */
export function startCliRun(options: CliRunOptions): CliRun {
  const candidate = CANDIDATES.find((item) => item.id === options.id);
  if (!candidate) {
    throw new Error(`unsupported cli runtime: ${options.id}`);
  }
  // 续聊白名单：只有 claude / codex 有核实过的配方，其余底座不猜参数
  const resumeSessionId =
    isResumableCliRuntime(options.id) && options.resumeSessionId?.trim()
      ? options.resumeSessionId.trim()
      : undefined;
  if (candidate.acp) {
    // 双向协议：握手、建会话、发消息都在 startAcpRun 内部完成；权限默认拒绝
    return startAcpRun({
      path: options.path,
      args: candidate.args(options.prompt),
      cwd: options.cwd,
      prompt: options.prompt,
      onDelta: options.onDelta,
      ...(options.onPermission ? { onPermission: options.onPermission } : {}),
    });
  }
  return spawnCliProcess({
    path: options.path,
    args: [...cliPermissionArgs(options.id, options.permissionMode), ...candidate.args(options.prompt, resumeSessionId)],
    cwd: options.cwd,
    onDelta: options.onDelta,
    ...(candidate.extract ? { extract: candidate.extract } : {}),
    ...(candidate.sessionOf ? { sessionOf: candidate.sessionOf } : {}),
    ...(options.onSession ? { onSession: options.onSession } : {}),
  });
}
