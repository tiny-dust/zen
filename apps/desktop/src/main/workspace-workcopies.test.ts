import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { WorkspaceCoordinator } from "./workspace-control";
import type { MutationRequest } from "./workspace-control";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAggregateWorkcopy,
  resolveAggregateWorkcopyRoot,
  removeAggregateWorkcopy,
  hasAggregateSessionWorkcopy,
  hasAggregateWorkcopyInWorkspace,
} from "./workspace-workcopies";

const exec = promisify(execFile);
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
let root: string;
let source: string;
let conn: Database.Database;
let mutations:WorkspaceCoordinator;
vi.mock("./workspace-control",async(importOriginal)=>({
  ...await importOriginal<typeof import("./workspace-control")>(),
  withWorkspaceMutation:async function<T>(request:MutationRequest,action:()=>T|Promise<T>):Promise<T> {
    const token=await mutations.begin(request);let success=false;
    try {const value=await action();success=true;return value;}
    finally {await mutations.finish(token,success);}
  },
}));
vi.mock("./model-db-connection", () => ({ getDb: () => conn }));
vi.mock("./workspace-db", () => ({
  getSession: (id: string) =>
    id === "session" ? { session: { workspaceId: "workspace" } } : null,
  getWorkspace: () => ({ path: source }),
}));
vi.mock("./zen-dir", () => ({ zenWorktreesRoot: () => join(root, "copies") }));
beforeEach(async () => {
  mutations=new WorkspaceCoordinator();
  root = await mkdtemp(join(tmpdir(), "zen-multi-workcopy-"));
  source = join(root, "source");
  conn = new Database(":memory:");
  conn.exec("CREATE TABLE session_worktrees(session_id TEXT PRIMARY KEY)");
  conn.exec(
    "CREATE TABLE chat_sessions(id TEXT PRIMARY KEY,workspace_id TEXT);INSERT INTO chat_sessions VALUES('session','workspace')",
  );
  for (const name of ["console/frontend", "auth/frontend"]) {
    const path = join(source, name);
    await mkdir(path, { recursive: true });
    await exec("git", ["init", "-q", "-b", "main"], { cwd: path });
    await writeFile(join(path, "source.txt"), "committed");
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
});
afterEach(async () => {
  conn.close();
  await rm(root, { recursive: true, force: true });
});
describe("physical aggregate workcopies", () => {
  it("keeps repository relative paths and source dirt out of the new workcopies", async () => {
    const front = join(source, "console/frontend"),
      auth = join(source, "auth/frontend");
    await writeFile(join(front, "source.txt"), "another session's dirt");
    await createAggregateWorkcopy("workspace", "session", [front, auth]);
    const actual = (await resolveAggregateWorkcopyRoot("session", source))!;
    expect(
      await readFile(join(actual, "console/frontend/source.txt"), "utf8"),
    ).toBe("committed");
    expect(
      await readFile(join(actual, "auth/frontend/source.txt"), "utf8"),
    ).toBe("committed");
    await writeFile(join(actual, "console/frontend/source.txt"), "isolated");
    expect(await readFile(join(front, "source.txt"), "utf8")).toBe(
      "another session's dirt",
    );
    await expect(resolveAggregateWorkcopyRoot("session", auth)).rejects.toThrow(
      "不匹配",
    );
  });
  it("rejects an unbound session or a repository outside the workspace", async () => {
    await expect(
      createAggregateWorkcopy("workspace", "unknown", [source]),
    ).rejects.toThrow("不匹配");
    await expect(
      createAggregateWorkcopy("workspace", "session", [root]),
    ).rejects.toThrow("不属于");
    expect(await resolveAggregateWorkcopyRoot("session", source)).toBeNull();
  });
  it("retains binding and content on dirty removal, then safely removes a clean copy", async () => {
    await createAggregateWorkcopy("workspace", "session", [
      join(source, "console/frontend"),
    ]);
    const actual = (await resolveAggregateWorkcopyRoot("session", source))!;
    expect(hasAggregateSessionWorkcopy("session")).toBe(true);
    expect(hasAggregateWorkcopyInWorkspace("workspace")).toBe(true);
    const file = join(actual, "console/frontend/source.txt");
    await writeFile(file, "keep my changes");
    await expect(
      removeAggregateWorkcopy("workspace", "session"),
    ).rejects.toThrow("修改");
    expect(await readFile(file, "utf8")).toBe("keep my changes");
    expect(hasAggregateSessionWorkcopy("session")).toBe(true);
    await writeFile(file, "committed");
    await removeAggregateWorkcopy("workspace", "session");
    expect(hasAggregateSessionWorkcopy("session")).toBe(false);
    expect(await resolveAggregateWorkcopyRoot("session", source)).toBeNull();
  });
  it("fails closed when a nested working repository disappears", async () => {
    await createAggregateWorkcopy("workspace", "session", [
      join(source, "console/frontend"),
    ]);
    const actual = (await resolveAggregateWorkcopyRoot("session", source))!;
    await rm(join(actual, "console/frontend"), {
      recursive: true,
      force: true,
    });
    await expect(
      resolveAggregateWorkcopyRoot("session", source),
    ).rejects.toThrow("丢失");
  });
  it("can resume partial removal after a later worktree was locked", async () => {
    const front = join(source, "console/frontend"),
      auth = join(source, "auth/frontend");
    await createAggregateWorkcopy("workspace", "session", [front, auth]);
    const actual = (await resolveAggregateWorkcopyRoot("session", source))!;
    const authCopy = join(actual, "auth/frontend");
    await exec("git", ["worktree", "lock", authCopy], { cwd: auth });
    await expect(
      removeAggregateWorkcopy("workspace", "session"),
    ).rejects.toThrow();
    expect(hasAggregateSessionWorkcopy("session")).toBe(true);
    await exec("git", ["worktree", "unlock", authCopy], { cwd: auth });
    await expect(
      removeAggregateWorkcopy("workspace", "session"),
    ).resolves.toBeUndefined();
    expect(hasAggregateSessionWorkcopy("session")).toBe(false);
  });
});

it("hands off only this chat's file contents, new files and deletions while preserving all source dirt", async () => {
  const front = join(source, "console/frontend");
  await writeFile(join(front, "unrelated.txt"), "other chat's untracked content");
  await writeFile(join(front, "source.txt"), "this chat's edit\n");
  await writeFile(join(front, "new.txt"), "this chat's new file\n");
  const before = (await exec("git", ["symbolic-ref", "--short", "HEAD"], { cwd: front })).stdout.trim();
  await createAggregateWorkcopy("workspace", "session", [front], [{ path: front, files: ["source.txt", "new.txt"] }]);
  const actual = (await resolveAggregateWorkcopyRoot("session", source))!;
  const target = join(actual, "console/frontend");
  expect(await readFile(join(target, "source.txt"), "utf8")).toBe("this chat's edit\n");
  expect(await readFile(join(target, "new.txt"), "utf8")).toBe("this chat's new file\n");
  await expect(readFile(join(target, "unrelated.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(front, "source.txt"), "utf8")).toBe("this chat's edit\n");
  expect(await readFile(join(front, "unrelated.txt"), "utf8")).toBe("other chat's untracked content");
  expect((await exec("git", ["symbolic-ref", "--short", "HEAD"], { cwd: front })).stdout.trim()).toBe(before);
  expect((await mutations.overview("workspace", actual, "session")).changes.map(change => change.path)).toEqual(expect.arrayContaining(["source.txt", "new.txt"]));
});

it("preserves deleted files as deletions in the transferred worktree", async () => {
  const front = join(source, "console/frontend");
  await rm(join(front, "source.txt"));
  await createAggregateWorkcopy("workspace", "session", [front], [{ path: front, files: ["source.txt"] }]);
  const actual = (await resolveAggregateWorkcopyRoot("session", source))!;
  await expect(readFile(join(actual, "console/frontend/source.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await exec("git", ["status", "--porcelain"], { cwd: join(actual, "console/frontend") })).stdout).toContain("D source.txt");
});

it("binds two repository worktrees carrying tracked/untracked/deleted chat changes together", async () => {
  const front = join(source, "console/frontend"), auth = join(source, "auth/frontend");
  await writeFile(join(front, "source.txt"), "console edited\n");
  await writeFile(join(front, "console-new.txt"), "new console\n");
  await rm(join(auth, "source.txt"));
  await writeFile(join(auth, "auth-new.txt"), "new auth\n");
  await writeFile(join(auth, "unrelated.txt"), "keep only in source\n");
  await createAggregateWorkcopy("workspace", "session", [front, auth], [
    { path: front, files: ["source.txt", "console-new.txt"] },
    { path: auth, files: ["source.txt", "auth-new.txt"] },
  ]);
  const actual = (await resolveAggregateWorkcopyRoot("session", source))!;
  expect(hasAggregateSessionWorkcopy("session")).toBe(true);
  expect(await readFile(join(actual, "console/frontend/source.txt"), "utf8")).toBe("console edited\n");
  expect(await readFile(join(actual, "console/frontend/console-new.txt"), "utf8")).toBe("new console\n");
  await expect(readFile(join(actual, "auth/frontend/source.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(actual, "auth/frontend/auth-new.txt"), "utf8")).toBe("new auth\n");
  await expect(readFile(join(actual, "auth/frontend/unrelated.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(front, "source.txt"), "utf8")).toBe("console edited\n");
  expect(await readFile(join(auth, "unrelated.txt"), "utf8")).toBe("keep only in source\n");
});
