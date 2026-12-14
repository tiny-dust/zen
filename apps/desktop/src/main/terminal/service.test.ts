import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  denied: false,
  sessionExists: false,
  workspacePath: undefined as string | undefined,
  cachePath: "",
  sandboxMode: "off" as "off" | "isolated",
  sandboxRoot: "",
  settingsError: false,
  sandboxError: false,
  resolveRoot: async (): Promise<string | null> => null,
  finishes: [] as unknown[][],
  scans: [] as Array<(error: Error | null, stdout: string, stderr: string) => void>,
  commands: [] as string[],
  terms: [] as Array<{
    pid: number;
    cols: number;
    rows: number;
    write: ReturnType<typeof vi.fn>;
    kill: ReturnType<typeof vi.fn>;
    exit?: (event: { exitCode: number }) => void;
  }>,
}));

vi.mock("../workspace-db", () => ({
  getSession: () => state.sessionExists ? { session: { workspaceId: "workspace" } } : undefined,
  getWorkspace: () => state.workspacePath ? { path: state.workspacePath } : undefined,
}));
vi.mock("../session-worktree", () => ({ resolveSessionWorktreeRoot: () => state.resolveRoot() }));
vi.mock("../zen-dir", () => ({
  sessionCacheDir: () => state.cachePath,
  loadAgentSettings: async () => {
    if (state.settingsError) throw new Error("settings unavailable");
    return { sandboxMode: state.sandboxMode };
  },
}));
vi.mock("../sandbox", () => ({ resolveWorkspaceDir: async (projectPath: string, mode: string) => {
  if (state.sandboxError) throw new Error("sandbox resolution failed");
  return { dir: mode === "isolated" ? state.sandboxRoot : projectPath };
} }));
vi.mock("../workspace-control", () => ({ createMutationBridge: () => ({
  begin: async () => { if (state.denied) throw new Error("repository occupied"); return "token"; },
  finish: async (...args: unknown[]) => { state.finishes.push(args); },
}) }));
vi.mock("node:child_process", async () => ({
  ...(await vi.importActual<typeof import("node:child_process")>("node:child_process")),
  execFile: Object.assign(() => {}, {
    [Symbol.for("nodejs.util.promisify.custom")]: (command: string) => new Promise<{ stdout: string; stderr: string }>((resolve) => {
      state.commands.push(command);
      state.scans.push((_error, stdout, stderr) => resolve({ stdout, stderr }));
    }),
  }),
}));
vi.mock("@lydell/node-pty", () => ({
  spawn: () => {
    const term = {
      pid: 100 + state.terms.length,
      cols: 80,
      rows: 24,
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      onData: vi.fn(),
      onExit(callback: (event: { exitCode: number }) => void) { term.exit = callback; },
      exit: undefined as ((event: { exitCode: number }) => void) | undefined,
    };
    state.terms.push(term);
    return term;
  },
}));
vi.mock("@vela/tools-terminal", () => ({
  resolveDefaultShell: () => ({ path: "/bin/sh", args: [], label: "sh", source: "fallback" }),
}));

import { findLiveDescendant, parsePosixProcesses, parseWindowsProcesses, TerminalService } from "./service";

const shell = " 100 1 Ss /bin/sh\n";
const child = " 200 100 S /usr/bin/sh\n 201 200 S /usr/bin/sleep\n";
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
async function completeScan(output: string) {
  const callback = state.scans.shift();
  if (!callback) throw new Error("expected process scan");
  callback(null, output, "");
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  state.denied = false; state.finishes.length = 0;
  state.sessionExists = true; state.workspacePath = undefined; state.cachePath = tmpdir(); state.resolveRoot = async () => null;
  state.sandboxMode = "off"; state.sandboxRoot = ""; state.settingsError = false; state.sandboxError = false;
  state.scans.length = 0;
  state.commands.length = 0;
  state.terms.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("PTY descendant detection", () => {
  it("distinguishes an idle shell, unrelated processes, zombies and a live grandchild", () => {
    const base = parsePosixProcesses(`${shell} 101 1 S unrelated\n 102 101 S other\n`);
    expect(findLiveDescendant(100, base)).toBeUndefined();
    expect(findLiveDescendant(100, parsePosixProcesses(`${shell} 201 100 Z defunct\n`))).toBeUndefined();
    expect(findLiveDescendant(100, parsePosixProcesses(`${shell}${child}`))).toMatchObject({ pid: 201, command: "/usr/bin/sleep" });
    expect(findLiveDescendant(100, parsePosixProcesses(child))).toBeUndefined();
  });

  it("parses Windows CIM PID/parent/name entries and rejects invalid snapshots", () => {
    expect(findLiveDescendant(100, parseWindowsProcesses('\uFEFF[{"ProcessId":100,"ParentProcessId":1,"Name":"pwsh.exe"},{"ProcessId":200,"ParentProcessId":100,"Name":"node.exe"}]')))
      .toMatchObject({ pid: 200, command: "node.exe" });
    expect(() => parseWindowsProcesses('{"ProcessId":100}')).toThrow("Invalid CIM process list");
  });
});

describe("TerminalService activity lifecycle", () => {
  it.each([undefined, "chat-a"])("rejects old source PTY bytes after aggregate creation (IPC owner=%s)", async (ipcOwner) => {
    const root = await mkdtemp(join(tmpdir(), "zen-pty-scope-"));
    const source = join(root, "source"); const copy = join(root, "copy");
    await mkdir(source); await mkdir(copy);
    state.sessionExists = true; state.workspacePath = source;
    const service = new TerminalService();
    try {
      const result = await service.create({ cwd: source, ownerSessionId: "chat-a" });
      const id = result.session!.id;
      state.resolveRoot = async () => copy;
      expect(await service.writeChecked(id, "rm file.txt\r", ipcOwner)).toBe(false);
      expect(state.terms[0]!.write).not.toHaveBeenCalled();
    } finally { service.killAll(); await rm(root, { recursive: true, force: true }); }
  });

  it("does not inject bytes while root resolution waits, or after that root changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "zen-pty-pending-"));
    const source = join(root, "source"); const copy = join(root, "copy");
    await mkdir(source); await mkdir(copy);
    state.sessionExists = true; state.workspacePath = source;
    const service = new TerminalService();
    let resolveRoot: (path: string) => void = () => undefined;
    try {
      const id = (await service.create({ cwd: source, ownerSessionId: "chat-a" })).session!.id;
      state.resolveRoot = () => new Promise<string>((resolve) => { resolveRoot = resolve; });
      const queued = service.writeChecked(id, "write command\r", "chat-a");
      await flush();
      expect(state.terms[0]!.write).not.toHaveBeenCalled();
      resolveRoot(copy);
      expect(await queued).toBe(false);
      expect(state.terms[0]!.write).not.toHaveBeenCalled();
    } finally { service.killAll(); await rm(root, { recursive: true, force: true }); }
  });

  it.each(["error", "missing", "session", "settings", "sandbox"])("fails closed when current execution scope is %s", async (failure) => {
    const root = await mkdtemp(join(tmpdir(), "zen-pty-invalid-"));
    state.sessionExists = true; state.workspacePath = root;
    const service = new TerminalService();
    try {
      const id = (await service.create({ cwd: root, ownerSessionId: "chat-a" })).session!.id;
      if (failure === "error") state.resolveRoot = async () => { throw new Error("copy creation failed"); };
      if (failure === "missing") state.resolveRoot = async () => join(root, "missing-copy");
      if (failure === "session") state.sessionExists = false;
      if (failure === "settings") state.settingsError = true;
      if (failure === "sandbox") state.sandboxError = true;
      expect(await service.writeChecked(id, "unsafe\r")).toBe(false);
      expect(state.terms[0]!.write).not.toHaveBeenCalled();
      expect(state.finishes).toHaveLength(0);
      if (failure === "settings" || failure === "sandbox") {
        expect(await service.create({ cwd: root, ownerSessionId: "chat-a" })).toMatchObject({ ok: false });
        expect(state.terms).toHaveLength(1);
      }
    } finally { service.killAll(); await rm(root, { recursive: true, force: true }); }
  });

  it("uses the authoritative execution root for the actual owner and refuses transfer", async () => {
    const root = await mkdtemp(join(tmpdir(), "zen-pty-current-"));
    const child = join(root, "nested"); await mkdir(child);
    state.sessionExists = true; state.workspacePath = root;
    const service = new TerminalService();
    try {
      const created = await service.create({ cwd: child, ownerSessionId: "chat-a" });
      expect(created.session?.cwd).toBe(root);
      const id = created.session!.id;
      expect(await service.writeChecked(id, "other owner\r", "chat-b")).toBe(false);
      expect(state.terms[0]!.write).not.toHaveBeenCalled();
      expect(await service.writeChecked(id, "status\r", "chat-a")).toBe(true);
      expect(state.terms[0]!.write).toHaveBeenCalledExactlyOnceWith("status\r");
      expect(state.finishes).toHaveLength(0);
    } finally { service.killAll(); await rm(root, { recursive: true, force: true }); }
  });

  it("keeps manual terminals manual without silently adopting an IPC owner", async () => {
    const service = new TerminalService();
    try {
      const id = (await service.create()).session!.id;
      expect(await service.writeChecked(id, "claimed\r", "chat-a")).toBe(false);
      expect(state.terms[0]!.write).not.toHaveBeenCalled();
      expect(await service.writeChecked(id, "manual\r")).toBe(true);
      expect(state.terms[0]!.write).toHaveBeenCalledExactlyOnceWith("manual\r");
    } finally { service.killAll(); }
  });

  it("uses the isolated sandbox for new terminals and refuses an older source terminal", async () => {
    const root = await mkdtemp(join(tmpdir(), "zen-pty-sandbox-"));
    const source = join(root, "source"); const sandbox = join(root, "sandbox");
    await mkdir(source); await mkdir(sandbox);
    state.workspacePath = source;
    const service = new TerminalService();
    try {
      const oldId = (await service.create({ cwd: source, ownerSessionId: "chat-a" })).session!.id;
      state.sandboxMode = "isolated"; state.sandboxRoot = sandbox;
      const isolated = await service.create({ cwd: source, ownerSessionId: "chat-a" });
      expect(isolated.session?.cwd).toBe(sandbox);
      expect(await service.writeChecked(oldId, "unsafe source\r", "chat-a")).toBe(false);
      expect(state.terms[0]!.write).not.toHaveBeenCalled();
      expect(await service.writeChecked(isolated.session!.id, "safe sandbox\r", "chat-a")).toBe(true);
      expect(state.terms[1]!.write).toHaveBeenCalledExactlyOnceWith("safe sandbox\r");
    } finally { service.killAll(); await rm(root, { recursive: true, force: true }); }
  });

  it("uses the public session cache rather than the requested directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "zen-pty-public-"));
    state.cachePath = root; state.settingsError = true;
    const service = new TerminalService();
    try {
      const created = await service.create({ cwd: join(root, "not-the-session-root"), ownerSessionId: "chat-a" });
      expect(created.session?.cwd).toBe(root);
      expect(await service.writeChecked(created.session!.id, "public output\r", "chat-a")).toBe(true);
    } finally { service.killAll(); await rm(root, { recursive: true, force: true }); }
  });

  it("opening an idle human terminal does not reserve the whole workspace", async () => {
    state.denied = true;
    const service = new TerminalService();
    expect(await service.create({ cwd: "/repo", ownerSessionId: "chat-a" })).toMatchObject({ ok: true });
    expect(state.terms).toHaveLength(1);
    service.killAll();
  });

  it("starts idle, follows surviving background descendants, updates owner on submission and clears on completion/kill", async () => {
    const service = new TerminalService();
    const listener = vi.fn();
    service.onActivity(listener);
    const result = await service.create({ ownerSessionId: "chat-a" });
    const id = result.session!.id;
    expect(service.listActivities()).toEqual([{ terminalId: id, ownerSessionId: "chat-a", active: false }]);
    await completeScan(shell);
    expect(listener).not.toHaveBeenCalled();

    expect(service.write(id, "sleep 30", "chat-b")).toBe(false);
    service.write(id, "sleep 30", "chat-a");
    expect(service.listActivities()[0]?.ownerSessionId).toBe("chat-a");
    service.write(id, "\r", "chat-a");
    expect(service.listActivities()[0]?.ownerSessionId).toBe("chat-a");
    vi.advanceTimersByTime(1500);
    await completeScan(`${shell}${child}`);
    expect(service.listActivities()[0]).toMatchObject({ active: true, ownerSessionId: "chat-a", command: "/usr/bin/sleep" });
    service.write(id, "\r", "chat-c");
    expect(service.listActivities()[0]?.ownerSessionId).toBe("chat-a");

    vi.advanceTimersByTime(1500);
    await completeScan(`${shell} 201 100 S /usr/bin/sleep\n`);
    expect(service.listActivities()[0]?.active).toBe(true);
    vi.advanceTimersByTime(1500);
    await completeScan(shell);
    expect(service.listActivities()[0]).toMatchObject({ active: false, ownerSessionId: "chat-a" });
    service.kill(id);
    expect(listener).toHaveBeenLastCalledWith({ terminalId: id, ownerSessionId: "chat-a", active: false });
    expect(service.listActivities()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up on shell exit and ignores a late scan after close", async () => {
    const service = new TerminalService();
    const listener = vi.fn();
    service.onActivity(listener);
    const id = (await service.create()).session!.id;
    state.terms[0]!.exit?.({ exitCode: 0 });
    expect(listener).toHaveBeenCalledWith({ terminalId: id, ownerSessionId: null, active: false });
    expect(service.listActivities()).toEqual([]);
    await completeScan(`${shell}${child}`);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses PowerShell/CIM on Windows and does not mark an idle PTY as active", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const service = new TerminalService();
    const id = (await service.create()).session!.id;
    expect(state.commands).toEqual(["powershell.exe"]);
    await completeScan('[{"ProcessId":100,"ParentProcessId":1,"Name":"pwsh.exe"}]');
    expect(service.listActivities()[0]).toMatchObject({ terminalId: id, active: false });
    service.killAll();
  });
});
