import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionWorktree } from "@vela/shared";
import { useSessionWorktreeStore } from "./session-worktree";

function worktree(sessionId: string): SessionWorktree {
  return {
    sessionId,
    projectPath: `/projects/${sessionId}`,
    repoPath: `/projects/${sessionId}`,
    worktreePath: `/worktrees/${sessionId}`,
    path: `/worktrees/${sessionId}`,
    branch: `zen/${sessionId}`,
    createdAt: 1,
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.unstubAllGlobals();
});

describe("会话工作树目录", () => {
  it("按会话隔离工作目录，创建和移除不会改变其他会话", async () => {
    const session = {
      worktree: vi.fn(async () => null),
      createWorktree: vi.fn(async (id: string) => ({ ok: true, worktree: worktree(id) })),
      removeWorktree: vi.fn(async () => ({ ok: true })),
    };
    vi.stubGlobal("vela", { session });
    const store = useSessionWorktreeStore();

    await store.create("a");
    expect(store.cwd("a", "/projects/a")).toBe("/worktrees/a");
    expect(store.cwd("b", "/projects/b")).toBe("/projects/b");

    await store.remove("a");
    expect(store.cwd("a", "/projects/a")).toBe("/projects/a");
    expect(store.cwd("b", "/projects/b")).toBe("/projects/b");
  });

  it("加载某会话的绑定只更新该会话", async () => {
    vi.stubGlobal("vela", {
      session: { worktree: vi.fn(async (id: string) => id === "a" ? worktree(id) : null) },
    });
    const store = useSessionWorktreeStore();

    await Promise.all([store.load("a"), store.load("b")]);
    expect(store.cwd("a", "/projects/a")).toBe("/worktrees/a");
    expect(store.cwd("b", "/projects/b")).toBe("/projects/b");
  });
});

it("uses the host execution root for aggregate workcopies without fabricating a single worktree", async () => {
  vi.stubGlobal("vela", { session: { worktree: async () => null, root: async (id: string) => `/copies/${id}` } });
  const store = useSessionWorktreeStore();
  await store.load("a");
  expect(store.cwd("a", "/projects/a")).toBe("/copies/a");
  expect(store.current("a")).toBeNull();
  expect(store.cwd("b", "/projects/b")).toBeUndefined();
});

it("discards a late execution root after the session workcopy is reloaded", async () => {
  let resolve!: (value: string) => void;
  const old = new Promise<string>((done) => { resolve = done; });
  let calls = 0;
  vi.stubGlobal("vela", { session: { worktree: async () => null, root: () => ++calls === 1 ? old : Promise.resolve("/copies/new") } });
  const store = useSessionWorktreeStore();
  const first = store.load("a");
  await store.load("a");
  resolve("/copies/old");
  await first;
  expect(store.cwd("a", "/projects/a")).toBe("/copies/new");
});

it("never falls back to source while host root resolution is pending or failed", async () => {
  let reject!: (error: Error) => void;
  const root = new Promise<string>((_resolve, fail) => { reject = fail; });
  vi.stubGlobal("vela", { session: { worktree: async () => null, root: () => root } });
  const store = useSessionWorktreeStore();
  expect(store.cwd("a", "/source")).toBeUndefined();
  const pending = store.load("a");
  expect(store.cwd("a", "/source")).toBeUndefined();
  reject(new Error("Aggregate directory missing"));
  await expect(pending).rejects.toThrow("Aggregate directory missing");
  expect(store.cwd("a", "/source")).toBeUndefined();
  expect(store.rootError("a")).toBe("Aggregate directory missing");
});
