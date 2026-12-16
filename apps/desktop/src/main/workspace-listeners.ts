import { execFile } from "node:child_process";
import { open, readlink } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { promisify } from "node:util";
import { managedServiceCommandWords } from "./managed-services-identity";

/** Transient main-process evidence only. Never log, persist or send argv to the renderer. */
export interface WorkspaceListener {
  pid: number;
  ports: number[];
  cwd?: string;
  argv: string[];
}

type Command = (name: string, args: readonly string[]) => Promise<{ stdout: string }>;
interface ListenerOptions {
  platform?: NodeJS.Platform;
  exec?: Command;
  /** A parent repository may launch a child app. Admit the exact cwd, never the whole checkout. */
  repositoryRoots?: ReadonlySet<string>;
  linuxCwd?: (pid: number) => Promise<string>;
  linuxArgv?: (pid: number) => Promise<string[]>;
}

const run = promisify(execFile);
function inspectionCommands(): Command {
  const deadline = Date.now() + 4000;
  return async (name, args) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error("Listener inspection timed out.");
    try {
      return await run(name, [...args], { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true, killSignal: "SIGKILL" });
    } catch (error) {
      // A requested PID may exit between samples. lsof and ps then return 1 even with valid rows.
      const result = error as { code?: number; stdout?: string; stderr?: string };
      if ((name === "lsof" || name === "ps") && result.code === 1 && typeof result.stdout === "string" && (result.stdout || !result.stderr))
        return { stdout: result.stdout };
      throw error;
    }
  };
}

/** Shared socket parser. An explicit port set requests strict managed-process ownership evidence. */
export async function posixTcpOwners(platform: NodeJS.Platform, command: Command, ports?: ReadonlySet<number>) {
  const owners = new Map<number, number[]>();
  const wanted = (port: number) => Number.isInteger(port) && port > 0 && port <= 65535 && (!ports || ports.has(port));
  // Linux ss includes all owners of shared TCP sockets. Unreadable unrelated rows are common.
  if (platform === "linux") {
    const result = await command("ss", ["-H", "-ltnp"]).catch(() => null);
    if (result) {
      for (const line of result.stdout.split("\n")) {
        const local = line.trim().split(/\s+/)[3];
        const port = Number(/:(\d+)$/.exec(local ?? "")?.[1]);
        if (!wanted(port)) continue;
        const pids = [...line.matchAll(/pid=(\d+)/g)].map(match => Number(match[1]));
        if (!pids.length) {
          if (ports) throw new Error("Listening socket process identity is unavailable (ss permissions).");
          continue;
        }
        owners.set(port, [...(owners.get(port) ?? []), ...pids]);
      }
      return owners;
    }
  }
  // macOS and minimal Linux distributions use lsof. Only discovery restricts results to this user.
  const filter = ports ? [...ports].map(port => `-iTCP:${port}`) : ["-iTCP"];
  if (!ports && process.getuid) filter.push("-u", String(process.getuid()));
  const { stdout } = await command("lsof", ["-nP", "-a", ...filter, "-sTCP:LISTEN", "-Fpn"]);
  let pid: number | undefined;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid lsof process identity.");
    }
    if (!line.startsWith("n")) continue;
    const port = Number(/:(\d+)$/.exec(line)?.[1]);
    if (!wanted(port)) continue;
    if (!pid) throw new Error("Listening socket has no process identity.");
    owners.set(port, [...(owners.get(port) ?? []), pid]);
  }
  return owners;
}

function inProjects(path: string, projects: readonly string[], paths: typeof posix) {
  if (!paths.isAbsolute(path)) return false;
  // A drive-relative Windows path (such as \app\main.js) is ambiguous without the process cwd.
  if (paths === win32 && !/^(?:[a-z]:|[\\/]{2})/i.test(path)) return false;
  return projects.some(root => {
    const rel = paths.relative(root, path);
    return rel !== ".." && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel);
  });
}

async function macListeners(listeners: Map<number, number[]>, includeCwd: (cwd: string) => boolean, command: Command) {
  // lsof reports cwd in one batch, including spaces. Only inspect argv of in-scope listeners.
  const { stdout } = await command("lsof", ["-a", "-p", [...listeners.keys()].join(","), "-d", "cwd", "-Fpcn"]);
  const dirs = new Map<number, string>();
  const commands = new Map<number, string[]>();
  let pid = 0;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (line.startsWith("c") && line.length > 1) commands.set(pid, [line.slice(1)]);
    if (line.startsWith("n") && listeners.has(pid) && includeCwd(line.slice(1))) dirs.set(pid, line.slice(1));
  }
  if (!dirs.size) return [];
  // If ps is restricted, keep only the executable name observed alongside the actual cwd.
  const args = await command("ps", ["-ww", "-p", [...dirs.keys()].join(","), "-o", "pid=", "-o", "args="]).catch(() => ({ stdout: "" }));
  const rows: WorkspaceListener[] = [];
  for (const line of args.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const id = Number(match[1]);
    const cwd = dirs.get(id);
    if (!cwd) continue;
    // ps flattens argument boundaries. Preserve known absolute roots and runtime paths with spaces.
    const protect = (value: string) => value.replaceAll(" ", "\0");
    const text = match[2]!.replaceAll(cwd, () => protect(cwd))
      .replace(/^\/.*?\/(?:node|java|python[\d.]*)(?=\s)/, protect);
    const argv = managedServiceCommandWords(text)?.map(word => word.replaceAll("\0", " "));
    if (argv?.length) commands.set(id, argv);
  }
  for (const [id, cwd] of dirs) {
    const argv = commands.get(id);
    if (argv) rows.push({ pid: id, ports: listeners.get(id)!, cwd, argv });
  }
  return rows;
}

async function linuxArgv(pid: number) {
  // /proc pseudo-files have no useful stat size. Never interpret a truncated argument list.
  const file = await open(`/proc/${pid}/cmdline`, "r");
  try {
    const buffer = Buffer.alloc(256 * 1024);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead === buffer.length || buffer[bytesRead - 1] !== 0) return [];
    return buffer.toString("utf8", 0, bytesRead - 1).split("\0");
  } finally { await file.close(); }
}

async function windowsListeners(projects: readonly string[], command: Command) {
  // Windows has no authoritative cwd in CIM. Restrict command lines to listening PIDs.
  const script = [
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
    "$ports=@{}",
    "Get-NetTCPConnection -State Listen | ForEach-Object { $ports[[int]$_.OwningProcess] += @($_.LocalPort) }",
    "$filter=($ports.Keys | ForEach-Object { 'ProcessId=' + $_ }) -join ' OR '",
    "if (!$filter) { '[]'; exit }",
    "$rows=@(Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,CommandLine | ForEach-Object { " +
      "[pscustomobject]@{ pid=$_.ProcessId; ports=@($ports[[int]$_.ProcessId]); args=$_.CommandLine } })",
    "ConvertTo-Json -InputObject $rows -Depth 3 -Compress",
  ].join("; ");
  const { stdout } = await command("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
  const parsed: unknown = JSON.parse(stdout.replace(/^\uFEFF/, ""));
  if (!Array.isArray(parsed)) throw new Error("Invalid local service inventory.");
  const results: WorkspaceListener[] = [];
  for (const item of parsed) {
    if (!Number.isSafeInteger(item?.pid) || item.pid <= 0 || !Array.isArray(item.ports) || typeof item.args !== "string") continue;
    const ports = [...new Set<number>(item.ports.filter((port: number) => Number.isInteger(port) && port > 0 && port <= 65535))].sort((a, b) => a - b);
    // Preserve quoted paths and classpaths. No arguments are interpreted by a shell.
    const argv = (item.args as string).match(/(?:[^\s"]+|"[^"]*")+/g)?.map(word => word.replaceAll('"', ""));
    if (!ports.length || !argv?.some(word => word.split(";").some(path => inProjects(path, projects, win32)))) continue;
    results.push({ pid: item.pid, ports, argv });
  }
  return results;
}

/** The caller supplies canonical project paths from the workspace catalog. This never connects to a port. */
export async function listWorkspaceListeners(projectPaths: readonly string[], options: ListenerOptions = {}): Promise<WorkspaceListener[]> {
  const platform = options.platform ?? process.platform;
  const projects = projectPaths.filter((platform === "win32" ? win32 : posix).isAbsolute);
  if (!projects.length) return [];
  const command = options.exec ?? inspectionCommands();
  try {
    if (platform === "win32") return await windowsListeners(projects, command);
    if (platform !== "darwin" && platform !== "linux") return [];
    const owners = await posixTcpOwners(platform, command);
    const listeners = new Map<number, number[]>();
    for (const [port, pids] of owners) {
      for (const pid of new Set(pids)) {
        if (Number.isSafeInteger(pid) && pid > 0) listeners.set(pid, [...(listeners.get(pid) ?? []), port]);
      }
    }
    for (const ports of listeners.values()) ports.sort((a, b) => a - b);
    if (!listeners.size) return [];
    const includeCwd = (cwd: string) => options.repositoryRoots?.has(cwd) || inProjects(cwd, projects, posix);
    if (platform === "darwin") return await macListeners(listeners, includeCwd, command);
    const rows: WorkspaceListener[] = [];
    for (const [pid, ports] of listeners) {
      try {
        const cwd = await (options.linuxCwd?.(pid) ?? readlink(`/proc/${pid}/cwd`));
        if (!includeCwd(cwd)) continue;
        const argv = await (options.linuxArgv ?? linuxArgv)(pid);
        if (argv.length) rows.push({ pid, ports, cwd, argv });
      } catch { /* Individual /proc entries disappear or are private to another user. */ }
    }
    return rows;
  } catch {
    // execFile errors may include process arguments in stdout or stderr.
    throw new Error("Local service detection is unavailable.");
  }
}
