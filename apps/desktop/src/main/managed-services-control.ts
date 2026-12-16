import { setTimeout as sleep } from "node:timers/promises";
import { serviceMembers, serviceSnapshot, signalServiceMembers } from "./agent-service-processes";
import type { ManagedServiceProcess } from "./managed-services";

/** Stored in the main-process snapshot, never supplied by a control request. */
export interface ManagedProcessIdentity {
  pgid: number;
  startedAt: number;
  registeredAt: number;
  settledAt?: number;
  members: [number, number][];
}
export class ManagedStopTimeout extends Error {
  constructor() { super("服务未在等待时间内退出。请确认是否强制停止该实例。"); }
}
export interface StopOptions {
  force?: boolean;
  identities?: ManagedProcessIdentity[];
  snapshot?: typeof serviceSnapshot;
  signal?: typeof signalServiceMembers;
  waitMs?: number;
}

const safe = (pid: number) => Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid;
const live = new WeakSet<ManagedProcessIdentity>();

/** Register synchronously at spawn. A short-lived shell can exit before the first snapshot. */
export function trackManagedProcess(child: ManagedServiceProcess, startedAt: number): ManagedServiceProcess {
  const identity: ManagedProcessIdentity = { pgid: child.pid, startedAt, registeredAt: Date.now(), members: [] };
  child.identity = identity;
  live.add(identity);
  child.once("exit", () => { identity.settledAt = Date.now(); });
  return child;
}

/** POSIX uses detached process groups; Windows uses CIM creation times and parent links.
 * A recovered group needs a surviving birth witness, not just a reusable PID/PGID. */
export async function inspectManagedProcesses(identities: ManagedProcessIdentity[], snapshot = serviceSnapshot): Promise<number[]> {
  const pending = new Set(identities.filter(identity => identity.settledAt === undefined));
  const rows = await snapshot();
  if (!rows.length) throw new Error("无法核实服务进程列表");
  const targets = new Set<number>();
  for (const identity of identities) {
    if (!safe(identity.pgid) || !Number.isSafeInteger(identity.startedAt) || !Number.isSafeInteger(identity.registeredAt)
      || identity.startedAt > identity.registeredAt) throw new Error("服务进程身份无效");
    const previous = new Map(identity.members);
    const leader = rows.find(row => row.pid === identity.pgid);
    if (leader && previous.has(leader.pid) && previous.get(leader.pid) !== leader.birth) {
      throw new Error("服务启动进程身份已变化，未发送信号");
    }
    if (leader && identity.settledAt !== undefined) {
      // ps/CIM may have sampled the leader before exit arrived. Discard the
      // stale table before signalling or declaring success. Each leader can
      // transition only once; a subsequent sighting still fails closed.
      if (pending.has(identity)) return inspectManagedProcesses(identities, snapshot);
      throw new Error("服务启动进程身份已变化，未发送信号");
    }
    const members = serviceMembers({ ...identity, members: previous }, rows);
    if (members.size && !live.has(identity) && ![...members].some(([pid, birth]) => previous.get(pid) === birth)) {
      throw new Error("无法核实恢复实例的进程创建时间，未发送信号");
    }
    for (const [pid, birth] of members) {
      if (!safe(pid) || !Number.isSafeInteger(birth) || targets.has(pid)) throw new Error("服务进程归属不明确");
      targets.add(pid);
    }
    if (members.size) identity.members = [...members];
  }
  return [...targets];
}

/** One bounded verification loop for single stops and application shutdown. No automatic escalation. */
export async function terminateManagedService(pids: readonly number[], options: StopOptions = {}): Promise<void> {
  const identities = options.identities ?? [];
  if (!identities.length || identities.length !== pids.length || identities.some((identity, i) => identity.pgid !== pids[i])) {
    throw new Error("缺少受管服务启动凭据，未发送停止信号");
  }
  const inspect = () => inspectManagedProcesses(identities, options.snapshot);
  const targets = await inspect();
  if (!targets.length) return;
  await (options.signal ?? signalServiceMembers)(targets, options.force === true);
  const deadline = Date.now() + (options.waitMs ?? 3000);
  do {
    if (!(await inspect()).length) return;
    if (Date.now() >= deadline) break;
    await sleep(100);
  } while (true);
  if (options.force) throw new Error("强制停止后仍无法确认服务已退出，已保留占用");
  throw new ManagedStopTimeout();
}
