import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { inspectManagedProcesses, terminateManagedService, trackManagedProcess } from "./managed-services-control";

function setup() {
  const pid = Math.max(process.pid, process.ppid) + 100;
  const birth = Math.floor(Date.now() / 1000) * 1000;
  const child = trackManagedProcess(Object.assign(new EventEmitter(), { pid, output: new EventEmitter() }), birth);
  const leader = { pid, birth, parent: process.platform === "win32" ? 3 : pid };
  const other = { pid: 1, parent: 0, birth: 0 };
  const active = [other, leader];
  const gone = [other];
  const identities = [child.identity!];
  const signal = vi.fn(async () => {});
  const exit = () => child.emit("exit", 0);
  return { pid, active, gone, identities, leader, exit, signal };
}

describe("managed process exit during a process table scan", () => {
  it("verifies a fresh snapshot after a graceful stop races the old leader row", async () => {
    const { pid, active, gone, identities, exit, signal } = setup();
    const snapshot = vi.fn(async () => gone)
      .mockResolvedValueOnce(active)
      .mockImplementationOnce(async () => { exit(); return active; });
    await terminateManagedService([pid], { snapshot, signal, identities, waitMs: 0 });
    expect(snapshot).toHaveBeenCalledTimes(3);
    expect(signal).toHaveBeenCalledExactlyOnceWith([pid], false);
  });

  it("does not signal a stale leader when exit precedes the first scan result", async () => {
    const { pid, active, gone, identities, exit, signal } = setup();
    const snapshot = vi.fn(async () => gone).mockImplementationOnce(async () => { exit(); return active; });
    await terminateManagedService([pid], { snapshot, signal, identities });
    expect(signal).not.toHaveBeenCalled();
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it("keeps checking descendants when the leader exits during a scan", async () => {
    const { pid, active, gone, identities, leader, exit } = setup();
    const worker = { pid: pid + 1, parent: pid, birth: leader.birth };
    const snapshot = vi.fn(async () => [...gone, worker])
      .mockImplementationOnce(async () => { exit(); return [...active, worker]; });
    await expect(inspectManagedProcesses(identities, snapshot)).resolves.toEqual([worker.pid]);
  });

  it("rejects a reused PID observed even during the exit race", async () => {
    const { pid, active, gone, identities, leader, exit, signal } = setup();
    await inspectManagedProcesses(identities, async () => active);
    const snapshot = vi.fn(async () => gone)
      .mockImplementationOnce(async () => { exit(); return [...gone, { ...leader, birth: leader.birth + 1000 }]; });
    await expect(terminateManagedService([pid], { snapshot, signal, identities })).rejects.toThrow("身份已变化");
    expect(signal).not.toHaveBeenCalled();
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it("rejects a settled PID still present in the new scan, even at the same birth resolution", async () => {
    const { pid, active, identities, exit, signal } = setup();
    const snapshot = vi.fn(async () => active).mockImplementationOnce(async () => { exit(); return active; });
    await expect(terminateManagedService([pid], { snapshot, signal, identities })).rejects.toThrow("身份已变化");
    expect(signal).not.toHaveBeenCalled();
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it("does not infer a clean exit from a failed rescan", async () => {
    const { pid, active, identities, exit, signal } = setup();
    const snapshot = vi.fn(async () => active)
      .mockImplementationOnce(async () => { exit(); return active; })
      .mockResolvedValueOnce([]);
    await expect(terminateManagedService([pid], { snapshot, signal, identities })).rejects.toThrow("无法核实服务进程列表");
    expect(signal).not.toHaveBeenCalled();
  });
});
