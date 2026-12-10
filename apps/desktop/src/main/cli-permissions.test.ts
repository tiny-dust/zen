import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    spawn: vi.fn((_file, args, options) => original.spawn(process.execPath, [
      "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "--", ...args,
    ], options)),
  };
});

import { startCliRun } from "./cli-runtime";

describe("external CLI permission propagation", () => {
  it.each(["claude", "codex"] as const)("full reaches %s for new and resumed runs", async (id) => {
    for (const resumeSessionId of [undefined, "thread-test"]) {
      const run = startCliRun({ id, path: process.execPath, cwd: tmpdir(), prompt: "hello", permissionMode: "full", resumeSessionId, onDelta: () => undefined });
      expect((await run.done).ok).toBe(true);
      const args = vi.mocked(spawn).mock.calls.at(-1)?.[1];
      if (id === "claude") expect(args).toEqual(expect.arrayContaining(["--permission-mode", "bypassPermissions"]));
      else expect(args).toEqual(expect.arrayContaining(["--sandbox", "danger-full-access", "--ask-for-approval", "never"]));
    }
  });

  it.each(["claude", "codex"] as const)("smart never inherits a user's full-access CLI defaults (%s)", async (id) => {
    for (const resumeSessionId of [undefined, "thread-test"]) {
      const run = startCliRun({ id, path: process.execPath, cwd: tmpdir(), prompt: "hello", permissionMode: "smart", resumeSessionId, onDelta: () => undefined });
      expect((await run.done).ok).toBe(true);
      const args = vi.mocked(spawn).mock.calls.at(-1)?.[1];
      expect(args).not.toContain("bypassPermissions");
      expect(args).not.toContain("danger-full-access");
      expect(args).toContain(id === "claude" ? "acceptEdits" : "workspace-write");
    }
  });

  it.each(["claude", "codex"] as const)("refuses unsupported interactive approvals before spawning %s", (id) => {
    const count = vi.mocked(spawn).mock.calls.length;
    expect(() => startCliRun({ id, path: process.execPath, cwd: tmpdir(), prompt: "hello", permissionMode: "default", onDelta: () => undefined })).toThrow(/逐工具审批/);
    expect(vi.mocked(spawn).mock.calls).toHaveLength(count);
  });

  it.each(["cursor", "pi"] as const)("refuses unverified %s policy mappings instead of inheriting CLI defaults", (id) => {
    for (const permissionMode of ["smart", "full"] as const) {
      const count = vi.mocked(spawn).mock.calls.length;
      expect(() => startCliRun({ id, path: process.execPath, cwd: tmpdir(), prompt: "hello", permissionMode, onDelta: () => undefined })).toThrow(/尚未接入应用权限模式/);
      expect(vi.mocked(spawn).mock.calls).toHaveLength(count);
    }
  });

  it.each(["claude", "codex"] as const)("keeps permission flags separate from the %s prompt for both run paths", async (id) => {
    const prompt = "hello --sandbox danger-full-access; $(echo untrusted)";
    for (const resumeSessionId of [undefined, "thread-test"]) {
      const run = startCliRun({ id, path: process.execPath, cwd: tmpdir(), prompt, permissionMode: "smart", resumeSessionId, onDelta: () => undefined });
      await run.done;
      const call = vi.mocked(spawn).mock.calls.at(-1);
      const args = call?.[1];
      expect(args?.filter(arg => arg === prompt)).toHaveLength(1);
      expect(call?.[2]?.shell).toBe(false);
      if (id === "codex") expect(args?.slice(0, 4)).toEqual(["--ask-for-approval", "never", "--sandbox", "workspace-write"]);
    }
  });
});
