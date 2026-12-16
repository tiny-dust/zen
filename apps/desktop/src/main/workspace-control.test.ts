import { execFile } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as discovery from "./git-discovery";
import { WorkspaceCoordinator } from "./workspace-control";
import type { WorkspaceControlStore } from "./workspace-control-store";
import type { WorkspaceChangeRecord } from "@vela/shared";

const exec = promisify(execFile);
let root: string;
let a: string;
let b: string;
let coordinator: WorkspaceCoordinator;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zen-workspace-control-"));
  a = join(root, "console");
  b = join(root, "bi");
  for (const path of [a, b]) {
    await mkdir(path);
    await exec("git", ["init", "-q", "-b", "main"], { cwd: path });
    await writeFile(join(path, "file.txt"), "original");
    await exec("git", ["add", "."], { cwd: path });
    await exec(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "initial",
      ],
      { cwd: path },
    );
  }
  coordinator = new WorkspaceCoordinator();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("cross-session workspace mutation coordination", () => {
  it("shows only repositories this session actually changed, including after the changes are committed", async () => {
    await writeFile(join(b, "file.txt"), "another user's existing edit");
    const noEffect = await coordinator.begin({ ownerId: "reader", workspaceRoot: root, paths: [b], kind: "command" });
    await coordinator.finish(noEffect, true);
    expect((await coordinator.overview("workspace", root, "reader")).repositories).toEqual([]);

    const first = await coordinator.begin({ ownerId: "A", workspaceRoot: root, paths: [join(a, "file.txt")], kind: "file" });
    await writeFile(join(a, "file.txt"), "A edit");
    await coordinator.finish(first, true);
    const second = await coordinator.begin({ ownerId: "B", workspaceRoot: root, paths: [b], kind: "command" });
    await writeFile(join(b, "new.txt"), "B untracked despite failed command");
    await coordinator.finish(second, false);
    expect((await coordinator.overview("workspace", root, "A")).repositories.map(repo => repo.name)).toEqual(["console"]);
    const stateB = await coordinator.overview("workspace", root, "B");
    expect(stateB.repositories.map(repo => repo.name)).toEqual(["bi"]);
    expect(stateB.changes).toMatchObject([{ path: "new.txt", certainty: "observed" }]);
    await exec("git", ["add", "."], { cwd: a });
    await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "A edit"], { cwd: a });
    expect((await coordinator.overview("workspace", root, "A")).repositories).toMatchObject([{ name: "console", dirtyFiles: [] }]);
    expect((await coordinator.overview("workspace", root)).repositories).toHaveLength(2);
  });
  it("does not scan every repository when a session has no changes", async () => {
    const scan = vi.spyOn(discovery, "discoverGitRepositories");
    try {
      expect((await coordinator.overview("workspace", root, "new-session")).repositories).toEqual([]);
      expect(scan).not.toHaveBeenCalled();
    } finally { scan.mockRestore(); }
  });
  it("restores session history from persisted paths and remains compatible with older pathless records", async () => {
    const records: WorkspaceChangeRecord[] = [];
    const store: WorkspaceControlStore = {
      claims: () => [], putClaim: () => undefined, deleteClaim: () => undefined,
      changes: () => structuredClone(records), addChange: record => { records.unshift(structuredClone(record)); },
    };
    const first = new WorkspaceCoordinator(store);
    const token = await first.begin({ ownerId: "A", workspaceRoot: root, paths: [join(a, "file.txt")], kind: "file" });
    await writeFile(join(a, "file.txt"), "persisted edit");
    await first.finish(token, true);
    const scan = vi.spyOn(discovery, "discoverGitRepositories");
    try {
      const restored = new WorkspaceCoordinator(store);
      expect((await restored.overview("workspace", root, "A")).repositories.map(repo => repo.name)).toEqual(["console"]);
      expect(scan).not.toHaveBeenCalled();
    } finally { scan.mockRestore(); }
    for (const record of records) delete record.repositoryPath;
    const legacy = new WorkspaceCoordinator(store);
    expect((await legacy.overview("workspace", root, "A")).repositories.map(repo => repo.name)).toEqual(["console"]);
    expect((await legacy.overview("workspace", b, "A")).repositories).toEqual([]);
  });
  it("transfers only the original session's private history to its source idempotently", async () => {
    const token = await coordinator.begin({ ownerId: "B", workspaceRoot: b, paths: [join(b, "file.txt")], kind: "file" });
    await writeFile(join(b, "file.txt"), "private edit");
    await coordinator.finish(token, true);
    const privateRecord = (await coordinator.overview("private", b, "B")).changes[0];
    await coordinator.transferChanges("B", b, a);
    await coordinator.transferChanges("B", b, a);
    await coordinator.transferChanges("A", b, a);
    const transferred = await coordinator.overview("workspace", a, "B");
    expect(transferred.repositories).toMatchObject([{ name: "console" }]);
    expect(transferred.changes).toHaveLength(1);
    expect(transferred.changes[0]).toMatchObject({ sessionId: "B", repositoryName: "console", path: "file.txt", at: privateRecord?.at, certainty: "confirmed" });
    expect(transferred.changes[0]?.executionPath).toBeUndefined();
    expect((await coordinator.overview("workspace", a, "A")).repositories).toEqual([]);
  });
  it("observes files changed and committed within one terminal command", async () => {
    const token = await coordinator.begin({ ownerId: "A", workspaceRoot: root, paths: [a], kind: "command" });
    await writeFile(join(a, "file.txt"), "committed command change");
    await exec("git", ["add", "."], { cwd: a });
    await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "command edit"], { cwd: a });
    await coordinator.finish(token, true);
    const state = await coordinator.overview("workspace", root, "A");
    expect(state.repositories).toMatchObject([{ name: "console", dirtyFiles: [] }]);
    expect(state.changes).toMatchObject([{ path: "file.txt", certainty: "observed", source: "command" }]);
  });
  it("a hanging read-only scan times out without granting late authority or blocking other repositories", async () => {
    const scan = vi
      .spyOn(discovery, "discoverGitRepositories")
      .mockImplementation(() => new Promise(() => undefined));
    const bounded = new WorkspaceCoordinator(undefined, 1000);
    try {
      await expect(
        bounded.begin({ ownerId: "A", workspaceRoot: root, kind: "command" }),
      ).rejects.toThrow("核对超时");
      const ticket = await bounded.begin({
        ownerId: "B",
        workspaceRoot: root,
        paths: ["bi/file.txt"],
        kind: "file",
      });
      await bounded.finish(ticket, false);
    } finally {
      scan.mockRestore();
    }
  });
  it("rejects another session before writing but allows a separate repository", async () => {
    const first = await coordinator.begin({
      ownerId: "A",
      workspaceRoot: root,
      paths: ["console/file.txt"],
    });
    await expect(
      coordinator.begin({
        ownerId: "B",
        workspaceRoot: root,
        paths: ["console/file.txt"],
      }),
    ).rejects.toThrow("A");
    const second = await coordinator.begin({
      ownerId: "B",
      workspaceRoot: root,
      paths: ["bi/file.txt"],
    });
    expect(await readFile(join(a, "file.txt"), "utf8")).toBe("original");
    await coordinator.finish(second, false);
    await coordinator.finish(first, false);
  });
  it("keeps dirty ownership across runs and records only actual successful file changes", async () => {
    await writeFile(join(b, "file.txt"), "preexisting");
    const token = await coordinator.begin({
      ownerId: "A",
      workspaceRoot: root,
      paths: ["console/file.txt"],
      kind: "file",
    });
    await writeFile(join(a, "file.txt"), "changed");
    await coordinator.finish(token, true);
    await expect(
      coordinator.begin({
        ownerId: "B",
        workspaceRoot: root,
        paths: ["console/file.txt"],
      }),
    ).rejects.toThrow("A");
    const state = await coordinator.overview("workspace", root, "A");
    expect(state.changes.map((item) => item.path)).toEqual(["file.txt"]);
    expect(state.changes[0]?.certainty).toBe("confirmed");
    expect(
      state.repositories.find((item) => item.name === "bi")?.ownerId,
    ).toBeUndefined();
    await coordinator.release("A", a);
    const next = await coordinator.begin({
      ownerId: "B",
      workspaceRoot: root,
      paths: ["console/file.txt"],
    });
    await coordinator.finish(next, false);
  });
  it("full workspace commands conflict with an active child repository from another root", async () => {
    const token = await coordinator.begin({
      ownerId: "A",
      workspaceRoot: a,
      paths: ["file.txt"],
    });
    await expect(
      coordinator.begin({ ownerId: "B", workspaceRoot: root, kind: "command" }),
    ).rejects.toThrow("A");
    await coordinator.finish(token, false);
  });
  it("attributes an explicitly scoped umbrella command to its changed child repository", async () => {
    const token = await coordinator.begin({ ownerId: "A", workspaceRoot: root, paths: [root], kind: "command" });
    await writeFile(join(a, "file.txt"), "umbrella command change");
    await coordinator.finish(token, true);
    const state = await coordinator.overview("workspace", root, "A");
    expect(state.changes).toMatchObject([{ repositoryName: "console", path: "file.txt", source: "command" }]);
    expect(state.repositories.find((repo) => repo.name === "console")?.ownerId).toBe("A");
    await expect(coordinator.begin({ ownerId: "B", workspaceRoot: root, paths: [join(a, "file.txt")], kind: "file" })).rejects.toThrow("A");
  });
  it("serializes simultaneous claims and refuses release while an operation is alive", async () => {
    const results = await Promise.allSettled(
      ["A", "B"].map((ownerId) =>
        coordinator.begin({
          ownerId,
          workspaceRoot: root,
          paths: ["console/file.txt"],
        }),
      ),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const winner =
      results.findIndex((result) => result.status === "fulfilled") === 0
        ? "A"
        : "B";
    await expect(coordinator.release(winner, a)).rejects.toThrow("执行");
    for (const result of results)
      if (result.status === "fulfilled")
        await coordinator.finish(result.value, false);
  });
  it("service usage pins branch changes without blocking normal source edits", async () => {
    await coordinator.pinCheckout(a, "auth-service");
    await expect(
      coordinator.begin({
        ownerId: "manual",
        workspaceRoot: a,
        kind: "branch",
      }),
    ).rejects.toThrow("auth-service");
    const token = await coordinator.begin({
      ownerId: "A",
      workspaceRoot: root,
      paths: ["console/file.txt"],
    });
    await coordinator.finish(token, false);
    coordinator.unpinCheckout(a, "auth-service");
    const branch = await coordinator.begin({
      ownerId: "manual",
      workspaceRoot: a,
      kind: "branch",
    });
    await coordinator.finish(branch, true);
  });
  it("resolves symlink aliases and rejects paths escaping the bound root", async () => {
    const alias = join(root, "alias");
    await symlink(a, alias, process.platform === "win32" ? "junction" : "dir");
    const token = await coordinator.begin({
      ownerId: "A",
      workspaceRoot: root,
      paths: ["alias/file.txt"],
    });
    await expect(
      coordinator.begin({
        ownerId: "B",
        workspaceRoot: root,
        paths: ["console/file.txt"],
      }),
    ).rejects.toThrow("A");
    await expect(
      coordinator.begin({
        ownerId: "A",
        workspaceRoot: a,
        paths: ["../bi/file.txt"],
      }),
    ).rejects.toThrow("范围");
    await coordinator.finish(token, false);
  });
  it("a narrow operation cannot erase dirty ownership retained by a concurrent broad operation", async () => {
    const broad = await coordinator.begin({
      ownerId: "A",
      workspaceRoot: root,
      kind: "command",
    });
    await writeFile(join(a, "file.txt"), "broad change");
    const narrow = await coordinator.begin({
      ownerId: "A",
      workspaceRoot: root,
      paths: ["console/file.txt"],
      kind: "file",
    });
    await coordinator.finish(broad, true);
    await coordinator.finish(narrow, false);
    await expect(
      coordinator.begin({
        ownerId: "B",
        workspaceRoot: root,
        paths: ["console/file.txt"],
      }),
    ).rejects.toThrow("A");
  });
    it("manual Git operations (stage/commit/unstage) succeed when prior session claim is idle", async () => {
    const { canonical } = await import("./workspace-repository-state");
    const realA = await canonical(a);
    // 模拟之前会话产生改动留下的 claim (activeOperations === 0, dirtyOwned === true)
    const store = {
      claims: () => [{ path: realA, ownerId: "session-123", activeOperations: 0, dirtyOwned: true }],
      putClaim: () => undefined,
      deleteClaim: () => undefined,
      changes: () => [],
      addChange: () => undefined,
    };
    const coord = new WorkspaceCoordinator(store);
    // manual 发起的 git 写入操作（如 stage/unstage/commit 等）应当放行
    const token = await coord.begin({
      ownerId: "manual",
      workspaceRoot: a,
      paths: [a],
      kind: "git",
    });
    expect(token).toBeDefined();
    await coord.finish(token, true);

    // 但如果该会话有执行中的操作 (activeOperations > 0)，依然会被阻断以防写冲突
    const busyStore = {
      claims: () => [{ path: realA, ownerId: "session-123", activeOperations: 1, dirtyOwned: true }],
      putClaim: () => undefined,
      deleteClaim: () => undefined,
      changes: () => [],
      addChange: () => undefined,
    };
    const busyCoord = new WorkspaceCoordinator(busyStore);
    await expect(
      busyCoord.begin({
        ownerId: "manual",
        workspaceRoot: a,
        paths: [a],
        kind: "git",
      }),
    ).rejects.toThrow("session-123");
  });

  it("branch and history operations exclude overlapping active writes even for the same manual owner", async () => {
    const file = await coordinator.begin({
      ownerId: "manual",
      workspaceRoot: root,
      paths: ["console/file.txt"],
      kind: "file",
    });
    await expect(
      coordinator.begin({
        ownerId: "manual",
        workspaceRoot: a,
        kind: "branch",
      }),
    ).rejects.toThrow("执行");
    await coordinator.finish(file, false);
    const branch = await coordinator.begin({
      ownerId: "manual",
      workspaceRoot: a,
      kind: "history",
    });
    await expect(
      coordinator.begin({
        ownerId: "manual",
        workspaceRoot: root,
        paths: ["console/file.txt"],
        kind: "file",
      }),
    ).rejects.toThrow("执行");
    await coordinator.finish(branch, true);
  });
});
