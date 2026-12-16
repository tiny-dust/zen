import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const options = { timeout: 3000, maxBuffer: 8 * 1024 * 1024, windowsHide: true };

type ProcessRow = { pid: number; parent: number; birth: number };
export interface ServiceOwner {
  pgid: number;
  startedAt: number;
  registeredAt: number;
  settledAt?: number;
  /** Cache identities, never bare PIDs: both shell and children can be recycled. */
  members: Map<number, number>;
}

function windowsRows(stdout: string): ProcessRow[] {
  const data: unknown = JSON.parse(stdout.replace(/^\uFEFF/, ""));
  if (!Array.isArray(data)) throw new Error("Invalid CIM process list");
  return data.map(item => {
    if (!item || !Number.isSafeInteger(item.ProcessId) || item.ProcessId < 0
      || !Number.isSafeInteger(item.ParentProcessId) || item.ParentProcessId < 0) {
      throw new Error("Invalid CIM process entry");
    }
    return { pid: item.ProcessId, parent: item.ParentProcessId, birth: item.CreatedMs };
  }).filter(row => row.pid !== 0); // Windows includes System Idle Process.
}

function descendants(rows: ProcessRow[], shellPid: number, known: number[]): number[] {
  const children = new Map<number, number[]>();
  const live = new Set<number>();
  for (const { pid, parent } of rows) {
    live.add(pid);
    const siblings = children.get(parent) ?? [];
    siblings.push(pid);
    children.set(parent, siblings);
  }
  const queue = [shellPid, ...known.filter(pid => pid !== shellPid && live.has(pid))];
  const visited = new Set(queue);
  for (const parent of queue) {
    for (const pid of children.get(parent) ?? []) {
      if (visited.has(pid)) continue;
      visited.add(pid);
      queue.push(pid);
    }
  }
  return [...visited].slice(1);
}

export function parseWindowsDescendantPids(stdout: string, shellPid: number, knownPids: number[] = []): number[] {
  return descendants(windowsRows(stdout), shellPid, knownPids);
}

/** One read-only snapshot per sweep. Empty/invalid scans are not evidence of exit. */
export async function serviceSnapshot(topology: "group" | "ancestry" = "group"): Promise<ProcessRow[]> {
  let rows: ProcessRow[];
  if (process.platform === "win32") {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; ConvertTo-Json -InputObject @(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId,ParentProcessId,@{Name='CreatedMs';Expression={if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }}}) -Compress"], options);
    rows = windowsRows(stdout);
  } else {
    // macOS and Linux: detached shell is process group leader. lstart has second resolution.
    const { stdout } = await execFileAsync("ps", ["-axo", topology === "ancestry" ? "pid=,ppid=,stat=,lstart=" : "pid=,pgid=,stat=,lstart="],
      { ...options, env: { ...process.env, LC_ALL: "C" } });
    rows = stdout.trim().split("\n").flatMap(line => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
      if (!match || !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2]))) {
        throw new Error("Invalid POSIX process list");
      }
      return match[3]!.startsWith("Z") ? [] : [{ pid: Number(match[1]), parent: Number(match[2]), birth: Date.parse(match[4]!) }];
    });
  }
  if (!rows.length || new Set(rows.map(row => row.pid)).size !== rows.length) throw new Error("Invalid process snapshot");
  return rows;
}

/** Reconstruct the live set from the registered spawn, never from a command name, port or renderer PID. */
export function serviceMembers(owner: ServiceOwner, rows: ProcessRow[]): Map<number, number> {
  const windows = process.platform === "win32";
  const root = owner.pgid;
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const shell = byPid.get(root);
  const earliest = windows ? owner.startedAt : Math.floor(owner.startedAt / 1000) * 1000;
  const known = [...owner.members].filter(([pid, birth]) => byPid.get(pid)?.birth === birth).map(([pid]) => pid);
  const active = owner.settledAt === undefined;
  // A live detached POSIX shell must lead its own process group.
  if (active && shell && !windows && shell.parent !== root) throw new Error("无法核实进程组归属");
  const candidates = windows ? descendants(rows, root, known) : rows.filter(row => row.parent === root).map(row => row.pid);
  if (windows && active && shell) candidates.unshift(root);
  const members = new Map<number, number>();
  for (const pid of candidates) {
    if (!active && pid === root) continue;
    const { birth, parent } = byPid.get(pid)!;
    if (pid <= 1 || pid === process.pid || !Number.isSafeInteger(birth) || birth < earliest
      || (pid === root && birth > owner.registeredAt)
      || (owner.members.has(pid) && owner.members.get(pid) !== birth)) {
      throw new Error("无法核实进程归属，PID 可能已复用");
    }
    if (windows && pid !== root && !known.includes(pid)) {
      // CIM keeps the original PPID after exit; never adopt children of a recycled parent.
      const parentBirth = byPid.get(parent)?.birth;
      if ((parent === root && owner.settledAt !== undefined && birth > owner.settledAt)
        || (parentBirth !== undefined && birth < parentBirth)) throw new Error("无法核实父进程归属");
    }
    members.set(pid, birth);
  }
  if (!windows && members.size && !active && (shell || !known.some(pid => members.has(pid))
      && ![...members.values()].some(birth => birth <= owner.settledAt!))) {
    throw new Error("无法核实进程组归属");
  }
  return members;
}

export async function signalServiceMembers(pids: number[], force: boolean): Promise<void> {
  if (process.platform === "win32") {
    // /T would include descendants not present in the verified snapshot. Console apps
    // can reject a graceful request; the caller must still verify exit before reporting success.
    await execFileAsync("taskkill", [...pids.flatMap(pid => ["/PID", String(pid)]), ...(force ? ["/F"] : [])], options)
      .catch(() => undefined);
    return;
  }
  for (const pid of pids) {
    try { process.kill(pid, force ? "SIGKILL" : "SIGTERM"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
}
