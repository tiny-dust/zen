import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { terminateAgentCommands } from "./agent-process-cleanup";
import type { AgentCommandCleanupOptions } from "./agent-process-cleanup";

type Execute = NonNullable<AgentCommandCleanupOptions["exec"]>;
const windowsSnapshot = (...entries: [number, number][]) => JSON.stringify(entries.map(([ProcessId, ParentProcessId]) => ({ ProcessId, ParentProcessId })));
const absentGroup = "900 900 S\n";

afterEach(() => { vi.useRealTimers(); });

describe("terminateAgentCommands", () => {
  it.each(["darwin", "linux"] as const)("%s 杀掉跟踪进程组，只忽略僵尸和其它进程组", async (platform) => {
    const signals: Array<[number, NodeJS.Signals]> = [];
    await terminateAgentCommands([100, 100], {
      platform, kill: (pid, signal) => { signals.push([pid, signal]); },
      exec: async () => ({ stdout: "100 100 Z\n900 900 S\n" }),
    });
    expect(signals).toEqual([[-100, "SIGKILL"]]);
  });

  it("POSIX SIGKILL 返回也不能把仍存活的进程组当作已停止", async () => {
    vi.useFakeTimers();
    const outcome = terminateAgentCommands([100], {
      platform: "linux", kill: () => true,
      exec: async () => ({ stdout: "200 100 S\n" }),
    }).then(() => "success", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await outcome).toBeInstanceOf(Error);
  });

  it.each(["failure", "malformed", "empty"])("POSIX 探测 %s 时明确拒绝", async (kind) => {
    await expect(terminateAgentCommands([100], {
      platform: "darwin", kill: () => true,
      exec: async () => {
        if (kind === "failure") throw new Error("ps denied");
        return { stdout: kind === "empty" ? "" : "unexpected process output" };
      },
    })).rejects.toThrow();
  });

  it("POSIX 命令忽略 timeout 也在总预算内拒绝，而不是永久等待", async () => {
    vi.useFakeTimers();
    let settled = false;
    const outcome = terminateAgentCommands([100], {
      platform: "linux", kill: () => true, exec: () => new Promise(() => {}),
    }).then(() => "success", (error: unknown) => error).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(5000);
    expect(settled).toBe(true);
    expect(await outcome).toBeInstanceOf(Error);
  });

  it("Windows shell 已退出仍清理它的后代，绝不杀无关 PID", async () => {
    const killed: string[] = [];
    let probes = 0;
    const exec: Execute = async (command, args) => {
      if (command === "taskkill") { killed.push(args[1] ?? ""); return { stdout: "" }; }
      probes += 1;
      return { stdout: probes === 1 ? windowsSnapshot([200, 100], [300, 200], [900, 999]) : windowsSnapshot([900, 999]) };
    };
    await terminateAgentCommands([100], { platform: "win32", exec });
    expect(killed).toContain("200");
    expect(killed).not.toContain("100");
    expect(killed).not.toContain("900");
    expect(probes).toBeGreaterThanOrEqual(2);
  });

  it.each([false, true])("Windows taskkill完成后根进程仍在必须拒绝（命令失败=%s）", async (fails) => {
    vi.useFakeTimers();
    let kills = 0;
    const outcome = terminateAgentCommands([100], {
      platform: "win32", exec: async (command) => {
        if (command === "taskkill") {
          kills += 1;
          if (fails) throw new Error("Access is denied");
          return { stdout: "SUCCESS" };
        }
        return { stdout: windowsSnapshot([100, 50], [900, 999]) };
      },
    }).then(() => "success", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await outcome).toBeInstanceOf(Error);
    expect(kills).toBe(1);
  });

  it("Windows 根退出后，已跟踪后代变成孤儿仍不能放行", async () => {
    vi.useFakeTimers();
    let probes = 0;
    const outcome = terminateAgentCommands([100], {
      platform: "win32", exec: async (command) => {
        if (command === "taskkill") return { stdout: "SUCCESS" };
        probes += 1;
        return { stdout: probes === 1 ? windowsSnapshot([100, 50], [200, 100]) : windowsSnapshot([200, 0]) };
      },
    }).then(() => "success", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await outcome).toBeInstanceOf(Error);
  });

  it("Windows 历史祖先退出后，新出现的孙进程仍须参与验收", async () => {
    vi.useFakeTimers();
    let probes = 0;
    const outcome = terminateAgentCommands([100], {
      platform: "win32", exec: async (command) => {
        if (command === "taskkill") return { stdout: "SUCCESS" };
        probes += 1;
        return { stdout: probes === 1 ? windowsSnapshot([100, 50], [200, 100]) : windowsSnapshot([300, 200]) };
      },
    }).then(() => "success", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await outcome).toMatchObject({ message: expect.stringContaining("300") });
  });

  it("Windows taskkill 忽略超时不能永久挂住或自动重发", async () => {
    vi.useFakeTimers();
    let kills = 0;
    const timeouts: number[] = [];
    const outcome = terminateAgentCommands([100], {
      platform: "win32", exec: async (command, _args, options) => {
        timeouts.push(options.timeout);
        if (command === "taskkill") { kills += 1; return new Promise(() => {}); }
        return { stdout: windowsSnapshot([100, 50]) };
      },
    }).then(() => "success", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await outcome).toBeInstanceOf(Error);
    expect(kills).toBe(1);
    expect(timeouts.every((timeout) => timeout > 0 && timeout <= 1000)).toBe(true);
  });

  it("终止后CIM探测失败不能解除清理屏障", async () => {
    let probes = 0;
    await expect(terminateAgentCommands([100], {
      platform: "win32", exec: async (command) => {
        if (command === "taskkill") return { stdout: "SUCCESS" };
        probes += 1;
        if (probes > 1) throw new Error("CIM lost");
        return { stdout: windowsSnapshot([100, 50]) };
      },
    })).rejects.toThrow("进程存活探测失败");
  });

  it("Windows taskkill报错但CIM确认根和后代均消失才可成功", async () => {
    let probes = 0;
    await terminateAgentCommands([100], {
      platform: "win32", exec: async (command) => {
        if (command === "taskkill") throw new Error("already exited");
        probes += 1;
        return { stdout: probes === 1 ? windowsSnapshot([100, 50], [200, 100]) : "[]" };
      },
    });
    expect(probes).toBeGreaterThanOrEqual(2);
  });

  it.each(["denied", "invalid"])("Windows CIM %s 不能作为空进程列表放行", async (kind) => {
    const killed: string[] = [];
    await expect(terminateAgentCommands([100], {
      platform: "win32", exec: async (command) => {
        if (command === "taskkill") { killed.push(command); return { stdout: "" }; }
        if (kind === "denied") throw new Error("CIM denied");
        return { stdout: '{"ProcessId":100}' };
      },
    })).rejects.toThrow();
    expect(killed).toEqual([]);
  });

  it("无跟踪 PID 不发起系统操作；非法 PID 在任何终止动作前拒绝", async () => {
    const signals: number[] = [];
    const options: AgentCommandCleanupOptions = {
      platform: "linux", kill: (pid) => { signals.push(pid); },
      exec: async () => ({ stdout: absentGroup }),
    };
    await terminateAgentCommands([], options);
    await expect(terminateAgentCommands([100, 0], options)).rejects.toThrow();
    expect(signals).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("真实 POSIX detached 命令进程组被终止并完成验收", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true, stdio: "ignore", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    await once(child, "spawn");
    const pid = child.pid;
    if (pid === undefined) throw new Error("test child has no PID");
    const exited = once(child, "exit");
    try {
      await terminateAgentCommands([pid]);
      await exited;
      expect(child.signalCode).toBe("SIGKILL");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });
});
