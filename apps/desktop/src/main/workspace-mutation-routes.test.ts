import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { WorkspaceCoordinator } from "./workspace-control";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  denied: false,
  coordinator: null as WorkspaceCoordinator | null,
  git: vi.fn(async () => ""),
}));
vi.mock("electron", () => ({ ipcMain: { handle: (channel: string, action: (...args: unknown[]) => Promise<unknown>) => state.handlers.set(channel, action) }, shell: { trashItem: vi.fn() } }));
vi.mock("./workspace-control", async () => {
  const actual = await vi.importActual<typeof import("./workspace-control")>("./workspace-control");
  return { ...actual, withWorkspaceMutation: async (request: import("./workspace-control").MutationRequest, action: () => Promise<unknown>) => {
    if (state.denied) throw new Error("repository occupied");
    if (!state.coordinator) return action();
    const token = await state.coordinator.begin(request);
    let success = false;
    try { const result = await action(); success = true; return result; }
    finally { await state.coordinator.finish(token, success); }
  } };
});
vi.mock("./git-exec", () => ({ git: state.git, resolveWorkdir: (cwd: string) => cwd }));
vi.mock("./git-worktrees", () => ({ removeWorktree: vi.fn() }));
vi.mock("./git-commit-ai", () => ({ fallbackCommitMessage: vi.fn(), generateAiMessage: vi.fn(), planBatches: vi.fn() }));

import { registerWorkspaceIpc } from "./workspace-ipc";
import { registerGitWriteIpc } from "./git-ipc-write";
import { registerGitRemoteIpc } from "./git-ipc-remote";

const roots: string[] = [];
afterEach(async () => { state.denied = false; state.coordinator = null; state.git.mockClear(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

describe("host mutation routes", () => {
  it("the real coordinator retains a dirty session's authority against editor IPC", async () => {
    const { WorkspaceCoordinator } = await import("./workspace-control");
    const root = await mkdtemp(join(tmpdir(), "zen-mediation-")); roots.push(root);
    const exec = promisify(execFile);
    await exec("git", ["init", "-q", "-b", "main"], { cwd: root });
    await writeFile(join(root, "file.txt"), "baseline");
    await exec("git", ["add", "."], { cwd: root });
    await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "initial"], { cwd: root });
    state.coordinator = new WorkspaceCoordinator();
    const token = await state.coordinator.begin({ ownerId: "session-A", workspaceRoot: root, paths: ["file.txt"], kind: "file" });
    await writeFile(join(root, "file.txt"), "session A change");
    await state.coordinator.finish(token, true);
    registerWorkspaceIpc();
    expect(await state.handlers.get("workspace:write-file")!(null, root, "file.txt", "manual overwrite")).toMatchObject({ ok: false });
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("session A change");
  });

  it("refuses an editor save before replacing another session's file", async () => {
    const root = await mkdtemp(join(tmpdir(), "zen-mutation-ipc-")); roots.push(root);
    await writeFile(join(root, "file.txt"), "original");
    registerWorkspaceIpc(); state.denied = true;
    const result = await state.handlers.get("workspace:write-file")!(null, root, "file.txt", "overwritten");
    expect(result).toMatchObject({ ok: false, error: "repository occupied" });
    expect(await readFile(join(root, "file.txt"), "utf8")).toBe("original");
  });
  it("validates a worktree removal target before consulting checkout authority", async () => {
    registerGitWriteIpc(); state.denied = true;
    const repo = join(tmpdir(), "repo");
    expect(await state.handlers.get("git:worktree-remove")!(null, repo, "relative")).toMatchObject({ ok: false, error: "仓库路径与工作树路径必须是绝对路径" });
    expect(await state.handlers.get("git:worktree-remove")!(null, repo, 123)).toMatchObject({ ok: false, error: "仓库路径与工作树路径不能为空" });
    expect(state.git).not.toHaveBeenCalled();
  });

  it("does not redirect removal through a symlink to another tree", async () => {
    registerGitWriteIpc();
    const { realpath, mkdir, symlink } = await import("node:fs/promises");
    const { removeWorktree } = await import("./git-worktrees");
    const root = await realpath(await mkdtemp(join(tmpdir(), "vela-worktree-link-")));
    roots.push(root);
    const other = join(root, "other"), alias = join(root, "alias");
    await mkdir(other);
    await symlink(other, alias, process.platform === "win32" ? "junction" : "dir");
    await expect(state.handlers.get("git:worktree-remove")!(null, root, alias)).resolves.toMatchObject({
      ok: false, error: expect.stringContaining("重定向"),
    });
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it("returns structured checkout and discard conflicts before invoking Git", async () => {
    registerGitWriteIpc(); registerGitRemoteIpc(); state.denied = true;
    for (const channel of ["git:checkout", "git:discard"]) {
      await expect(state.handlers.get(channel)!(null, join(tmpdir(), "repo"), "next")).resolves.toEqual({ ok: false, error: "repository occupied" });
    }
    expect(state.git).not.toHaveBeenCalled();
  });

  it("rejects absent or relative repository paths before any Git mutation", async () => {
    registerGitWriteIpc(); registerGitRemoteIpc(); state.denied = true;
    for (const channel of ["stage", "unstage", "commit", "commit-batched", "checkout", "create-branch", "push",
      "fetch", "pull", "merge", "merge-abort", "discard", "cleanup-branches", "stash-push", "stash-apply", "stash-drop",
      "worktree-create", "worktree-remove"]) {
      for (const path of [undefined, null, 12, "", "  ", ".", "../repo"]) {
        const result = await state.handlers.get(`git:${channel}`)!(null, path, join(tmpdir(), "other"));
        expect(result, channel).toMatchObject({ ok: false, error: expect.stringMatching(/路径/) });
        if (channel === "commit-batched") expect(result).toMatchObject({ batches: [] });
        if (channel === "cleanup-branches") expect(result).toMatchObject({ deleted: [], skipped: [] });
      }
    }
    expect(state.git).not.toHaveBeenCalled();
  });

  it("requires an explicit path for AI messages and forwards the draft separately from scoped files", async () => {
    registerGitWriteIpc();
    const { generateAiMessage } = await import("./git-commit-ai");
    const handler = state.handlers.get("git:ai-message")!;
    await expect(handler(null)).rejects.toThrow(/路径/);
    await expect(handler(null, "relative")).rejects.toThrow(/路径/);
    expect(generateAiMessage).not.toHaveBeenCalled();
    const model = { modelId: "model" };
    const repo = join(tmpdir(), "repo");
    await handler(null, repo, model, "draft");
    expect(generateAiMessage).toHaveBeenCalledWith(repo, model, undefined, "draft");
  });
});
