import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { readFile, readlink, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer, connect } from "node:net";
import { createSocket } from "node:dgram";
import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import * as pty from "@lydell/node-pty";
import { probeAgentCommandPids, resolveDefaultShell } from "@vela/tools-terminal";
import { trackManagedProcess } from "./managed-services-control";
import type { ManagedServiceDefinition } from "@vela/shared";
import type { ManagedServiceObservation, ManagedServiceProcess } from "./managed-services";
import { cliExecutionEnv } from "./cli-env";
import { posixTcpOwners } from "./workspace-listeners";
import { managedServiceCommandWords, managedServiceRuntimeIdentity } from "./managed-services-identity";

/** Main-owned groups are independent of the user terminal and Agent session lifetimes. */
export function spawnManagedService(definition: ManagedServiceDefinition, cwd: string, interactive = false): Promise<ManagedServiceProcess> {
  return new Promise((resolve, reject) => {
    const shell = resolveDefaultShell();
    // Windows uses its native command processor; macOS/Linux use the user's login shell.
    const args = process.platform === "win32" ? ["/d", "/s", "/c", definition.command] : [...shell.args, "-c", definition.command];
    const env = cliExecutionEnv(shell.path);
    const output = new EventEmitter();
    const startedAt = Date.now();
    if (interactive) {
      // cmd /s strips the outer quotes. Preserve inner quotes verbatim instead of
      // letting ConPTY escape them for a C argv parser. POSIX forkpty owns its group.
      const argv = process.platform === "win32" ? `/d /s /c "${definition.command}"` : args;
      const term = pty.spawn(shell.path, argv, { cwd, env, name: "xterm-256color", cols: 90, rows: 24 });
      const child = Object.assign(new EventEmitter(), {
        pid: term.pid, output,
        write: (data: string) => term.write(data),
        resize: (cols: number, rows: number) => term.resize(cols, rows),
      });
      // @lydell/node-pty exposes these underlying socket events outside the IPty typings.
      // On Windows pid is initially zero. Wait for the data pipe, not for the first
      // output: a silent process must still be cancellable via the normal tree cleanup.
      const socket = term as pty.IPty & Pick<EventEmitter, "on" | "once">;
      socket.on("error", (error: NodeJS.ErrnoException) => {
        // PTYs report EIO on normal close; the terminal handles transient EAGAIN.
        if (error.code === "EIO" || error.code === "EAGAIN") return;
        if (!child.pid) reject(error);
        else child.emit("error", error);
      });
      term.onData(data => output.emit("data", data));
      term.onExit(({ exitCode, signal }) => {
        if (!child.pid) reject(new Error(`服务终端连接失败（退出码 ${exitCode}）`));
        else child.emit("exit", signal ? null : exitCode);
      });
      if (child.pid) resolve(trackManagedProcess(child, startedAt));
      else socket.once("ready_datapipe", () => {
        child.pid = term.pid;
        if (child.pid) resolve(trackManagedProcess(child, startedAt));
        else reject(new Error("服务终端未能启动"));
      });
      return;
    }
    const child = spawn(shell.path, args, { cwd, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env });
    // Decode the streams independently so split multi-byte log characters survive pipe reads.
    child.stdout.setEncoding("utf8").on("data", data => output.emit("data", data));
    child.stderr.setEncoding("utf8").on("data", data => output.emit("data", data));
    const failed = (error: Error) => reject(error);
    child.once("error", failed);
    child.once("spawn", () => {
      child.removeListener("error", failed);
      // Keep exit/error events on the real child so no future log is associated by session recency.
      resolve(trackManagedProcess(Object.assign(child, { output }) as ManagedServiceProcess, startedAt));
    });
  });
}

async function tcpBindable(port: number, host: string): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL"));
    server.listen({ host, port, exclusive: true, ...(host === "::" ? { ipv6Only: true } : {}) }, () => server.close(() => resolve(true)));
  });
}
async function udpBindable(port: number, ipv6: boolean): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createSocket({ type: ipv6 ? "udp6" : "udp4", ...(ipv6 ? { ipv6Only: true } : {}) });
    socket.once("error", (error: NodeJS.ErrnoException) => { socket.close(); resolve(error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL"); });
    socket.bind({ address: ipv6 ? "::" : "0.0.0.0", port, exclusive: true }, () => socket.close(() => resolve(true)));
  });
}
/** Numeric recipe ports conservatively reserve both transports and both wildcard address families. */
export async function managedServicePortAvailable(port: number): Promise<boolean> {
  // macOS can allow a wildcard bind alongside an existing loopback-only listener.
  // Probe loopback as well as exclusive binds; never infer that bind success proves absence.
  if ((await Promise.all([tcpHealthy(port, "127.0.0.1", 300), tcpHealthy(port, "::1", 300)])).some(Boolean)) return false;
  const results = await Promise.all([tcpBindable(port, "0.0.0.0"), tcpBindable(port, "::"), udpBindable(port, false), udpBindable(port, true)]);
  return results.every(Boolean);
}
function tcpHealthy(port: number, host: string, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host, port });
    let settled = false;
    const finish = (healthy: boolean) => { if (settled) return; settled = true; clearTimeout(timer); socket.destroy(); resolve(healthy); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(true)); socket.once("error", () => finish(false));
  });
}
function httpHealthy(url: string, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const protocol = new URL(url).protocol;
    let settled = false;
    const finish = (healthy: boolean) => { if (settled) return; settled = true; clearTimeout(timer); request.destroy(); resolve(healthy); };
    const request = (protocol === "https:" ? requestHttps : requestHttp)(url, { method: "GET" }, response => {
      response.resume(); finish(response.statusCode !== undefined && response.statusCode >= 200 && response.statusCode < 400);
    });
    // Absolute deadline also covers DNS, TLS and a server that trickles bytes forever.
    const timer = setTimeout(() => finish(false), timeoutMs);
    request.on("error", () => finish(false)); request.end();
  });
}
export async function probeManagedService(definition: ManagedServiceDefinition, timeoutMs: number): Promise<boolean> {
  const health = definition.health;
  if (health?.type === "http") return httpHealthy(health.url!, timeoutMs);
  const ports = health?.port ? [health.port] : definition.ports;
  if (!ports.length) return true;
  // A dev server bound to localhost may listen on IPv6 only. Preserve explicit
  // address constraints and keep both loopback probes under one time budget.
  const hosts = health?.host && health.host !== "localhost" ? [health.host] : ["127.0.0.1", "::1"];
  const results = await Promise.all(ports.map(async port =>
    (await Promise.all(hosts.map(host => tcpHealthy(port, host, timeoutMs)))).some(Boolean)));
  return results.every(Boolean);
}
export { terminateManagedService } from "./managed-services-control";


const execFileAsync = promisify(execFile);
/** Bounded startup evidence. A non-Git service remains usable with an explicit unknown version. */
export async function managedServiceRepositoryVersion(path: string) {
  try {
    const { stdout } = await execFileAsync("git", ["-C", path, "status", "--porcelain=v1", "--branch", "--untracked-files=normal"], {
      timeout: 3000, maxBuffer: 512 * 1024, windowsHide: true, env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
    });
    const { stdout: head } = await execFileAsync("git", ["-C", path, "rev-parse", "HEAD"], { timeout: 3000, maxBuffer: 1024, windowsHide: true });
    const lines = stdout.trimEnd().split("\n");
    const branch = lines[0]?.replace(/^## /, "").split("...")[0];
    return { branch, head: head.trim(), dirty: lines.slice(1).some(Boolean) };
  } catch (error) {
    // Ordinary directories and hosts without Git have no branch metadata.
    const result = error as { code?: string | number; stderr?: string };
    if (result.code === "ENOENT" || (result.code === 128 && /^fatal: not a git repository/m.test(result.stderr ?? ""))) return {};
    return { error: error instanceof Error ? error.message : String(error) };
  }
}


interface ManagedPortOwnershipOptions {
  platform?: NodeJS.Platform;
  exec?: (command: string, args: readonly string[], options: { timeout: number; maxBuffer: number; windowsHide: boolean; killSignal: NodeJS.Signals }) => Promise<{ stdout: string }>;
}
async function boundedInspection<T>(inspect: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([inspect(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Listening PID verification timed out.")), 2050);
    })]);
  } finally { clearTimeout(timer); }
}
async function serviceListenerInventory(definition: ManagedServiceDefinition, options: ManagedPortOwnershipOptions) {
  const ports = new Set(definition.ports);
  if (definition.health?.port) ports.add(definition.health.port);
  if (definition.health?.type === "http") {
    const url = new URL(definition.health.url!); ports.add(Number(url.port || (url.protocol === "https:" ? 443 : 80)));
  }

  const platform = options.platform ?? process.platform;
  const deadline = Date.now() + 2000;
  const execute = options.exec ?? (async (command, args, commandOptions) => execFileAsync(command, [...args], commandOptions));
  const command = async (name: string, args: readonly string[]) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error("Listening PID verification timed out.");
    return execute(name, args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true, killSignal: "SIGKILL" });
  };
  const listeners = async (): Promise<Map<number, number[]>> => {
    if (platform === "win32") {
      const { stdout } = await command("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; ConvertTo-Json -InputObject @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Select-Object LocalPort,OwningProcess) -Compress"]);
      const rows: unknown = JSON.parse(stdout.replace(/^\uFEFF/, "")); if (!Array.isArray(rows)) throw new Error("Invalid Windows listening socket inventory.");
      const owners = new Map<number, number[]>();
      for (const row of rows) {
        if (!row || typeof row !== "object" || !("LocalPort" in row) || !("OwningProcess" in row) || typeof row.LocalPort !== "number" || typeof row.OwningProcess !== "number" || !Number.isSafeInteger(row.LocalPort) || !Number.isSafeInteger(row.OwningProcess) || row.OwningProcess <= 0) throw new Error("Invalid Windows listener process identity.");
        if (ports.has(row.LocalPort)) owners.set(row.LocalPort, [...(owners.get(row.LocalPort) ?? []), row.OwningProcess]);
      }
      return owners;
    }
    return posixTcpOwners(platform, command, ports);
  };
  return { ports, platform, command, owners: await listeners() };
}

/** Connection success is insufficient: auto-port fallback must not borrow an unrelated listener's health. */
export async function verifyManagedServicePortOwnership(
  definition: ManagedServiceDefinition, rootPid: number, known: Set<number>, options: ManagedPortOwnershipOptions = {},
): Promise<boolean> {
  if (!definition.ports.length && !definition.health) return true;
  return boundedInspection(async () => {
    const { ports, owners, platform, command } = await serviceListenerInventory(definition, options);
    const members = await probeAgentCommandPids(rootPid, known, { platform, exec: command });
    const owned = new Set(members);
    return [...ports].every(port => { const pids = owners.get(port); return pids?.length && pids.every(pid => owned.has(pid)); });
  });
}

/** Read-only adoption requires exact canonical cwd and process birth evidence for every listener. */
export async function observeExistingManagedService(
  definition: ManagedServiceDefinition, options: ManagedPortOwnershipOptions = {},
): Promise<ManagedServiceObservation | null> {
  if (!definition.trusted || definition.sourcePolicy !== "runtime" || !definition.ports.length) return null;
  const platform = options.platform ?? process.platform;
  // Windows exposes listener PIDs but no reliable current working directory. Refuse adoption
  // rather than infer source from a command line or executable shared by unrelated repositories.
  if (platform === "win32") return null;
  try {
    return await boundedInspection(async () => {
      const { ports, owners, command } = await serviceListenerInventory(definition, options);
      if (![...ports].every(port => owners.get(port)?.length)) return null;
      const pids = [...new Set([...owners.values()].flat())].sort((a, b) => a - b);
      const cwd = await realpath(resolve(definition.repositoryPath, definition.cwd ?? "."));
      const identities: string[] = [];
      let version: ManagedServiceObservation["version"];
      for (const pid of pids) {
        let processCwd: string;
        if (platform === "darwin") {
          // lsof field output preserves spaces in paths and does not expose process arguments.
          const { stdout } = await command("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
          const paths = stdout.split("\n").filter(line => line.startsWith("n")).map(line => line.slice(1));
          if (paths.length !== 1) return null;
          processCwd = await realpath(paths[0]!);
        } else if (platform === "linux") {
          // /proc is authoritative for the live process cwd; permission failures refuse adoption.
          processCwd = await realpath(await readlink(`/proc/${pid}/cwd`));
        } else return null;
        if (processCwd !== cwd) return null;
        const argumentsText = platform === "linux" ? await readFile(`/proc/${pid}/cmdline`, "utf8")
          : (await command("ps", ["-p", String(pid), "-o", "args="])).stdout.trim();
        const processWords = platform === "linux" ? argumentsText.split("\0").filter(Boolean) : managedServiceCommandWords(argumentsText);
        if (!processWords) return null;
        const runtime = await managedServiceRuntimeIdentity(definition, cwd, processWords, async jar =>
          (await command("unzip", ["-p", jar, "META-INF/MANIFEST.MF"])).stdout);
        if (!runtime) return null;
        if (runtime.version) version = runtime.version;
        const { stdout } = await command("ps", ["-p", String(pid), "-o", "pid=", "-o", "lstart="]);
        const birth = stdout.trim().replace(/\s+/g, " ");
        if (!birth.startsWith(`${pid} `) || birth.length < String(pid).length + 10) return null;
        identities.push(JSON.stringify({ birth, runtime: runtime.identity }));
      }
      return { pids, identity: JSON.stringify({ cwd, identities }), ...(version ? { version } : {}) };
    });
  } catch { return null; }
}
