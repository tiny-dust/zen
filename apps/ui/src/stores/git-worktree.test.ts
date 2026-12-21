import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";

const worktreePath = vi.hoisted(() => ({ ref: null as unknown as { value: string } }));

vi.mock("@/stores/chat", () => ({
  useChatStore: () => ({
    sessionId: "s1",
    sessionWorkspaceId: "ws-1",
    effectiveSelection: { providerId: null, modelId: null },
    refreshGit: () => undefined,
  }),
}));
vi.mock("@/stores/workspace", () => ({
  useWorkspaceStore: () => ({ pathOf: () => "/project" }),
}));
vi.mock("@/stores/session-worktree", () => ({
  useSessionWorktreeStore: () => ({
    cwd: (id: string, localPath: string | undefined) =>
      id === "s1" && worktreePath.ref.value ? worktreePath.ref.value : localPath,
  }),
}));
vi.mock("@/stores/right-panel", () => ({
  useRightPanelStore: () => ({ ensureTab: vi.fn() }),
}));

worktreePath.ref = ref("");

import { useGitStore } from "./git";

const discover = vi.fn();

function stubZen() {
  vi.stubGlobal("vela", {
    git: {
      discover,
      status: vi.fn(async () => ({ branch: "main", files: [] })),
      branches: vi.fn(async () => ({ local: [], remote: [] })),
      log: vi.fn(async () => []),
      stashList: vi.fn(async () => []),
      pr: vi.fn(async () => null),
    },
  });
}

describe("git store 会话工作树", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    discover.mockReset();
    worktreePath.ref.value = "";
    stubZen();
  });

  it("有工作树时在 worktree 路径下发现仓库，切换后重新扫描", async () => {
    discover.mockImplementation(async (root: string) => [{
      path: root,
      relativePath: ".",
      name: "repo",
    }]);
    const store = useGitStore();
    await store.refreshRepositories();
    expect(discover).toHaveBeenLastCalledWith("/project");

    worktreePath.ref.value = "/worktrees/s1";
    await store.refreshRepositories();
    expect(discover).toHaveBeenLastCalledWith("/worktrees/s1");
    expect(store.repositories.map((repo) => repo.path)).toEqual(["/worktrees/s1"]);
  });
});

describe("Git 工作树移除", () => {
  const path = "/cache/old/session/release/develop";
  const linked = {
    path, branch: "detached@abc1234", head: "abc1234", kind: "linked" as const, detached: true,
    operable: true, bare: false, locked: false, current: false, missing: false, prunable: false,
  };
  const main = { ...linked, path: "/project", branch: "main", kind: "main" as const, detached: false };
  const remove = vi.fn();

  beforeEach(async () => {
    setActivePinia(createPinia());
    discover.mockResolvedValue([{ path: main.path, name: "project", relativePath: "." }]);
    worktreePath.ref.value = "";
    stubZen();
    remove.mockReset().mockResolvedValue({ ok: true });
    Object.assign(window.vela!.git, {
      removeWorktree: remove,
      worktrees: vi.fn(async () => ({ repos: [{ worktrees: [main] }] })),
    });
    const store = useGitStore();
    await store.refreshRepositories();
    store.worktrees = [main, linked];
  });

  it("删除仅由面板选中的链接副本，成功返回原仓，失败保留选择", async () => {
    const store = useGitStore();
    await store.selectTree(path);
    expect(store.cwd()).toBe(path);
    remove.mockResolvedValueOnce({ ok: false, error: "工作树内仍有修改" });
    await expect(store.removeTree(path)).rejects.toThrow("仍有修改");
    expect(store.cwd()).toBe(path);
    expect(store.worktrees).toHaveLength(2);
    await store.removeTree(path);
    expect(remove).toHaveBeenCalledWith(main.path, path);
    expect(store.cwd()).toBe(main.path);
    expect(store.worktrees).toEqual([main]);
  });

  it("已关闭的丢失目录允许按 Git 标记清理，禁止移除有锁、会话绑定和当前使用的目录", async () => {
    const store = useGitStore();
    const gone = { ...linked, operable: false, missing: true, prunable: true };
    for (const tree of [main, { ...linked, current: true }, { ...linked, sessionId: "s1" },
      { ...gone, locked: true }, { ...gone, prunable: false }, { ...gone, blockedReason: "保护中" }]) {
      store.worktrees = [tree];
      expect(store.canRemoveTree(tree)).toBe(false);
      await expect(store.removeTree(tree.path)).rejects.toThrow();
    }
    expect(remove).not.toHaveBeenCalled();
    store.worktrees = [main, gone];
    await store.closeTree(path);
    expect(store.isClosed(path)).toBe(true);
    remove.mockResolvedValueOnce({ ok: true, pruned: true });
    await store.removeTree(path);
    expect(remove).toHaveBeenCalledWith(main.path, path, true);
    expect(store.isClosed(path)).toBe(false);
  });

  it("外部移除选中副本后重新扫描能回到主仓", async () => {
    const store = useGitStore();
    await store.selectTree(path);
    await store.refreshTrees();
    expect(store.cwd()).toBe(main.path);
  });
});
