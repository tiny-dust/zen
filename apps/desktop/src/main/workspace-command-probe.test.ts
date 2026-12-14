import { describe, expect, it, vi } from "vitest";
import { probeAgentCommandPids } from "@vela/tools-terminal";

const snapshot = (...entries: [number, number][]) => JSON.stringify(entries.map(([ProcessId, ParentProcessId]) => ({ ProcessId, ParentProcessId })));

describe("workspace command lifetime probe", () => {
  it("tracks Windows grandchildren and retains orphan identities across snapshots without killing", async () => {
    const known = new Set<number>();
    const kill = vi.fn();
    const exec = vi.fn()
      .mockResolvedValueOnce({ stdout: snapshot([100, 50], [200, 100], [300, 200], [900, 1]) })
      .mockResolvedValueOnce({ stdout: snapshot([300, 0], [400, 300], [900, 1]) })
      .mockResolvedValueOnce({ stdout: snapshot([900, 1]) });
    const options = { platform: "win32" as const, exec, kill };
    expect(await probeAgentCommandPids(100, known, options)).toEqual([100, 200, 300]);
    expect(await probeAgentCommandPids(100, known, options)).toEqual([300, 400]);
    expect([...known]).toEqual([100, 200, 300, 400]);
    expect(await probeAgentCommandPids(100, known, options)).toEqual([]);
    expect(kill).not.toHaveBeenCalled();
    expect(exec.mock.calls.every(([command]) => command === "powershell.exe")).toBe(true);
  });
  it.each(["darwin", "linux"] as const)("%s observes live group members and ignores zombies and unrelated groups", async (platform) => {
    const kill = vi.fn();
    const exec = vi.fn(async (_command: string) => ({ stdout: "100 100 Z\n200 100 S\n300 900 R\n" }));
    expect(await probeAgentCommandPids(100, new Set(), { platform, exec, kill })).toEqual([200]);
    expect(kill).not.toHaveBeenCalled();
    expect(exec.mock.calls[0]?.[0]).toBe("ps");
  });

  it.each([
    ["win32", ""], ["win32", "[]"], ["win32", "{}"], ["win32", '[{"ProcessId":"100","ParentProcessId":1}]'],
    ["linux", ""], ["linux", "unexpected process output"], ["linux", "100 100 S\nmalformed row\n"],
  ] as const)("%s invalid snapshot %s never reports a clear command", async (platform, stdout) => {
    await expect(probeAgentCommandPids(100, new Set([100]), { platform, exec: async () => ({ stdout }) })).rejects.toThrow();
  });

  it("bounds a probe even when the process-table command ignores its timeout", async () => {
    vi.useFakeTimers();
    try {
      const outcome = probeAgentCommandPids(100, new Set(), { platform: "linux", exec: () => new Promise(() => {}) })
        .then(() => "clear", (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await outcome).toBeInstanceOf(Error);
    } finally { vi.useRealTimers(); }
  });

});
