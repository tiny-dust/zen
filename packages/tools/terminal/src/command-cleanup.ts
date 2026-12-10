import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface AgentCommandCleanupOptions {
  platform?: NodeJS.Platform;
  exec?: (command: string, args: readonly string[], options: {
    timeout: number;
    maxBuffer: number;
    windowsHide: boolean;
    killSignal: NodeJS.Signals;
  }) => Promise<{ stdout: string; stderr?: string }>;
  kill?: (pid: number, signal: NodeJS.Signals) => boolean | void;
}

const execFileAsync = promisify(execFile);
const CLEANUP_BUDGET_MS = 5000;
const COMMAND_TIMEOUT_MS = 1000;
const POLL_MS = 100;

/** CIM 需要保留已退出的祖先编号，才能追踪在两次快照间创建、随后失去父进程的后代。 */
function windowsProcesses(stdout: string): { live: Set<number>; children: Map<number, number[]> } {
  const data: unknown = JSON.parse(stdout.replace(/^\uFEFF/, ""));
  if (!Array.isArray(data)) throw new Error("Invalid CIM process list");
  const rows: unknown[] = data;
  const live = new Set<number>();
  const children = new Map<number, number[]>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || !("ProcessId" in row) || !("ParentProcessId" in row)
      || typeof row.ProcessId !== "number" || !Number.isSafeInteger(row.ProcessId) || row.ProcessId <= 0
      || typeof row.ParentProcessId !== "number" || !Number.isSafeInteger(row.ParentProcessId) || row.ParentProcessId < 0) {
      throw new Error("Invalid CIM process entry");
    }
    live.add(row.ProcessId);
    const siblings = children.get(row.ParentProcessId) ?? [];
    siblings.push(row.ProcessId);
    children.set(row.ParentProcessId, siblings);
  }
  return { live, children };
}

/** Read-only lifetime probe; known ancestors remain tracked after exit or reparenting. */
export async function probeAgentCommandPids(
  rootPid: number,
  known: Set<number>,
  options: AgentCommandCleanupOptions = {},
): Promise<number[]> {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 1) throw new Error("Invalid command root PID");
  const platform = options.platform ?? process.platform;
  const execute = options.exec ?? (async (command, args, commandOptions) =>
    execFileAsync(command, [...args], { ...commandOptions, encoding: "utf8" }));
  const command = platform === "win32" ? "powershell.exe" : "ps";
  const args = platform === "win32"
    ? ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; ConvertTo-Json -InputObject @(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId,ParentProcessId) -Compress"]
    : ["-axo", "pid=,pgid=,stat="];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { stdout } = await Promise.race([
      execute(command, args, { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true, killSignal: "SIGKILL" }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${command} process probe timed out`)), COMMAND_TIMEOUT_MS);
      }),
    ]);
    if (platform === "win32") {
      const { live, children } = windowsProcesses(stdout);
      if (!live.size) throw new Error("Empty CIM process list");
      known.add(rootPid);
      const queue = [...known];
      for (const parent of queue) {
        for (const child of children.get(parent) ?? []) {
          if (!known.has(child)) { known.add(child); queue.push(child); }
        }
      }
      return [...known].filter((pid) => live.has(pid));
    }
    // macOS / Linux expose process groups; an empty or truncated scan is not proof of exit.
    const rows = stdout.trim().split("\n");
    if (!stdout.trim() || rows.some((row) => {
      const match = /^\s*(\d+)\s+(\d+)\s+\S+\s*$/.exec(row);
      return !match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) <= 0
        || !Number.isSafeInteger(Number(match[2])) || Number(match[2]) < 0;
    })) throw new Error("Invalid POSIX process list");
    return parseGroupPids(stdout, rootPid);
  } finally {
    clearTimeout(timer);
  }
}

/** 只有进程存活探测确认清空才返回；终止命令报成功本身不能解除 replacement 屏障。 */
export async function terminateAgentCommands(
  pids: readonly number[],
  options: AgentCommandCleanupOptions = {},
): Promise<void> {
  const roots = [...new Set(pids)];
  if (roots.some((pid) => !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid)) {
    throw new Error("拒绝终止非法或当前应用的 PID");
  }
  if (!roots.length) return;

  const platform = options.platform ?? process.platform;
  const execute = options.exec ?? (async (command, args, commandOptions) =>
    execFileAsync(command, [...args], { ...commandOptions, encoding: "utf8" }));
  const kill = options.kill ?? process.kill;
  const deadline = Date.now() + CLEANUP_BUDGET_MS;
  const known = new Map(roots.map((root) => [root, new Set([root])]));
  let terminationError: unknown;

  const command = async (name: string, args: readonly string[]): Promise<string> => {
    const timeout = Math.min(COMMAND_TIMEOUT_MS, deadline - Date.now());
    if (timeout <= 0) throw new Error("进程清理超过 5 秒，无法确认已停止");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        execute(name, args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true, killSignal: "SIGKILL" }),
        // 注入实现或异常系统命令可能不遵守 timeout；超时只能拒绝，不能假装终止成功。
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${name} 超时，无法确认进程已停止`)), timeout);
        }),
      ]);
      return result.stdout;
    } finally {
      clearTimeout(timer);
    }
  };

  const probe = async (): Promise<Map<number, number[]>> => {
    try {
      if (platform === "win32") {
        const stdout = await command("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
          "$ErrorActionPreference='Stop'; ConvertTo-Json -InputObject @(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId,ParentProcessId) -Compress"]);
        const { live, children } = windowsProcesses(stdout);
        return new Map(roots.map((root) => {
          const ancestors = known.get(root) ?? new Set([root]);
          const queue = [...ancestors];
          for (const parent of queue) {
            for (const child of children.get(parent) ?? []) {
              if (!ancestors.has(child)) { ancestors.add(child); queue.push(child); }
            }
          }
          known.set(root, ancestors);
          // 根进程必须参与验收；仅检查 descendants 会把仍活着的 shell 误判成清空。
          return [root, [...ancestors].filter((pid) => live.has(pid))];
        }));
      }
      // macOS / Linux 均使用 POSIX 进程组。空/畸形 ps 输出不能作为「无存活者」。
      const stdout = await command("ps", ["-axo", "pid=,pgid=,stat="]);
      const lines = stdout.trim().split("\n");
      if (!stdout.trim() || lines.some((line) => !/^\s*\d+\s+\d+\s+\S+\s*$/.test(line))) {
        throw new Error("Invalid POSIX process list");
      }
      return new Map(roots.map((root) => [root, parseGroupPids(stdout, root)]));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`无法确认 Agent 命令已停止，进程存活探测失败：${detail}`, { cause: error });
    }
  };

  if (platform === "win32") {
    // 先记录后代；shell 已退出时 taskkill /T 无法再从根找到它们。
    const before = await probe();
    const targets = new Set<number>();
    for (const root of roots) {
      const members = before.get(root) ?? [];
      for (const pid of members.includes(root) ? [root] : members) targets.add(pid);
    }
    await Promise.all([...targets].map(async (pid) => {
      try {
        await command("taskkill", ["/PID", String(pid), "/T", "/F"]);
      } catch (error) {
        terminationError ??= error;
      }
    }));
  } else {
    for (const root of roots) {
      try {
        kill(-root, "SIGKILL");
      } catch (error) {
        // ESRCH 或命令报错后仍要探测；只有确认整组已消失才能成功。
        terminationError ??= error;
      }
    }
  }

  // 终止动作只发一次；随后只做验收，不重放工具或自动重试副作用。
  for (;;) {
    const remaining = [...new Set([...(await probe()).values()].flat())];
    if (!remaining.length) return;
    const timeLeft = deadline - Date.now();
    if (timeLeft <= 0) {
      const detail = terminationError instanceof Error ? `：${terminationError.message}` : "";
      throw new Error(`Agent 命令清理未完成，仍有存活进程 ${remaining.join(", ")}${detail}`, { cause: terminationError });
    }
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(POLL_MS, timeLeft)));
    if (Date.now() >= deadline) {
      const detail = terminationError instanceof Error ? `：${terminationError.message}` : "";
      throw new Error(`Agent 命令清理未完成，仍有存活进程 ${remaining.join(", ")}${detail}`, { cause: terminationError });
    }
  }
}

/** 解析 `ps -axo pid=,pgid=,stat=` 输出，取指定进程组内存活（非僵尸）的 pid */
export function parseGroupPids(stdout: string, pgid: number): number[] {
  const pids: number[] = [];
  for (const line of stdout.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)$/);
    if (!match) {
      continue;
    }
    const pid = Number(match[1]);
    const group = Number(match[2]);
    const stat = match[3] ?? "";
    if (group === pgid && !stat.startsWith("Z")) {
      pids.push(pid);
    }
  }
  return pids;
}
