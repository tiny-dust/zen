import { randomUUID } from "node:crypto";

import type { ServicesAgentBridge } from "@vela/agent-core";
import type { AgentServiceInfo } from "@vela/shared";
import { serviceMembers, serviceSnapshot, signalServiceMembers, type ServiceOwner } from "./agent-service-processes";

export { parseGroupPids } from "@vela/tools-terminal";
export { parseWindowsDescendantPids } from "./agent-service-processes";

type StopResult = { ok: boolean; error?: string };
interface TrackedService extends ServiceOwner {
  id: string;
  sessionId: string;
  toolCallId?: string;
  command: string;
  label: string;
  cwd: string;
  output: string;
  stopping?: boolean;
  timedOut?: boolean;
}

/** 输出保留上限（字符）：够看启动日志与最近报错，不撑爆 IPC 载荷 */
const OUTPUT_TAIL_LIMIT = 8000;
const STOP_WAIT_MS = 2000;

/**
 * 从命令提炼展示名：去掉 `cd ... &&` / 环境变量前缀，丢弃参数里以 - 开头的项，
 * 最多保留 3 个 token；空结果回退命令原文切片。
 * 例：`cd ~/proj && pnpm run dev --host 0.0.0.0` → `pnpm run dev`
 */
export function serviceLabel(command: string): string {
  const lastSegment = command.split(/&&|\|\||;/).pop()?.trim() ?? command.trim();
  const withoutEnv = lastSegment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "");
  const tokens = withoutEnv.split(/\s+/).filter(Boolean);
  const meaningful = tokens.filter((token, index) => index === 0 || !token.startsWith("-"));
  const label = meaningful.slice(0, 3).join(" ");
  return label || command.trim().slice(0, 40);
}

/**
 * 长驻服务登记表（main 单例）：runTerminal spawn 时 track，settle 时检测进程组
 * 存活者；有则收集为长驻服务（dev server / watch 等），供右栏「服务」查看与关闭。
 * 进程组随命令自然结束则静默清除，不产生噪音。
 */
export class AgentServicesRegistry {
  private entries = new Map<number, TrackedService>();
  private broadcast: (channel: string, payload: unknown) => void = () => undefined;
  private sweepTimer: NodeJS.Timeout | null = null;
  /** 输出推送节流时间戳（appendOutput 高频调用时限制广播频率） */
  private lastOutputEmitAt = 0;

  setBroadcast(fn: (channel: string, payload: unknown) => void): void {
    this.broadcast = fn;
  }

  bridge(): ServicesAgentBridge {
    return {
      track: (request) => this.track(request),
      settle: (pid) => this.settle(pid),
    };
  }

  track(request: Parameters<ServicesAgentBridge["track"]>[0]): void {
    if (!Number.isSafeInteger(request.pid) || request.pid <= 1 || request.pid === process.pid) return;
    const registeredAt = Date.now();
    this.entries.set(request.pid, {
      id: randomUUID(),
      sessionId: request.sessionId,
      toolCallId: request.toolCallId,
      command: request.command,
      label: serviceLabel(request.command),
      cwd: request.cwd,
      startedAt: request.startedAt ?? registeredAt,
      registeredAt,
      pgid: request.pid,
      members: new Map(),
      output: "",
    });
  }

  /** 终端输出尾部更新，节流 500ms 推送，避免高频流刷爆 IPC。 */
  appendOutput(sessionId: string, tail: string): void {
    if (!sessionId || !tail) return;
    let target: TrackedService | null = null;
    for (const entry of this.entries.values()) {
      if (entry.sessionId !== sessionId || entry.settledAt !== undefined) continue;
      if (!target || entry.startedAt >= target.startedAt) target = entry;
    }
    if (!target) return;
    target.output = tail.slice(-OUTPUT_TAIL_LIMIT);
    const now = Date.now();
    if (now - this.lastOutputEmitAt < 500) return;
    this.lastOutputEmitAt = now;
    this.emit();
  }

  /** shell 退出后，从进程组或 Windows 父子链补查仍在运行的服务。 */
  async settle(pid: number): Promise<void> {
    const entry = this.entries.get(pid);
    if (!entry) return;
    entry.settledAt ??= Date.now();
    if (!entry.stopping) await this.refresh([entry]);
  }

  async list(): Promise<AgentServiceInfo[]> {
    await this.refresh();
    return this.infos();
  }

  async kill(id: string, force = false): Promise<StopResult> {
    const entry = [...this.entries.values()].find(item => item.id === id);
    return entry ? this.stop([entry], force) : { ok: false, error: "service not found" };
  }

  /** 工具事件没有 PID。只按精确归属查登记表，覆盖 shell 执行中和交接后的服务。 */
  async killProcess(sessionId: string, toolCallId: string, force = false): Promise<StopResult> {
    const matches = [...this.entries.values()].filter(item => item.sessionId === sessionId && item.toolCallId === toolCallId);
    if (!toolCallId || matches.length !== 1) return { ok: false, error: "无法确认该终端进程的归属或进程尚未启动" };
    return this.stop(matches, force);
  }

  /** 应用退出也共享一次前后快照，不对已退出的 shell 或历史 PID 盲发信号。 */
  async shutdown(): Promise<void> {
    this.stopSweep();
    const result = await this.stop([...this.entries.values()], false);
    this.stopSweep();
    if (!result.ok) throw new Error(result.error);
  }

  private async stop(entries: TrackedService[], force: boolean): Promise<StopResult> {
    if (!entries.length) return { ok: true };
    if (entries.some(entry => entry.stopping)) return { ok: false, error: "正在停止，请稍后重试" };
    if (force && entries.some(entry => !entry.timedOut)) return { ok: false, error: "请先尝试正常停止" };
    for (const entry of entries) {
      entry.stopping = true;
      entry.timedOut = false;
    }
    try {
      const probe = async () => {
        const snapshot = await serviceSnapshot();
        const pids = new Set<number>();
        for (const entry of entries) {
          if (this.entries.get(entry.pgid) !== entry) throw new Error("进程登记已变更");
          entry.members = serviceMembers(entry, snapshot);
          for (const pid of entry.members.keys()) pids.add(pid);
        }
        return [...pids];
      };
      const targets = await probe();
      if (targets.length) {
        await signalServiceMembers(targets, force);
        const deadline = Date.now() + STOP_WAIT_MS;
        while ((await probe()).length) {
          if (Date.now() >= deadline) {
            for (const entry of entries) entry.timedOut = !force && entry.members.size > 0;
            return { ok: false, error: force ? "强制结束后仍有存活进程" : "[stop-timeout] 进程未正常退出，请确认是否强制结束" };
          }
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
      for (const entry of entries) this.entries.delete(entry.pgid);
      return { ok: true };
    } catch {
      return { ok: false, error: "无法核实进程归属或确认退出，请刷新后重试" };
    } finally {
      for (const entry of entries) entry.stopping = false;
      this.emit();
    }
  }

  /** 探测失败保留登记并在下次补查，不能把空输出或权限故障当成进程已结束。 */
  private async refresh(entries = [...this.entries.values()].filter(entry => entry.settledAt !== undefined && !entry.stopping)): Promise<void> {
    if (!entries.length) return;
    const snapshot = await serviceSnapshot().catch(() => null);
    let changed = false;
    for (const entry of entries) {
      if (this.entries.get(entry.pgid) !== entry || entry.stopping) continue;
      const before = entry.members;
      try {
        if (!snapshot) continue;
        entry.members = serviceMembers(entry, snapshot);
        if (!entry.members.size) this.entries.delete(entry.pgid);
        if (before.size !== entry.members.size || [...before.keys()].some(pid => !entry.members.has(pid))) changed = true;
      } catch {
        // An uncertain process identity cannot be adopted or signalled.
      }
    }
    if (changed) this.emit();
    else if (this.entries.size) this.startSweep();
  }

  private infos(): AgentServiceInfo[] {
    return Array.from(this.entries.values())
      .filter(entry => entry.settledAt !== undefined && entry.members.size > 0)
      .map((entry) => ({
        id: entry.id,
        sessionId: entry.sessionId,
        toolCallId: entry.toolCallId,
        command: entry.command,
        label: entry.label,
        cwd: entry.cwd,
        startedAt: entry.startedAt,
        pids: [...entry.members.keys()],
        output: entry.output || undefined,
      }));
  }

  private emit(): void {
    this.broadcast("services:changed", this.infos());
    if (this.entries.size > 0) {
      this.startSweep();
    } else {
      this.stopSweep();
    }
  }

  /** 服务存活期间周期清扫：服务自行退出后从面板消失 */
  private startSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      void this.refresh();
    }, 15_000);
    this.sweepTimer.unref?.();
  }

  private stopSweep(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }
}

let singleton: AgentServicesRegistry | null = null;

export function initAgentServices(
  broadcast: (channel: string, payload: unknown) => void,
): AgentServicesRegistry {
  if (!singleton) {
    singleton = new AgentServicesRegistry();
  }
  singleton.setBroadcast(broadcast);
  return singleton;
}

export function getAgentServicesRegistry(): AgentServicesRegistry | null {
  return singleton;
}

export function shutdownAgentServices(): Promise<void> {
  return singleton?.shutdown() ?? Promise.resolve();
}
