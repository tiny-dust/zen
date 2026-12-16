import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ManagedServiceDefinition } from "@vela/shared";
import type { ManagedServiceObservation } from "./managed-services";
import { observeExistingManagedService } from "./managed-services-process";
import { terminateObservedManagedService } from "./managed-services-external-control";

const pid = process.pid + 10000;
const observation: ManagedServiceObservation = { pids: [pid], identity: "verified-fixture" };
const definition: ManagedServiceDefinition = { id: "auth", workspaceId: "workspace", workspaceRoot: "/fixture", repositoryPath: "/fixture", cwd: "/fixture", name: "Auth", command: "node server.cjs", ports: [32123], dependencies: [], trusted: true, sourcePolicy: "runtime" };
function fixture() {
  let alive = true; let clock = 0;
  const signal = vi.fn((_pid: number, _signal: "SIGTERM" | "SIGKILL") => { alive = false; });
  return { signal, observe: vi.fn(async () => observation), sameProcess: vi.fn(async () => alive),
    portAvailable: vi.fn(async () => !alive), sleep: async (ms: number) => { clock += ms; }, now: () => clock,
    graceMs: 200, forceMs: 200, setAlive: (value: boolean) => { alive = value; } };
}
it("signals only the verified individual PID and confirms its ports are free", async () => {
  const runtime = fixture(); await terminateObservedManagedService(definition, observation, runtime);
  expect(runtime.signal.mock.calls).toEqual([[pid, "SIGTERM"]]); expect(runtime.portAvailable).toHaveBeenCalledWith(32123);
});
it("never signals a changed runtime or recycled process", async () => {
  const runtime = fixture(); runtime.observe.mockResolvedValue({ pids: [pid + 1], identity: "replacement" });
  await expect(terminateObservedManagedService(definition, observation, runtime)).rejects.toThrow("身份已变化");
  expect(runtime.signal).not.toHaveBeenCalled();
  runtime.observe.mockResolvedValue(observation); runtime.sameProcess.mockResolvedValue(false);
  await expect(terminateObservedManagedService(definition, observation, runtime)).rejects.toThrow("身份已变化");
  expect(runtime.signal).not.toHaveBeenCalled();
});
it("refuses a rebound port without killing the replacement", async () => {
  const runtime = fixture(); runtime.portAvailable.mockResolvedValue(false);
  await expect(terminateObservedManagedService(definition, observation, runtime)).rejects.toThrow("重新占用");
  expect(runtime.signal.mock.calls).toEqual([[pid, "SIGTERM"]]);
});
it("escalates only on a separate confirmed retry with the same process and runtime", async () => {
  const runtime = fixture(); runtime.signal.mockImplementation((_pid, kind) => { if (kind === "SIGKILL") runtime.setAlive(false); });
  await expect(terminateObservedManagedService(definition, observation, runtime)).rejects.toThrow("强制停止");
  expect(runtime.signal.mock.calls).toEqual([[pid, "SIGTERM"]]);
  await terminateObservedManagedService(definition, observation, { ...runtime, force: true });
  expect(runtime.signal.mock.calls).toEqual([[pid, "SIGTERM"], [pid, "SIGKILL"]]); expect(runtime.observe).toHaveBeenCalledTimes(2);
});
it("keeps an unverified draining process without further signals", async () => {
  const runtime = fixture(); runtime.signal.mockImplementation(() => {});
  runtime.observe.mockResolvedValueOnce(observation).mockResolvedValueOnce({ pids: [pid + 1], identity: "new" });
  await expect(terminateObservedManagedService(definition, observation, runtime)).rejects.toThrow("强制停止");
  await expect(terminateObservedManagedService(definition, observation, { ...runtime, force: true })).rejects.toThrow("身份已变化");
  expect(runtime.signal.mock.calls).toEqual([[pid, "SIGTERM"]]);
});
it.skipIf(process.platform === "win32")("stops a real validation-only external server and preserves another listener", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "zen-external-stop-")));
  const script = join(root, "server.cjs");
  await writeFile(script, 'const s=require("node:http").createServer((q,r)=>r.end("fixture"));s.listen(0,"127.0.0.1",()=>console.log(s.address().port));process.on("SIGTERM",()=>s.close(()=>process.exit(0)));');
  const child = spawn(process.execPath, [script], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  const other = spawn(process.execPath, [script], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const exit = once(child, "exit"); const ports = await Promise.all([once(child.stdout, "data"), once(other.stdout, "data")]);
    const port = Number(String(ports[0][0]).trim()); const otherPort = Number(String(ports[1][0]).trim());
    const def = { ...definition, workspaceRoot: root, repositoryPath: root, cwd: root, ports: [port] };
    const observed = await observeExistingManagedService(def); expect(observed?.pids).toEqual([child.pid]);
    if (!observed) throw new Error("Fixture could not be verified");
    await terminateObservedManagedService(def, observed, { graceMs: 1500 }); await exit;
    expect(process.kill(other.pid!, 0)).toBe(true); expect((await fetch(`http://127.0.0.1:${otherPort}`)).status).toBe(200);
  } finally { child.kill(); other.kill(); await rm(root, { recursive: true, force: true }); }
}, 10_000);
