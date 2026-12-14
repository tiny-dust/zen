import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ManagedServiceDefinition } from "@vela/shared";
import type { ManagedServiceObservation } from "./managed-services";
import { managedServicePortAvailable, observeExistingManagedService } from "./managed-services-process";

const exec = promisify(execFile);
interface ControlOptions {
  observe?: typeof observeExistingManagedService;
  portAvailable?: typeof managedServicePortAvailable;
  sameProcess?: (pid: number, observation: ManagedServiceObservation) => Promise<boolean>;
  signal?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  graceMs?: number;
  forceMs?: number;
}
function sameObservation(a: ManagedServiceObservation | null, b: ManagedServiceObservation): boolean {
  return !!a && a.identity === b.identity && a.pids.length === b.pids.length && a.pids.every((pid, index) => pid === b.pids[index]);
}
function expectedBirth(pid: number, observation: ManagedServiceObservation): string {
  const value: unknown = JSON.parse(observation.identity);
  if (!value || typeof value !== "object" || !("identities" in value) || !Array.isArray(value.identities)) throw new Error("缺少进程身份凭据，未发送停止信号");
  for (const item of value.identities) {
    if (typeof item !== "string") continue;
    const identity: unknown = JSON.parse(item);
    if (identity && typeof identity === "object" && "birth" in identity && typeof identity.birth === "string" && identity.birth.startsWith(`${pid} `)) return identity.birth;
  }
  throw new Error("缺少进程出生凭据，未发送停止信号");
}
async function sameNativeProcess(pid: number, observation: ManagedServiceObservation): Promise<boolean> {
  // macOS/Linux use the same birth evidence as the read-only observer. Windows
  // currently cannot establish cwd evidence and therefore never grants this path.
  if (process.platform === "win32") throw new Error("当前系统无法核实外部进程身份，请使用原启动器停止服务");
  const birth = expectedBirth(pid, observation);
  try { process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw new Error("无法核实外部进程状态，保留当前进程");
  }
  try {
    const { stdout } = await exec("ps", ["-p", String(pid), "-o", "pid=", "-o", "lstart="], { windowsHide: true, timeout: 1000, maxBuffer: 4096 });
    return stdout.trim().replace(/\s+/g, " ") === birth;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === 1 && "stdout" in error && error.stdout === "") return false;
    throw new Error("进程身份检查未完成，未继续终止或启动替代进程");
  }
}

/** Only explicit service controls call this. Release/shutdown never signal external PIDs. */
export async function terminateObservedManagedService(
  definition: ManagedServiceDefinition,
  observation: ManagedServiceObservation,
  options: ControlOptions = {},
): Promise<void> {
  const observe = options.observe ?? observeExistingManagedService;
  const available = options.portAvailable ?? managedServicePortAvailable;
  const sameProcess = options.sameProcess ?? sameNativeProcess;
  const signal = options.signal ?? ((pid, value) => { process.kill(pid, value); });
  const sleep = options.sleep ?? delay;
  const now = options.now ?? Date.now;
  if (!observation.pids.length || observation.pids.some(pid => !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid)) throw new Error("外部进程目标无效，未发送停止信号");
  if (!sameObservation(await observe(definition), observation)) throw new Error("服务进程身份已变化，请刷新后再操作；未停止或重复启动服务");
  for (const pid of observation.pids) {
    if (!await sameProcess(pid, observation)) throw new Error("服务进程身份已变化，未发送停止信号");
  }
  const send = async (kind: "SIGTERM" | "SIGKILL") => {
    for (const pid of observation.pids) {
      if (!await sameProcess(pid, observation)) continue;
      try { signal(pid, kind); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
  };
  const stopped = async () => {
    if ((await Promise.all(observation.pids.map(pid => sameProcess(pid, observation)))).some(Boolean)) return false;
    if (!(await Promise.all(definition.ports.map(port => available(port)))).every(Boolean)) throw new Error("原进程已退出，但端口已被启动器或其它进程重新占用；未重复启动服务");
    return true;
  };
  const wait = async (ms: number) => {
    const deadline = now() + ms;
    do {
      if (await stopped()) return true;
      await sleep(100);
    } while (now() < deadline);
    return false;
  };
  await send("SIGTERM");
  if (await wait(options.graceMs ?? 3000)) return;
  // Never signal a replacement process or an unverified draining process. An
  // escalation requires the original runtime, birth and listeners to still match.
  if (!sameObservation(await observe(definition), observation)) throw new Error("进程停止尚未确认，未发送进一步信号或重复启动服务");
  await send("SIGKILL");
  if (!await wait(options.forceMs ?? 2000)) throw new Error("进程退出尚未确认，请稍后刷新；其它服务和普通工具可继续使用");
}
