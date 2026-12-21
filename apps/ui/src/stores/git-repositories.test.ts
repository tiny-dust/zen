import { createPinia, disposePinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GitLogEntry, GitRepository, GitStatus } from "@vela/shared";
import { useChatStore } from "@/stores/chat";
import { useWorkspaceStore } from "@/stores/workspace";
import { useGitStore } from "./git";

const rootRepo: GitRepository = { path: "/project", relativePath: ".", name: "project" };
const nestedRepo: GitRepository = { path: "/project/packages/ui", relativePath: "packages/ui", name: "ui" };

function gitStatus(branch: string): GitStatus {
  return { branch, files: [] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function gitApi() {
  return {
    discover: vi.fn(async () => [rootRepo, nestedRepo]),
    info: vi.fn(async (path: string) => ({ repo: path, branch: path === rootRepo.path ? "main" : "feature/ui" })),
    status: vi.fn(async (path: string) => gitStatus(path === rootRepo.path ? "main" : "feature/ui")),
    branches: vi.fn(async () => ({ local: [], remote: [] })),
    pr: vi.fn(async () => null),
    log: vi.fn(async (): Promise<GitLogEntry[]> => []),
    stashList: vi.fn(async () => []),
    checkout: vi.fn(async () => ({ ok: true })),
  };
}

let pinia: ReturnType<typeof createPinia>;

beforeEach(() => {
  localStorage.clear();
  pinia = createPinia();
  setActivePinia(pinia);
  const workspaces = useWorkspaceStore();
  workspaces.groups = [{
    id: "project",
    name: "Project",
    path: "/project",
    kind: "workspace",
    pinned: false,
    archived: false,
    createdAt: 1,
    sessions: [],
  }];
  const chat = useChatStore();
  chat.sessionId = "session-a";
  chat.sessionWorkspaceId = "project";
});

afterEach(() => {
  vi.unstubAllGlobals();
  disposePinia(pinia);
});

describe("多个 Git 仓库的会话级选择", () => {
  it("首次仓库扫描迟到时仍保留从会话变更选中的隔离副本", async () => {
    const git = gitApi();
    const discovery = deferred<GitRepository[]>();
    git.discover.mockReturnValueOnce(discovery.promise);
    vi.stubGlobal("vela", { git });
    const store = useGitStore();
    const scanned = store.refreshRepositories();
    const copyPath = "/worktrees/session-a/console";
    await store.selectRepository(copyPath);

    discovery.resolve([rootRepo, nestedRepo]);
    await scanned;

    expect(store.cwd()).toBe(copyPath);
    expect(store.repositories.map(repo => repo.path)).toEqual([rootRepo.path, nestedRepo.path, copyPath]);
    await store.refreshStatus();
    expect(git.status).toHaveBeenLastCalledWith(copyPath);
  });

  it("刷新保留显式隔离副本，切换会话时副本列表和选择互不串用", async () => {
    const git = gitApi();
    vi.stubGlobal("vela", { git });
    const store = useGitStore();
    await store.refreshRepositories();
    const copyPath = "/worktrees/session-a/console";
    await store.selectRepository(copyPath);
    await store.refreshRepositories();
    expect(store.cwd()).toBe(copyPath);

    const chat = useChatStore();
    chat.sessionId = "session-b";
    await nextTick();
    await store.refreshRepositories();
    expect(store.cwd()).toBe(rootRepo.path);
    expect(store.repositories.map(repo => repo.path)).not.toContain(copyPath);

    chat.sessionId = "session-a";
    await nextTick();
    await store.refreshRepositories();
    expect(store.cwd()).toBe(copyPath);
    expect(store.repositories.map(repo => repo.path)).toContain(copyPath);
  });

  it("旧会话的扫描响应不会把隔离副本带进新会话", async () => {
    const git = gitApi();
    const oldDiscovery = deferred<GitRepository[]>();
    git.discover.mockReturnValueOnce(oldDiscovery.promise);
    vi.stubGlobal("vela", { git });
    const store = useGitStore();
    const oldScan = store.refreshRepositories();
    await store.selectRepository("/worktrees/session-a/console");

    useChatStore().sessionId = "session-b";
    await nextTick();
    await store.refreshRepositories();
    oldDiscovery.resolve([{ path: "/stale-a", relativePath: ".", name: "stale" }]);
    await oldScan;

    expect(store.cwd()).toBe(rootRepo.path);
    expect(store.repositories).toEqual([rootRepo, nestedRepo]);
  });

  it("切走再切回同一会话时，前一代扫描不得覆盖新扫描或清除其loading", async () => {
    const git = gitApi();
    const firstA = deferred<GitRepository[]>();
    const nextA = deferred<GitRepository[]>();
    git.discover.mockReturnValueOnce(firstA.promise).mockResolvedValueOnce([rootRepo, nestedRepo]).mockReturnValueOnce(nextA.promise);
    vi.stubGlobal("vela", { git });
    const store = useGitStore();
    const oldScan = store.refreshRepositories();
    await store.selectRepository("/worktrees/session-a/console");
    const chat = useChatStore();
    chat.sessionId = "session-b";
    await nextTick();
    await store.refreshRepositories();
    chat.sessionId = "session-a";
    await nextTick();
    const currentScan = store.refreshRepositories();

    firstA.resolve([{ path: "/stale-a", relativePath: ".", name: "stale" }]);
    await oldScan;
    expect(store.repositories).toEqual([]);
    expect(store.repositoriesLoading).toBe(true);

    nextA.resolve([rootRepo, nestedRepo]);
    await currentScan;
    expect(store.cwd()).toBe("/worktrees/session-a/console");
    expect(store.repositories.map(repo => repo.path)).not.toContain("/stale-a");
  });

  it("发现根仓库与子仓库，默认展示根仓库，切换后读取都指向所选仓库", async () => {
    const git = gitApi();
    vi.stubGlobal("vela", { git });
    const store = useGitStore();
    await store.refreshRepositories();
    await vi.waitFor(() => expect(store.repositoryBranches[nestedRepo.path]).toBe("feature/ui"));

    expect(store.repositories).toEqual([rootRepo, nestedRepo]);
    expect(store.cwd()).toBe(rootRepo.path);
    expect(store.branch).toBe("main");

    await store.selectRepository(nestedRepo.path);
    expect(store.cwd()).toBe(nestedRepo.path);
    expect(store.branch).toBe("feature/ui");
    expect(git.status).toHaveBeenCalledWith(nestedRepo.path);
    expect(git.branches).toHaveBeenCalledWith(nestedRepo.path);
    expect(git.log).toHaveBeenCalledWith(nestedRepo.path, undefined);
    expect(git.stashList).toHaveBeenCalledWith(nestedRepo.path);
    await store.checkout("feature/next");
    expect(git.checkout).toHaveBeenCalledWith(nestedRepo.path, "feature/next");
  });

  it("快速切换仓库和会话时，旧请求不会覆写当前仓库或错误地复用选择", async () => {
    const git = gitApi();
    const oldStatus = deferred<GitStatus>();
    git.status.mockImplementation((path: string) =>
      path === rootRepo.path ? oldStatus.promise : Promise.resolve(gitStatus("feature/ui")));
    vi.stubGlobal("vela", { git });
    const store = useGitStore();
    await store.refreshRepositories();
    await store.selectRepository(nestedRepo.path);
    oldStatus.resolve(gitStatus("stale-main"));
    await nextTick();
    expect(store.branch).toBe("feature/ui");

    const chat = useChatStore();
    chat.sessionId = "session-b";
    await nextTick();
    await store.refreshRepositories();
    expect(store.cwd()).toBe(rootRepo.path);

    chat.sessionId = "session-a";
    await nextTick();
    await store.refreshRepositories();
    expect(store.cwd()).toBe(nestedRepo.path);
  });

  it("切走会话后，旧会话仓库的迟到状态不会写入新会话", async () => {
    const git = gitApi();
    const delayedNested = deferred<GitStatus>();
    git.status.mockImplementation((path: string) =>
      path === nestedRepo.path ? delayedNested.promise : Promise.resolve(gitStatus("main")));
    vi.stubGlobal("vela", { git });
    const store = useGitStore();
    await store.refreshRepositories();
    await vi.waitFor(() => expect(store.branch).toBe("main"));

    const switching = store.selectRepository(nestedRepo.path);
    await vi.waitFor(() => expect(git.status).toHaveBeenCalledWith(nestedRepo.path));
    const chat = useChatStore();
    chat.sessionId = "session-b";
    await nextTick();
    await store.refreshRepositories();
    await vi.waitFor(() => expect(store.branch).toBe("main"));

    delayedNested.resolve(gitStatus("stale-feature"));
    await switching;
    expect(store.cwd()).toBe(rootRepo.path);
    expect(store.branch).toBe("main");
  });

  it("父仓库忽略独立子仓库的改动条目，空文件集不能提交全部", async () => {
    const git = gitApi();
    git.status.mockImplementation(async (path: string) => path === rootRepo.path
      ? {
          branch: "main",
          files: [
            { path: "packages/ui/", x: "?", y: "?", add: 0, del: 0, untracked: true },
            { path: "README.md", x: " ", y: "M", add: 1, del: 0, untracked: false },
          ],
        }
      : gitStatus("feature/ui"));
    vi.stubGlobal("vela", { git });
    const store = useGitStore();
    await store.refreshRepositories();
    await store.refreshStatus();
    expect(store.files.map((file) => file.path)).toEqual(["README.md"]);

    const result = await store.commit("test", []);
    expect(result.ok).toBe(false);
    expect(store.files.map((file) => file.path)).toEqual(["README.md"]);
  });
});

it("cannot restore a source repository selection when execution-root resolution fails", async () => {
  const { useSessionWorktreeStore } = await import("./session-worktree");
  const git = gitApi();
  vi.stubGlobal("vela", { git, session: { worktree: async () => null, root: async () => { throw new Error("Workcopy unavailable"); } } });
  const store = useGitStore();
  await expect(useSessionWorktreeStore().load("session-a")).rejects.toThrow("Workcopy unavailable");
  await store.selectRepository("/project");
  await store.checkout("main");
  expect(store.cwd()).toBeUndefined();
  expect(git.discover).not.toHaveBeenCalled();
  expect(git.checkout).not.toHaveBeenCalled();
  expect(store.repositoryError).toBe("Workcopy unavailable");
});

it("does not run a delayed checkout in the newly active workspace", async () => {
  const git = gitApi();
  const first = deferred<GitRepository[]>();
  git.discover.mockReturnValueOnce(first.promise);
  vi.stubGlobal("vela", { git });
  const workspaces = useWorkspaceStore();
  workspaces.groups.push({ ...workspaces.groups[0]!, id: "other", path: "/other" });
  const store = useGitStore();
  const switching = store.checkout("previous-branch");
  useChatStore().sessionWorkspaceId = "other";
  await nextTick();
  await store.refreshRepositories();
  first.resolve([rootRepo]);
  expect((await switching).ok).toBe(false);
  expect(git.checkout).not.toHaveBeenCalled();
});

it("restores only valid Git views for the original workspace", async () => {
  const git = gitApi();
  vi.stubGlobal("vela", { git });
  const store = useGitStore();
  await store.refreshRepositories();
  store.activeDiffTab = "@branches";
  useChatStore().sessionId = "session-b";
  await nextTick();
  await store.refreshRepositories();
  expect(store.activeDiffTab).toBe("graph");
  useChatStore().sessionId = "session-a";
  await nextTick();
  await store.refreshRepositories();
  expect(store.activeDiffTab).toBe("@branches");
});

it("keeps a pending push visible only in the repository it belongs to", async () => {
  const first = deferred<{ ok: boolean }>();
  const git = { ...gitApi(), push: vi.fn(() => first.promise) };
  git.discover.mockResolvedValueOnce([rootRepo]).mockResolvedValueOnce([nestedRepo]).mockResolvedValueOnce([rootRepo]);
  vi.stubGlobal("vela", { git });
  const store = useGitStore();
  await store.refreshRepositories();
  const pushing = store.push();
  await vi.waitFor(() => expect(store.opBusy).toBe("push"));
  useChatStore().sessionId = "other";
  await nextTick();
  await store.refreshRepositories();
  expect(store.opBusy).toBe("");
  expect(store.mutationBusy).toBe(false);
  useChatStore().sessionId = "session-a";
  await nextTick();
  await store.refreshRepositories();
  expect(store.opBusy).toBe("push");
  first.resolve({ ok: true });
  await pushing;
  expect(store.mutationBusy).toBe(false);
});

it("并发展开 diff 各自返回原始结果，晚到结果不覆盖当前 tab，切仓后丢弃旧内容", async () => {
  const slow = deferred<string>();
  const obsolete = deferred<string>();
  const diff = vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValueOnce("new").mockReturnValueOnce(obsolete.promise);
  vi.stubGlobal("vela", { git: { ...gitApi(), diff } });
  const store = useGitStore();
  await store.refreshRepositories();
  const first = store.openFileTab("a.ts", "staged");
  expect(await store.openFileTab("b.ts", "unstaged")).toBe("new");
  slow.resolve("old");
  expect(await first).toBe("old");
  expect(store.selectedPath).toBe("b.ts");
  expect(store.diff).toBe("new");
  expect(diff).toHaveBeenCalledTimes(2);
  const third = store.openFileTab("a.ts", "unstaged");
  await store.selectRepository(nestedRepo.path);
  obsolete.resolve("from previous repository");
  expect(await third).toBeUndefined();
  expect(store.diff).toBe("");
});

it("图谱分页沿用当前筛选，忽略前一分支的迟到响应，切仓后恢复全部", async () => {
  const git = gitApi();
  vi.stubGlobal("vela", { git });
  const store = useGitStore();
  await store.refreshRepositories();
  await vi.waitFor(() => expect(store.branch).toBe("main"));
  const page = Array.from({ length: 200 }, (_, i) => ({
    hash: String(i), parents: [], author: "test", time: 1, refs: [], subject: "commit",
  }));
  const pending = deferred<GitLogEntry[]>();
  git.log.mockResolvedValueOnce(page).mockReturnValueOnce(pending.promise);
  await store.setLogRef("refs/remotes/origin/topic");
  const more = store.loadMoreLog();
  expect(git.log).toHaveBeenLastCalledWith(rootRepo.path, "refs/remotes/origin/topic", 200);
  git.log.mockResolvedValueOnce(page.slice(0, 1));
  await store.setLogRef("refs/heads/main");
  pending.resolve(page.slice(5));
  await more;
  expect(store.log).toEqual(page.slice(0, 1));
  expect(store.hasMoreLog).toBe(false);
  await store.selectRepository(nestedRepo.path);
  expect(store.logRef).toBe("");
  expect(git.log).toHaveBeenLastCalledWith(nestedRepo.path, undefined);
  expect(git.checkout).not.toHaveBeenCalled();
});
