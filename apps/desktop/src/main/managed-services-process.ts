import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { readFile, readlink, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer, connect } from "node:net";
import { createSocket } from "node:dgram";
import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import { probeAgentCommandPids, resolveDefaultShell, terminateAgentCommands } from "@zen/tools-terminal";
import type { ManagedServiceDefinition } from "@zen/shared";
import type { ManagedServiceObservation, ManagedServiceProcess } from "./managed-services";
import { cliExecutionEnv } from "./cli-env";
import { managedServiceCommandWords, managedServiceRuntimeIdentity } from "./managed-services-identity";

/** Main-owned detached groups are deliberately unrelated to Agent/CLI/PTY process groups. */
export function spawnManagedService(definition: ManagedServiceDefinition, cwd: string): Promise<ManagedServiceProcess> {
  return new Promise((resolve, reject) => {
    const shell = resolveDefaultShell();
    // Windows uses its native command processor; macOS/Linux use the user's login shell.
    const args = process.platform === "win32" ? ["/d", "/s", "/c", definition.command] : [...shell.args, "-c", definition.command];
    const child = spawn(shell.path, args, { cwd, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: cliExecutionEnv(shell.path) });
    const output = new EventEmitter();
    child.stdout.on("data", data => output.emit("data", data));
    child.stderr.on("data", data => output.emit("data", data));
    const failed = (error: Error) => reject(error);
    child.once("error", failed);
    child.once("spawn", () => {
      child.removeListener("error", failed);
      // Keep exit/error events on the real child so no future log is associated by session recency.
      resolve(Object.assign(child, { output }) as ManagedServiceProcess);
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
  return (await Promise.all(ports.map(port => tcpHealthy(port, health?.host ?? "127.0.0.1", timeoutMs)))).every(Boolean);
}
export const terminateManagedService = terminateAgentCommands;


const execFileAsync = promisify(execFile);
/** Bounded startup evidence. A non-Git service remains usable with an explicit unknown version. */
export async function managedServiceRepositoryVersion(path: string) {
  try {
    const { stdout } = await execFileAsync("git", ["-C", path, "status", "--porcelain=v1", "--branch", "--untracked-files=normal"], { timeout: 3000, maxBuffer: 512 * 1024, windowsHide: true });
    const { stdout: head } = await execFileAsync("git", ["-C", path, "rev-parse", "HEAD"], { timeout: 3000, maxBuffer: 1024, windowsHide: true });
    const lines = stdout.trimEnd().split("\n");
    const branch = lines[0]?.replace(/^## /, "").split("...")[0];
    return { branch, head: head.trim(), dirty: lines.slice(1).some(Boolean) };
  } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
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
  const lsof = async (): Promise<Map<number, number[]>> => {
    const { stdout } = await command("lsof", ["-nP", "-a", ...[...ports].map(port => `-iTCP:${port}`), "-sTCP:LISTEN", "-Fpn"]);
    const owners = new Map<number, number[]>(); let pid: number | undefined;
    for (const line of stdout.split("\n")) {
      if (line.startsWith("p")) { pid = Number(line.slice(1)); if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid lsof process identity."); }
      if (line.startsWith("n")) {
        const port = Number(/:(\d+)$/.exec(line)?.[1]);
        if (ports.has(port)) { if (!pid) throw new Error("Listening socket has no process identity."); owners.set(port, [...(owners.get(port) ?? []), pid]); }
      }
    }
    return owners;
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
    if (platform === "darwin") return lsof();
    // Linux prefers ss; minimal distributions may instead supply lsof. Both absent fails closed.
    let stdout: string;
    try { ({ stdout } = await command("ss", ["-H", "-ltnp"])); }
    catch { return lsof(); }
    const owners = new Map<number, number[]>();
    for (const line of stdout.split("\n").filter(Boolean)) {
      const local = line.trim().split(/\s+/)[3]; const port = Number(/:(\d+)$/.exec(local ?? "")?.[1]);
      if (!ports.has(port)) continue;
      const pids = [...line.matchAll(/pid=(\d+)/g)].map(match => Number(match[1]));
      if (!pids.length) throw new Error("Listening socket process identity is unavailable (ss permissions).");
      owners.set(port, [...(owners.get(port) ?? []), ...pids]);
    }
    return owners;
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
