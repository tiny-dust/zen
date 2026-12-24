import { defineStore } from "pinia";
import { computed, ref, watch } from "vue";

import type {
  GitBranchInfo,
  GitBranches,
  GitFileChange,
  GitLogEntry,
  GitPullRequest,
  GitRepository,
  GitStashEntry,
  GitStatus,
  GitSyncResult,
  RepoWorktree,
} from "@vela/shared";
import { toast } from "@/components/ui/toast";
import { useChatStore } from "@/stores/chat";
import { useRightPanelStore } from "@/stores/right-panel";
import { useSessionWorktreeStore } from "@/stores/session-worktree";
import { useWorkspaceStore } from "@/stores/workspace";
import { i18n } from "@/locales";
import { worktreeRemovalBlock } from "@/lib/worktree-removal";

export type DiffLayout = "single" | "double";

/** diff 侧别：工作区（git diff）或暂存区（git diff --cached） */
export type DiffSide = "unstaged" | "staged";

/** porcelain 状态对里未合并（冲突）的标记：UU/AU/UA/DU/UD/AA/DD */
export function isConflictChange(change: GitFileChange): boolean {
  return (
    change.x === "U" ||
    change.y === "U" ||
    (change.x === "A" && change.y === "A") ||
    (change.x === "D" && change.y === "D")
  );
}

/** 变更按 VS Code Source Control 语义分组：冲突 > 已暂存（x 有状态）> 更改（y 有状态或未跟踪） */
export function groupChanges(files: GitFileChange[]): {
  conflicts: GitFileChange[];
  staged: GitFileChange[];
  unstaged: GitFileChange[];
} {
  const conflicts: GitFileChange[] = [];
  const staged: GitFileChange[] = [];
  const unstaged: GitFileChange[] = [];
  for (const change of files) {
    if (isConflictChange(change)) {
      conflicts.push(change);
    } else {
      if (change.x !== " " && change.x !== "?") {
        staged.push(change);
      }
      if (change.untracked || (change.y !== " " && change.y !== "?")) {
        unstaged.push(change);
      }
    }
  }
  return { conflicts, staged, unstaged };
}

/** 提交/推送操作类型；空串 = 空闲。状态放 store：关闭提交弹窗后操作继续、信息卡仍能展示 loading */
export type GitOpKind = "commit" | "commit-push" | "push";

// POSIX、Windows 盘符和 UNC；拒绝相对路径，绝不让写操作回退到进程目录。
function absolute(path: string) {
  return /^(?:\/|[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(path) && !path.includes("\0");
}

export const useGitStore = defineStore("git", () => {
  const status = ref<GitStatus | null>(null);
  const branches = ref<GitBranches>({ local: [], remote: [] });
  const pullRequest = ref<GitPullRequest | null>(null);
  const selectedPath = ref("");
  const diff = ref("");
  const diffLoading = ref(false);
  const loading = ref(false);
  const branchesLoading = ref(false);
  const log = ref<GitLogEntry[]>([]);
  const logLoading = ref(false);
  const diffLayout = ref<DiffLayout>("single");
  const commitPanelOpen = ref(false);
  const branchPickerOpen = ref(false);
  const feedback = ref("");
  /** 贮藏列表（stash Popover 数据源）；打开浮层或操作后刷新 */
  const stashes = ref<GitStashEntry[]>([]);
  const stashesLoading = ref(false);
  /** 右侧 diff tab：图谱 tab 固定存在（"graph"），点击变更文件追加文件 tab */
  const diffTabs = ref<string[]>([]);
  const activeDiffTab = ref<string>("graph");
  /** 每个文件 tab 打开的侧别（同一路径可来自「已暂存」或「更改」分组） */
  const diffSides = ref<Record<string, DiffSide>>({});
  /** 当前展示 diff 的侧别 */
  const diffSide = ref<DiffSide>("unstaged");

  /** 目录内独立仓库；选择按会话及其实际工作目录保存，避免工作树间串仓库。 */
  const repositories = ref<GitRepository[]>([]);
  const repositoriesLoading = ref(false);
  const repositoryError = ref("");
  const repositoryBranches = ref<Record<string, string>>({});
  const selectedRepositoryPath = ref("");
  const selectedScopeKey = ref("");
  const selectionByScope = new Map<string, string>();
  // 只记住视图选择。恢复时扫描真实仓库，重新读取状态、分支与文件差异。
  const viewsByScope = new Map<string, {
    repo: string;
    tabs: string[];
    sides: Record<string, DiffSide>;
    active: string;
    logRef: string;
  }>();
  /** 扫描目录外的执行副本只属于当前会话及执行根目录，刷新不能退回共享源仓库。 */
  const additionalRepositoriesByScope = new Map<string, GitRepository[]>();
  // 不同目录的后台提交互不阻塞；多个会话实际操作同一仓库时仍共享忙碌状态。
  let mutationId = 0;
  const mutations = ref<Array<{ id: number; root?: string; kind: GitOpKind | "" }>>([]);
  const currentMutations = computed(() => mutations.value.filter(item => item.root === cwd()));
  const mutationBusy = computed(() => currentMutations.value.length > 0);
  const opBusy = computed(() => currentMutations.value.find(item => item.kind)?.kind ?? "");
  let discovery: { key: string; promise: Promise<void> } | null = null;
  let discoveryGeneration = 0;
  let summaryGeneration = 0;

  async function runMutation<T>(action: () => Promise<T>, kind: GitOpKind | "" = ""): Promise<T> {
    const id = ++mutationId;
    mutations.value.push({ id, root: cwd(), kind });
    try {
      return await action();
    } finally {
      mutations.value = mutations.value.filter(item => item.id !== id);
    }
  }

  function reportReadError(error: unknown, key: string, root: string) {
    if (isCurrentRepository(key, root)) {
      repositoryError.value = error instanceof Error ? error.message : String(error);
    }
  }

  function directoryScope() {
    const chat = useChatStore();
    const localPath = useWorkspaceStore().pathOf(chat.sessionWorkspaceId);
    const root = useSessionWorktreeStore().cwd(chat.sessionId, localPath);
    return { key: `${chat.sessionWorkspaceId || "common"}\0${chat.sessionId}\0${root ?? ""}`, root };
  }

  const scopeKey = computed(() => directoryScope().key);

  const selectedTrees = ref(new Map<string, string>());
  const repoKey = computed(() => `${selectedScopeKey.value}\0${selectedRepositoryPath.value}`);
  const worktreePath = computed(() => selectedTrees.value.get(repoKey.value) ?? selectedRepositoryPath.value);
  const contextKey = computed(() => `${repoKey.value}\0${worktreePath.value}`);
  const drafts = ref(new Map<string, string>());
  const draft = computed({
    get: () => drafts.value.get(contextKey.value) ?? "",
    set: (message: string) => {
      if (!cwd()) return;
      if (message) drafts.value.set(contextKey.value, message);
      else drafts.value.delete(contextKey.value);
    },
  });

  function cwd(): string | undefined {
    if (!directoryScope().root) return undefined;
    return selectedScopeKey.value === scopeKey.value && absolute(worktreePath.value)
      && repositories.value.some((repo) => repo.path === selectedRepositoryPath.value)
      ? worktreePath.value
      : undefined;
  }

  const worktrees = ref<RepoWorktree[]>([]);
  const treesLoading = ref(false);
  const treesError = ref("");
  const closedTrees = ref(new Set<string>());
  const treeKey = (path: string) => `${repoKey.value}\0${path}`;
  const isClosed = (path: string) => closedTrees.value.has(treeKey(path));
  let treeRequest = 0;
  async function refreshTrees() {
    const root = selectedRepositoryPath.value;
    if (!cwd() || !window.vela?.git?.worktrees) return;
    const request = ++treeRequest;
    treesLoading.value = true;
    treesError.value = "";
    try {
      const result = await window.vela.git.worktrees(root, directoryScope().root);
      if (request !== treeRequest) return;
      worktrees.value = result.repos[0]?.worktrees.filter(tree => absolute(tree.path)) ?? [];
      treeCounts.value[root] = worktrees.value.length;
      treesError.value = result.error ?? "";
      // 其它客户端可能已经移除了面板选中的副本。仅在成功取得新清单后回到原仓。
      const selected = selectedTrees.value.get(repoKey.value);
      if (!result.error && selected && selected !== root && worktrees.value.some(t => t.path === root && t.operable)
        && !worktrees.value.some(t => t.path === selected && t.operable)) {
        await selectTree(root);
      }
    } catch (error) {
      if (request === treeRequest) treesError.value = String(error);
    } finally {
      if (request === treeRequest) treesLoading.value = false;
    }
  }

  async function selectTree(path: string) {
    if (!cwd() || mutationBusy.value || !absolute(path)) return;
    if (path !== selectedRepositoryPath.value && !worktrees.value.some(t => t.path === path && t.operable)) return;
    closedTrees.value.delete(treeKey(path));
    if (cwd() === path) return;
    selectedTrees.value.set(repoKey.value, path);
    reset();
    await Promise.all([refreshStatus(), refreshBranches(), refreshLog(), refreshStashes()]);
  }

  async function closeTree(path: string) {
    if (mutationBusy.value || !worktrees.value.some(t => t.path === path && t.kind === "linked")) return;
    if (cwd() === path) {
      const fallback = worktrees.value.find(t => t.kind === "main" && t.operable);
      if (!fallback) return;
      void selectTree(fallback.path);
    }
    closedTrees.value.add(treeKey(path));
  }

  async function createTree(branchName: string) {
    const root = cwd();
    const key = contextKey.value;
    const api = window.vela?.git;
    if (!api?.createWorktree) throw new Error(i18n.global.t("worktree.createFailed"));
    if (!root || mutationBusy.value || !branchName.trim()) return;
    const result = await runMutation(() => api.createWorktree(root, branchName.trim()));
    if (key !== contextKey.value) return;
    if (!result.ok) throw new Error(result.error || i18n.global.t("worktree.createFailed"));
    if (result.path) closedTrees.value.delete(treeKey(result.path));
    await Promise.all([refreshTrees(), refreshBranches()]);
  }

  const treeRemovalBlock = (tree: RepoWorktree) => worktreeRemovalBlock(tree, selectedRepositoryPath.value);
  const canRemoveTree = (tree: RepoWorktree) => !treeRemovalBlock(tree);

  async function removeTree(path: string, pruneOnly?: boolean) {
    const repo = selectedRepositoryPath.value;
    const key = contextKey.value;
    const tree = worktrees.value.find(t => t.path === path);
    const api = window.vela?.git;
    if (!api?.removeWorktree) throw new Error(i18n.global.t("worktree.removeFailed"));
    if (!cwd() || !absolute(repo) || !absolute(path) || mutationBusy.value || !tree || !canRemoveTree(tree)) {
      throw new Error((tree && treeRemovalBlock(tree)) || i18n.global.t("worktree.removeFailed"));
    }
    const result = await runMutation(() => pruneOnly || tree.missing
      ? api.removeWorktree(repo, path, true)
      : api.removeWorktree(repo, path));
    if (key !== contextKey.value) return;
    if (!result.ok) throw new Error(result.error || i18n.global.t("worktree.removeFailed"));
    drafts.value.delete(treeKey(path));
    closedTrees.value.delete(treeKey(path));
    worktrees.value = worktrees.value.filter(t => t.path !== path);
    treeCounts.value[repo] = worktrees.value.length;
    toast.ok(i18n.global.t(result.pruned ? "worktree.removedPruned" : "worktree.removed", { branch: tree.branch }));
    if (cwd() === path) await selectTree(repo);
    if (repo !== selectedRepositoryPath.value) return;
    await Promise.all([refreshTrees(), refreshBranches()]);
  }

  watch(repoKey, () => {
    treeRequest++;
    worktrees.value = [];
    treesError.value = "";
    treesLoading.value = false;
  }, { flush: "sync" });

  // 仅在 Git 工作台打开或手动刷新时读取其余仓库；轮询仍只针对当前树。
  type Summary = { dirty: number; branch: string; ahead?: number; behind?: number };
  const summaries = ref<Record<string, Summary | null>>({});
  const treeCounts = ref<Record<string, number>>({});
  const summariesLoading = ref(false);
  let overviewRequest = 0;
  const pathForRepository = (path: string) => selectedTrees.value.get(`${scopeKey.value}\0${path}`) ?? path;
  function recordSummary(path: string, data: GitStatus | null) {
    summaries.value[path] = data && { dirty: data.files.length, branch: data.branch, ahead: data.ahead, behind: data.behind };
  }
  watch(scopeKey, () => {
    overviewRequest++;
    summariesLoading.value = false;
    summaries.value = {};
    treeCounts.value = {};
  }, { flush: "sync" });

  async function refreshSummaries(treesOnly = false) {
    const api = window.vela?.git;
    if (!api || !cwd()) return;
    const request = ++overviewRequest;
    const repos = repositories.value;
    const paths = new Set(treesOnly ? [] : repos.map(repo => pathForRepository(repo.path)));
    for (const tree of worktrees.value) if (tree.operable) paths.add(tree.path);
    paths.delete(cwd()!);
    const queue = [...paths];
    summariesLoading.value = true;
    const worker = async () => {
      while (request === overviewRequest && queue.length) {
        const path = queue.shift()!;
        const previous = summaries.value[path];
        const data = await api.status(path).catch(() => null);
        if (request !== overviewRequest) return;
        if (path !== cwd() && previous === summaries.value[path]) {
          recordSummary(path, data && withoutNestedRepositories(data, path));
        }
      }
    };
    const counts = async () => {
      if (treesOnly || !api.worktrees) return;
      const others = repos.map(repo => repo.path).filter(path => path !== selectedRepositoryPath.value);
      if (!others.length) return;
      const result = await api.worktrees(others).catch(() => null);
      if (request !== overviewRequest || !result) return;
      for (const repo of result.repos) {
        for (const tree of repo.worktrees) treeCounts.value[tree.path] = repo.worktrees.length;
      }
    };
    try {
      await Promise.all([worker(), worker(), worker(), counts()]);
    } finally {
      if (request === overviewRequest) summariesLoading.value = false;
    }
  }
  async function loadRepositoryBranches(found: GitRepository[], key: string, generation: number) {
    const zen = window.vela;
    if (!zen?.git) return;
    // 只读分支摘要，避免对每个仓库运行昂贵的文件状态扫描。
    const workers = Array.from({ length: Math.min(4, found.length) }, async (_, index) => {
      for (let i = index; i < found.length; i += 4) {
        // 切到其它会话后不要继续给旧列表派发分支查询。
        if (scopeKey.value !== key || summaryGeneration !== generation) return;
        const repo = found[i];
        if (!repo) continue;
        try {
          const info = await zen.git.info(repo.path);
          if (scopeKey.value === key && summaryGeneration === generation) {
            const branch = repo.path === cwd() && status.value?.branch
              ? status.value.branch
              : info.branch;
            repositoryBranches.value = { ...repositoryBranches.value, [repo.path]: branch };
          }
        } catch {
          // 单仓库消失或权限不足时仍展示路径，其余仓库继续可用。
        }
      }
    });
    await Promise.all(workers);
  }

  async function refreshRepositories(): Promise<void> {
    const zen = window.vela;
    const { key, root } = directoryScope();
    if (!zen?.git?.discover || !root) {
      discoveryGeneration++;
      discovery = null;
      repositories.value = [];
      repositoriesLoading.value = false;
      selectedRepositoryPath.value = "";
      selectedScopeKey.value = "";
      repositoryBranches.value = {};
      reset();
      return;
    }
    if (discovery?.key === key) return discovery.promise;
    const generation = ++discoveryGeneration;
    const currentDiscovery = () => scopeKey.value === key && discoveryGeneration === generation;
    repositoriesLoading.value = true;
    repositoryError.value = "";
    const promise = (async () => {
      try {
        const discovered = (await zen.git.discover(root)).filter(item => absolute(item.path));
        if (!currentDiscovery()) return;
        const discoveredPaths = new Set(discovered.map(repo => repo.path));
        // 在响应到达时读取显式选择，覆盖「先点变更行、首次扫描稍后返回」的顺序。
        const additional = additionalRepositoriesByScope.get(key) ?? [];
        const found = [...discovered, ...additional.filter(repo => !discoveredPaths.has(repo.path))];
        repositories.value = found;
        const preferred = selectionByScope.get(key);
        const selected = found.find((repo) => repo.path === preferred)
          ?? found.find((repo) => repo.relativePath === ".")
          ?? found[0];
        const changed = selectedRepositoryPath.value !== (selected?.path ?? "");
        if (changed) reset();
        selectedRepositoryPath.value = selected?.path ?? "";
        selectedScopeKey.value = key;
        if (selected) selectionByScope.set(key, selected.path);
        repositoryBranches.value = {};
        void loadRepositoryBranches(found, key, ++summaryGeneration);
        if (changed && selected) {
          const previous = viewsByScope.get(key);
          if (previous?.repo === selected.path) {
            diffTabs.value = previous.tabs;
            diffSides.value = previous.sides;
            activeDiffTab.value = previous.active;
            logRef.value = previous.logRef;
          }
          viewsByScope.delete(key);
          void Promise.all([refreshStatus(), refreshBranches(), refreshLog(), refreshStashes()]);
        }
      } catch (error) {
        if (!currentDiscovery()) return;
        repositories.value = [];
        selectedRepositoryPath.value = "";
        selectedScopeKey.value = "";
        repositoryError.value = error instanceof Error ? error.message : String(error);
        reset();
      } finally {
        if (currentDiscovery()) repositoriesLoading.value = false;
      }
    })();
    discovery = { key, promise };
    try {
      await promise;
    } finally {
      if (discovery?.promise === promise) discovery = null;
    }
  }

  async function resolvedCwd(): Promise<string | undefined> {
    if (!cwd() && directoryScope().root) await refreshRepositories();
    return cwd();
  }

  // 解析仓库和执行操作都可能跨过一次工作区切换，即使两个工作区最终指向同一仓库。
  function isCurrentRepository(key: string, root: string) {
    return scopeKey.value === key && cwd() === root;
  }

  async function selectRepository(path: string, restoreTree = false): Promise<void> {
    const { key, root } = directoryScope();
    if (!root || !absolute(path)) return;
    if (mutationBusy.value) return;
    if (!repositories.value.some((repo) => repo.path === path)) {
      // 外部/Agent 创建的工作树不在扫描结果里：按作用域记忆，后续扫描仍能操作该副本。
      const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
      const repo = { path, relativePath: path, name };
      const known = additionalRepositoriesByScope.get(key) ?? [];
      additionalRepositoriesByScope.set(key, [...known.filter(item => item.path !== path), repo]);
      repositories.value = [...repositories.value, repo];
    }
    // 会话变更等外部调用明确指定绝对路径；仅工作台选仓时恢复上次查看的树。
    if (selectedRepositoryPath.value === path && selectedScopeKey.value === key) {
      if (!restoreTree) await selectTree(path);
      return;
    }
    if (!restoreTree) selectedTrees.value.delete(`${key}\0${path}`);
    repositoryError.value = "";
    selectedRepositoryPath.value = path;
    selectedScopeKey.value = key;
    selectionByScope.set(key, path);
    reset();
    await Promise.all([refreshStatus(), refreshBranches(), refreshLog(), refreshStashes()]);
  }

  /** commit AI 生成用的模型：当前会话生效模型（会话覆盖 > 全局默认）。
   *  全局兜底会按名称排序取第一个启用模型（当前是 glm-5.3 这类推理模型）：
   *  completeOnce 已对补全任务自动降最低推理档 + 放宽超时，仍显式传会话模型保持确定性 */
  function completionModel(): { providerId?: string; modelId?: string } {
    const sel = useChatStore().effectiveSelection;
    return sel.providerId && sel.modelId
      ? { providerId: sel.providerId, modelId: sel.modelId }
      : {};
  }

  const files = computed(() => status.value?.files ?? []);
  const branch = computed(() => status.value?.branch ?? "");
  const totalAdd = computed(() => files.value.reduce((sum, item) => sum + item.add, 0));
  const totalDel = computed(() => files.value.reduce((sum, item) => sum + item.del, 0));
  const hasChanges = computed(() => files.value.length > 0);
  /** VS Code 式三段分组：合并冲突 / 已暂存 / 更改 */
  const groups = computed(() => groupChanges(files.value));
  const conflictFiles = computed(() => groups.value.conflicts);
  const stagedFiles = computed(() => groups.value.staged);
  const unstagedFiles = computed(() => groups.value.unstaged);

  /** 未记录侧别时按状态推断：只有暂存区改动的文件看 --cached diff */
  function inferDiffSide(path: string): DiffSide {
    const change = files.value.find((item) => item.path === path);
    if (!change || isConflictChange(change) || change.untracked) {
      return "unstaged";
    }
    const stagedOnly = change.x !== " " && change.x !== "?" && (change.y === " " || change.y === "?");
    return stagedOnly ? "staged" : "unstaged";
  }

  /** 父仓库的 porcelain 会把独立子仓库记作 `?? child/`；只在该子仓库自己的视图展示。 */
  function withoutNestedRepositories(next: GitStatus, root: string): GitStatus {
    const parent = root.replace(/\\/g, "/").replace(/\/+$/, "");
    const nestedPaths = repositories.value
      .map((repo) => repo.path.replace(/\\/g, "/"))
      .filter((path) => path.startsWith(`${parent}/`))
      .map((path) => path.slice(parent.length + 1).replace(/\/+$/, ""));
    if (!nestedPaths.length) return next;
    return {
      ...next,
      files: next.files.filter((file) => {
        const path = file.path.replace(/\\/g, "/").replace(/\/+$/, "");
        return !nestedPaths.some((nested) => path === nested || path.startsWith(`${nested}/`));
      }),
    };
  }

  /** 应用一次 status 结果：更新文件列表并校正 tab/diff、同步 chat 分支信息 */
  function applyStatus(next: GitStatus | null) {
    const root = cwd();
    status.value = next && root ? withoutNestedRepositories(next, root) : next;
    if (root) recordSummary(root, status.value);
    if (next && root === selectedRepositoryPath.value) {
      repositoryBranches.value = {
        ...repositoryBranches.value,
        [selectedRepositoryPath.value]: next.branch,
      };
    }
    const valid = new Set(files.value.map((item) => item.path));
    // 文件已提交/被撤回后：关闭对应 diff tab；激活 tab 失效则回退到相邻 tab 或图谱
    diffTabs.value = diffTabs.value.filter((path) => valid.has(path));
    diffSides.value = Object.fromEntries(
      Object.entries(diffSides.value).filter(([path]) => valid.has(path)),
    );
    // 图谱 / 变更 / 分支是面板固定视图（"graph" 与 "@xxx"），不是文件路径，不参与失效清理
    const fixedView = activeDiffTab.value === "graph" || activeDiffTab.value.startsWith("@");
    if (!fixedView && !valid.has(activeDiffTab.value)) {
      const fallback = diffTabs.value[diffTabs.value.length - 1] ?? "graph";
      activeDiffTab.value = fallback;
      if (fallback === "graph") {
        selectedPath.value = "";
        diff.value = "";
      } else {
        void selectFile(fallback);
      }
    }
    if (!fixedView && valid.has(activeDiffTab.value) && !selectedPath.value) {
      void selectFile(activeDiffTab.value);
    }
    void useChatStore().refreshGit();
  }

  let statusRequest = 0;
  let branchRequest = 0;
  let stashRequest = 0;
  let diffRequest = 0;
  async function refreshStatus() {
    const zen = window.vela;
    const key = scopeKey.value;
    const request = ++statusRequest;
    const root = await resolvedCwd();
    if (request !== statusRequest || key !== scopeKey.value) return;
    if (!zen?.git || !root) {
      applyStatus(null);
      return;
    }
    loading.value = true;
    try {
      const next = await zen.git.status(root);
      if (request === statusRequest && isCurrentRepository(key, root)) {
        repositoryError.value = "";
        applyStatus(next);
      }
    } catch (error) {
      if (request === statusRequest && isCurrentRepository(key, root)) {
        repositoryError.value = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (request === statusRequest && isCurrentRepository(key, root)) loading.value = false;
    }
  }

  /** 轮询间隔（面板可见时保持 status 近实时） */
  const POLL_MS = 2500;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let pollInFlight = false;
  /** 订阅计数：信息卡 / 变更面板 / 提交面板各自 start/stop，归零停表 */
  let watchCount = 0;

  /** 后台轮询：静默取 status，结果有变化才写 store（不置 loading，避免刷新图标闪） */
  async function pollStatus() {
    const zen = window.vela;
    const root = cwd();
    if (!zen?.git || !root || loading.value || pollInFlight) {
      return;
    }
    pollInFlight = true;
    const key = scopeKey.value;
    const request = ++statusRequest;
    try {
      const next = await zen.git.status(root);
      if (request !== statusRequest || !isCurrentRepository(key, root)) return;
      const scoped = next ? withoutNestedRepositories(next, root) : null;
      if (JSON.stringify(scoped) === JSON.stringify(status.value)) {
        return;
      }
      applyStatus(next);
    } catch {
      // 轮询失败静默（如目录暂不可读），保留上次状态，下一轮再试
    } finally {
      pollInFlight = false;
    }
  }

  function stopPollTimer() {
    if (pollTimer != null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPollTimer() {
    if (pollTimer != null) {
      return;
    }
    pollTimer = setInterval(() => {
      // 不可见即停表（visibilitychange 未触发的平台兜底）
      if (document.hidden) {
        stopPollTimer();
        return;
      }
      void pollStatus();
    }, POLL_MS);
  }

  /** 窗口重获焦点立即补一次，覆盖失焦/最小化期间停表的时段 */
  function onWindowFocus() {
    void pollStatus();
    startPollTimer();
  }

  /** 页面不可见时清 timer，恢复可见立即刷新并重启轮询 */
  function onVisibilityChange() {
    if (document.hidden) {
      stopPollTimer();
      return;
    }
    void pollStatus();
    startPollTimer();
  }

  /** 面板挂载时订阅轮询；多面板引用计数，全部卸载即停 */
  function startStatusWatch() {
    watchCount += 1;
    if (watchCount > 1) {
      return;
    }
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    if (!document.hidden) {
      void pollStatus();
      startPollTimer();
    }
  }

  /** 面板卸载时退订；计数归零清 timer 与监听 */
  function stopStatusWatch() {
    watchCount = Math.max(0, watchCount - 1);
    if (watchCount > 0) {
      return;
    }
    stopPollTimer();
    window.removeEventListener("focus", onWindowFocus);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  }

  async function refreshBranches() {
    const zen = window.vela;
    const key = scopeKey.value;
    const request = ++branchRequest;
    const root = await resolvedCwd();
    if (request !== branchRequest || key !== scopeKey.value) return;
    if (!zen?.git || !root) {
      branches.value = { local: [], remote: [] };
      pullRequest.value = null;
      return;
    }
    branchesLoading.value = true;
    try {
      const [nextBranches, nextPr] = await Promise.all([zen.git.branches(root), zen.git.pr(root)]);
      if (request === branchRequest && isCurrentRepository(key, root)) {
        branches.value = nextBranches;
        pullRequest.value = nextPr;
      }
    } catch (error) {
      if (request === branchRequest) reportReadError(error, key, root);
    } finally {
      if (request === branchRequest && isCurrentRepository(key, root)) branchesLoading.value = false;
    }
  }

  /** 图谱分支筛选："" = 全部分支（--all），否则按指定 ref 取历史 */
  const logRef = ref("");
  const hasMoreLog = ref(false);
  const logError = ref("");
  let logRequest = 0;
  let logSkip = 0;
  function refreshLog() { return readLog(0); }
  function loadMoreLog() {
    if (hasMoreLog.value && !logLoading.value) return readLog(logSkip);
  }

  async function readLog(skip: number) {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (!zen?.git || !root) return;
    const request = ++logRequest;
    const current = () => request === logRequest && isCurrentRepository(key, root);
    const range = logRef.value || undefined;
    logLoading.value = true;
    logError.value = "";
    try {
      const page = skip ? await zen.git.log(root, range, skip) : await zen.git.log(root, range);
      if (!current()) return;
      // 新提交可能移动分页边界，按实际请求偏移翻页，按 hash 去重。
      const previous = skip ? log.value : [];
      const seen = new Set(previous.map(entry => entry.hash));
      log.value = [...previous, ...page.filter(entry => !seen.has(entry.hash))];
      logSkip = skip + page.length;
      hasMoreLog.value = page.length === 200 && log.value.length > previous.length;
    } catch (error) {
      if (current()) logError.value = String(error);
    } finally {
      if (current()) logLoading.value = false;
    }
  }

  /** 切换图谱筛选分支并刷新历史 */
  async function setLogRef(ref: string) {
    if (logRef.value === ref) {
      return;
    }
    logRef.value = ref;
    log.value = [];
    hasMoreLog.value = false;
    await refreshLog();
  }

  /** 未跟踪文件没有 git diff：读文件内容合成纯新增 diff（二进制/超限时退化为提示行） */
  function toAddedDiff(path: string, content: string): string {
    const body = content.replace(/\n$/, "");
    const rows = body ? body.split("\n") : [];
    const lines = rows.map((line) => `+${line}`).join("\n");
    return [
      `diff --git a/${path} b/${path}`,
      "new file mode",
      `@@ -0,0 +1,${rows.length} @@`,
      lines,
    ]
      .filter(Boolean)
      .join("\n");
  }

  /** 行内 diff 也使用本次读取；并发展开时只有最后选中的文件可写入共享预览。 */
  async function selectFile(path: string, side?: DiffSide): Promise<string | undefined> {
    const zen = window.vela;
    const key = scopeKey.value;
    const request = ++diffRequest;
    const root = cwd();
    diff.value = "";
    const target = side ?? diffSides.value[path] ?? inferDiffSide(path);
    selectedPath.value = path;
    diffSide.value = target;
    if (!zen?.git || !root) {
      diff.value = "";
      return;
    }
    diffLoading.value = true;
    try {
      const change = files.value.find((item) => item.path === path);
      let result: string;
      if (change?.untracked && target === "unstaged") {
        const content = await zen.workspace.readFile(root, path);
        result = content ? toAddedDiff(path, content.content) : `Binary files ${path} differ`;
      } else {
        result = (await zen.git.diff(root, path, target === "staged")) ?? "";
      }
      if (!isCurrentRepository(key, root)) return;
      if (request === diffRequest && selectedPath.value === path) diff.value = result;
      return result;
    } catch (error) {
      if (request === diffRequest) reportReadError(error, key, root);
    } finally {
      if (request === diffRequest && isCurrentRepository(key, root) && selectedPath.value === path) diffLoading.value = false;
    }
  }

  /** 某文件 tab 当前展示的侧别（tab 徽标用） */
  function diffSideOf(path: string): DiffSide {
    return diffSides.value[path] ?? inferDiffSide(path);
  }

  /** 打开（或激活）文件 diff tab；side 缺省沿用该 tab 上次的侧别（再缺省按状态推断） */
  function openFileTab(path: string, side?: DiffSide) {
    const target = side ?? diffSides.value[path] ?? inferDiffSide(path);
    if (!diffTabs.value.includes(path)) {
      diffTabs.value.push(path);
    }
    diffSides.value = { ...diffSides.value, [path]: target };
    activeDiffTab.value = path;
    return selectFile(path, target);
  }

  /** 关闭文件 diff tab：激活 tab 被关则切到相邻文件 tab，否则回图谱 */
  function closeDiffTab(path: string) {
    const index = diffTabs.value.indexOf(path);
    if (index < 0) {
      return;
    }
    diffTabs.value.splice(index, 1);
    if (activeDiffTab.value === path) {
      const fallback = diffTabs.value[index] ?? diffTabs.value[index - 1];
      if (fallback) {
        activeDiffTab.value = fallback;
        void selectFile(fallback);
      } else {
        activeDiffTab.value = "graph";
        selectedPath.value = "";
        diff.value = "";
      }
    }
  }

  /** 从会话信息卡打开右侧 Git 面板 */
  function openGitPanel() {
    useRightPanelStore().ensureTab("git");
    void refreshStatus();
  }

  async function checkout(name: string) {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    const result = await runMutation(() => zen.git.checkout(root, name));
    if (!isCurrentRepository(key, root)) return result;
    if (result.ok) {
      branchPickerOpen.value = false;
      feedback.value = i18n.global.t("app.git.switchedTo", { name });
      toast.ok(i18n.global.t("app.git.switchedTo", { name }));
      await Promise.all([refreshStatus(), refreshBranches(), refreshLog()]);
    } else {
      feedback.value = result.error ?? i18n.global.t("app.git.switchFailed");
      toast.err(result.error ?? i18n.global.t("app.git.switchFailed"));
    }
    return result;
  }

  async function createBranch(name: string, base?: string) {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    const result = await runMutation(() => zen.git.createBranch(root, name, base));
    if (!isCurrentRepository(key, root)) return result;
    if (result.ok) {
      branchPickerOpen.value = false;
      feedback.value = base
        ? i18n.global.t("shell.createdBranchFrom", { from: base, name })
        : i18n.global.t("app.git.createdAndSwitched", { name });
      toast.ok(feedback.value);
      await Promise.all([refreshStatus(), refreshBranches(), refreshLog()]);
    } else {
      feedback.value = result.error ?? i18n.global.t("app.git.createBranchFailed");
      toast.err(result.error ?? i18n.global.t("app.git.createBranchFailed"));
    }
    return result;
  }

  async function commit(
    message: string,
    filesToCommit: string[],
    options: { push?: boolean; includeUnstaged?: boolean } = {},
  ) {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    if (!filesToCommit.length) {
      return { ok: false, error: i18n.global.t("panels.noChanges") };
    }
    const result = await runMutation(() => zen.git.commit(root, message, filesToCommit, {
      push: options.push,
      includeUnstaged: options.includeUnstaged ?? true,
      // 空 message 一律允许后端自动生成（AI + 兜底），避免「提交信息不能为空」
      autoMessage: true,
      model: completionModel(),
    }), options.push ? "commit-push" : "commit");
    if (!isCurrentRepository(key, root)) return result;
    if (result.ok) {
      const base = options.push && !result.pushError
        ? i18n.global.t("app.git.committedAndPushed")
        : i18n.global.t("app.git.committed");
      // AI 生成失败走了兜底时，提示里带出原因，避免「为什么又变成 chore」无处排查
      feedback.value = result.aiNote
        ? `${base}（${i18n.global.t("app.git.aiFallbackNote", { reason: result.aiNote })}）`
        : base;
      if (result.pushError) {
        feedback.value += ` · ${i18n.global.t("app.git.pushFailed")}: ${result.pushError}`;
        toast.err(feedback.value);
      } else toast.ok(feedback.value);
      await Promise.all([refreshStatus(), refreshBranches(), refreshLog()]);
    } else {
      feedback.value = result.error ?? i18n.global.t("app.git.commitFailed");
      toast.err(result.error ?? i18n.global.t("app.git.commitFailed"));
    }
    return result;
  }

  /** 暂存（git add）：单文件行内 / 整组 / 冲突文件标记为已解决共用 */
  async function stage(paths: string[]) {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    if (!paths.length) {
      return { ok: false, error: i18n.global.t("git-panel.gitPanel.nothingToStage") };
    }
    const result = await runMutation(() => zen.git.stage(root, paths));
    if (!isCurrentRepository(key, root)) return result;
    if (!result.ok) {
      toast.err(result.error ?? i18n.global.t("git-panel.gitPanel.stageFailed"));
    }
    // 暂存可能同时改变冲突状态：无论成功失败都刷新一次，失败时状态回到真实值
    await refreshStatus();
    return result;
  }

  /** 取消暂存（git reset）：保留工作区改动 */
  async function unstage(paths: string[]) {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    if (!paths.length) {
      return { ok: false, error: i18n.global.t("git-panel.gitPanel.nothingToUnstage") };
    }
    const result = await runMutation(() => zen.git.unstage(root, paths));
    if (!isCurrentRepository(key, root)) return result;
    if (!result.ok) {
      toast.err(result.error ?? i18n.global.t("git-panel.gitPanel.unstageFailed"));
    }
    await refreshStatus();
    return result;
  }

  /** 更改分组整组暂存 */
  async function stageAll() {
    return stage(unstagedFiles.value.map((change) => change.path));
  }

  /** 已暂存分组整组取消暂存 */
  async function unstageAll() {
    return unstage(stagedFiles.value.map((change) => change.path));
  }

  /** 合并冲突整组标记为解决（等价 VS Code 的 Stage All Conflicts） */
  async function resolveConflicts() {
    return stage(conflictFiles.value.map((change) => change.path));
  }

  /** AI 生成提交信息：失败返回空串，交由调用方保留原输入 */
  async function generateMessage(input?: string): Promise<string> {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (!stagedFiles.value.length || !zen?.git || !root || !isCurrentRepository(key, root)) return "";
    try {
      const result = await zen.git.aiMessage(root, completionModel(), input);
      return isCurrentRepository(key, root) ? result ?? "" : "";
    } catch {
      return "";
    }
  }

  /** 提交已暂存内容（VS Code 语义：不自动 add 工作区改动；暂存区为空直接失败） */
  async function commitStaged(message: string, options: { push?: boolean } = {}) {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    if (!message.trim() || conflictFiles.value.length) {
      return { ok: false, error: i18n.global.t("git-panel.gitPanel.messageRequired") };
    }
    const paths = stagedFiles.value.map((change) => change.path);
    if (!paths.length) {
      return { ok: false, error: i18n.global.t("git-panel.gitPanel.nothingStagedHint") };
    }
    const draftKey = contextKey.value;
    const submitted = draft.value;
    const result = await runMutation(() => zen.git.commit(root, message, paths, {
      stagedOnly: true,
      push: options.push === true,
      autoMessage: false,
    }), options.push ? "commit-push" : "commit");
    if (result.ok && drafts.value.get(draftKey) === submitted) drafts.value.delete(draftKey);
    if (!isCurrentRepository(key, root)) return result;
    if (result.ok) {
      const base = options.push && !result.pushError
        ? i18n.global.t("app.git.committedAndPushed")
        : i18n.global.t("app.git.committed");
      feedback.value = result.aiNote
        ? `${base}（${i18n.global.t("app.git.aiFallbackNote", { reason: result.aiNote })}）`
        : base;
      if (result.pushError) {
        feedback.value += ` · ${i18n.global.t("app.git.pushFailed")}: ${result.pushError}`;
        toast.err(feedback.value);
      } else toast.ok(feedback.value);
      await Promise.all([refreshStatus(), refreshBranches(), refreshLog()]);
    } else {
      feedback.value = result.error ?? i18n.global.t("app.git.commitFailed");
      toast.err(result.error ?? i18n.global.t("app.git.commitFailed"));
    }
    return result;
  }

  /** 分批提交：按变更内容自动分组，每批独立 commit；返回批次清单供 UI 反馈 */
  async function commitBatched(paths: string[], options: { push?: boolean } = {}) {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, batches: [], error: i18n.global.t("app.git.noWorkDir") };
    }
    if (!paths.length) {
      return { ok: false, batches: [], error: i18n.global.t("panels.noChanges") };
    }
    const result = await runMutation(() => zen.git.commitBatched(root, paths, {
      push: options.push,
      model: completionModel(),
    }), options.push ? "commit-push" : "commit");
    if (!isCurrentRepository(key, root)) return result;
    if (result.ok) {
      const hashes = result.batches.map((batch) => batch.hash).join(" ");
      const base = options.push
        ? i18n.global.t("app.git.batchedPushed", {
            n: result.batches.length,
            hashes,
          })
        : i18n.global.t("app.git.batchedCommitted", {
            n: result.batches.length,
            hashes,
          });
      // AI 规划失败走了目录兜底时，提示里带出原因，避免批次全是 chore: update 却不知为何
      feedback.value = result.planNote
        ? `${base}（${i18n.global.t("app.git.aiFallbackNote", { reason: result.planNote })}）`
        : base;
      toast.ok(feedback.value);
    }
    if (!result.ok) {
      toast.err(result.error ?? i18n.global.t("app.git.batchedFailed"));
    }
    await Promise.all([refreshStatus(), refreshBranches(), refreshLog()]);
    return result;
  }

  async function push() {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    const result = await runMutation(() => zen.git.push(root), "push");
    if (!isCurrentRepository(key, root)) return result;
    if (result.ok) {
      feedback.value = i18n.global.t("app.git.pushed");
      toast.ok(i18n.global.t("app.git.pushed"));
      await Promise.all([refreshStatus(), refreshBranches(), refreshLog()]);
    } else {
      feedback.value = result.error ?? i18n.global.t("app.git.pushFailed");
      toast.err(result.error ?? i18n.global.t("app.git.pushFailed"));
    }
    return result;
  }

  /** fetch / pull / merge 类结果统一反馈：冲突时提示待解决文件数并刷新状态（变更面板展示冲突文件与合并横幅） */
  function reportSyncResult(result: GitSyncResult, messages: { ok: string; failed: string }) {
    if (result.ok) {
      feedback.value = messages.ok;
      toast.ok(messages.ok);
    } else if (result.conflicts?.length) {
      feedback.value = i18n.global.t("app.git.mergeConflict", { n: result.conflicts.length });
      toast.err(feedback.value);
    } else {
      feedback.value = result.error ?? messages.failed;
      toast.err(feedback.value);
    }
  }

  /** 刷新远端状态（fetch）：不合并，仅更新 ahead/behind 与远端分支 */
  async function fetchRemote() {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    const result = await runMutation(() => zen.git.fetch(root));
    if (!isCurrentRepository(key, root)) return result;
    reportSyncResult(result, {
      ok: i18n.global.t("app.git.fetched"),
      failed: i18n.global.t("app.git.fetchFailed"),
    });
    await Promise.all([refreshStatus(), refreshBranches(), refreshLog()]);
    return result;
  }

  /** 拉取并合并上游（无上游时后端给清晰报错；冲突时返回冲突文件列表） */
  async function pull() {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    const result = await runMutation(() => zen.git.pull(root));
    if (!isCurrentRepository(key, root)) return result;
    reportSyncResult(result, {
      ok: i18n.global.t("app.git.pulled"),
      failed: i18n.global.t("app.git.pullFailed"),
    });
    await Promise.all([refreshStatus(), refreshBranches(), refreshLog()]);
    return result;
  }

  /** 合并指定分支：冲突时不自动提交，变更面板引导解决 */
  async function merge(branch: string) {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    const result = await runMutation(() => zen.git.merge(root, branch));
    if (!isCurrentRepository(key, root)) return result;
    reportSyncResult(result, {
      ok: i18n.global.t("app.git.merged"),
      failed: i18n.global.t("app.git.mergeFailed"),
    });
    await Promise.all([refreshStatus(), refreshBranches(), refreshLog()]);
    return result;
  }

  /** 中止进行中的合并 */
  async function mergeAbort() {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    const result = await runMutation(() => zen.git.mergeAbort(root));
    if (!isCurrentRepository(key, root)) return result;
    if (result.ok) {
      feedback.value = i18n.global.t("app.git.mergeAborted");
      toast.ok(i18n.global.t("app.git.mergeAborted"));
    } else {
      feedback.value = result.error ?? i18n.global.t("app.git.abortMergeFailed");
      toast.err(result.error ?? i18n.global.t("app.git.abortMergeFailed"));
    }
    await refreshStatus();
    return result;
  }

  /** 清理已合并的本地分支（先 fetch + prune 远端引用，再只删已合并到当前分支的本地分支）；
   *  结果清单交给调用方展示，失败原因在这里统一提示 */
  async function cleanupBranches() {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, deleted: [], skipped: [], error: i18n.global.t("app.git.noWorkDir") };
    }
    const result = await runMutation(() => zen.git.cleanupBranches(root, true));
    if (!isCurrentRepository(key, root)) return result;
    if (!result.ok) {
      toast.err(result.error ?? i18n.global.t("shell.cleanupFailed"));
    }
    await Promise.all([refreshStatus(), refreshBranches(), refreshLog()]);
    return result;
  }

  /** 撤回工作区改动：单文件（传 paths）或全部（不传）；不可恢复，调用方需先二次确认 */
  async function discard(paths?: string[]) {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    const result = await runMutation(() => zen.git.discard(root, paths));
    if (!isCurrentRepository(key, root)) return result;
    if (result.ok) {
      feedback.value = paths?.length
        ? i18n.global.t("app.git.discardedFiles", { n: paths.length })
        : i18n.global.t("app.git.discardedAll");
      toast.ok(feedback.value);
    } else {
      feedback.value = result.error ?? i18n.global.t("app.git.discardFailed");
      toast.err(feedback.value);
    }
    await refreshStatus();
    return result;
  }

  /** 刷新贮藏列表（打开 Popover / 贮藏操作后调用） */
  async function refreshStashes() {
    const zen = window.vela;
    const key = scopeKey.value;
    const request = ++stashRequest;
    const root = cwd();
    if (request !== stashRequest || key !== scopeKey.value) return;
    if (!zen?.git || !root) {
      stashes.value = [];
      return;
    }
    stashesLoading.value = true;
    try {
      const next = await zen.git.stashList(root);
      if (request === stashRequest && isCurrentRepository(key, root)) stashes.value = next;
    } catch (error) {
      if (request === stashRequest) reportReadError(error, key, root);
    } finally {
      if (request === stashRequest && isCurrentRepository(key, root)) stashesLoading.value = false;
    }
  }

  /** 贮藏当前变更（-u 含未跟踪文件；message 可选） */
  async function stashPush(message?: string) {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    const result = await runMutation(() => zen.git.stashPush(root, message));
    if (!isCurrentRepository(key, root)) return result;
    if (result.ok) {
      feedback.value = i18n.global.t("app.git.stashed");
      toast.ok(i18n.global.t("app.git.stashed"));
    } else {
      feedback.value = result.error ?? i18n.global.t("app.git.stashFailed");
      toast.err(result.error ?? i18n.global.t("app.git.stashFailed"));
    }
    await Promise.all([refreshStatus(), refreshStashes()]);
    return result;
  }

  /** 应用贮藏：apply 保留条目，pop 应用成功后删除 */
  async function stashApply(index: number, mode: "apply" | "pop" = "apply") {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    const result = await runMutation(() => zen.git.stashApply(root, index, mode));
    if (!isCurrentRepository(key, root)) return result;
    reportSyncResult(result, {
      ok: mode === "pop" ? i18n.global.t("app.git.stashPopped") : i18n.global.t("app.git.stashApplied"),
      failed: i18n.global.t("app.git.stashApplyFailed"),
    });
    await Promise.all([refreshStatus(), refreshStashes()]);
    return result;
  }

  /** 删除指定贮藏 */
  async function stashDrop(index: number) {
    const zen = window.vela;
    const key = scopeKey.value;
    const root = cwd();
    if (mutationBusy.value || !zen?.git || !root || !isCurrentRepository(key, root)) {
      return { ok: false, error: i18n.global.t("app.git.noWorkDir") };
    }
    const result = await runMutation(() => zen.git.stashDrop(root, index));
    if (!isCurrentRepository(key, root)) return result;
    if (result.ok) {
      feedback.value = i18n.global.t("app.git.stashDropped");
      toast.ok(i18n.global.t("app.git.stashDropped"));
    } else {
      feedback.value = result.error ?? i18n.global.t("app.git.stashDropFailed");
      toast.err(result.error ?? i18n.global.t("app.git.stashDropFailed"));
    }
    await refreshStashes();
    return result;
  }

  function reset() {
    statusRequest++;
    branchRequest++;
    stashRequest++;
    diffRequest++;
    logRequest++;
    hasMoreLog.value = false;
    logError.value = "";
    logSkip = 0;
    status.value = null;
    loading.value = false;
    branches.value = { local: [], remote: [] };
    branchesLoading.value = false;
    pullRequest.value = null;
    log.value = [];
    logLoading.value = false;
    selectedPath.value = "";
    diff.value = "";
    diffLoading.value = false;
    commitPanelOpen.value = false;
    branchPickerOpen.value = false;
    feedback.value = "";
    stashes.value = [];
    stashesLoading.value = false;
    diffTabs.value = [];
    activeDiffTab.value = "graph";
    diffSides.value = {};
    diffSide.value = "unstaged";
    logRef.value = "";
  }

  watch(scopeKey, () => {
    if (selectedScopeKey.value && selectedRepositoryPath.value) {
      viewsByScope.set(selectedScopeKey.value, {
        repo: selectedRepositoryPath.value,
        tabs: [...diffTabs.value],
        sides: { ...diffSides.value },
        active: activeDiffTab.value,
        logRef: logRef.value,
      });
    }
    discoveryGeneration++;
    discovery = null;
    repositories.value = [];
    repositoriesLoading.value = false;
    selectedRepositoryPath.value = "";
    selectedScopeKey.value = "";
    repositoryBranches.value = {};
    repositoryError.value = "";
    reset();
    void refreshRepositories();
  }, { immediate: true });

  function statusBadge(change: GitFileChange): { text: string; cls: string } {
    const code = change.untracked ? "?" : change.x !== " " ? change.x : change.y;
    if (code === "M") {
      return { text: "M", cls: "text-[var(--color-accent)]" };
    }
    if (code === "A") {
      return { text: "A", cls: "text-[var(--color-add)]" };
    }
    if (code === "D") {
      return { text: "D", cls: "text-[var(--color-del)]" };
    }
    if (code === "U") {
      return { text: "U", cls: "text-[var(--color-blue)]" };
    }
    return { text: code, cls: "text-[var(--color-mut)]" };
  }

  return {
    draft, drafts, contextKey, repoKey, selectedTrees, closedTrees, isClosed,
    worktrees, refreshTrees, treesLoading, treesError, selectTree, closeTree, createTree, removeTree, canRemoveTree, treeRemovalBlock,
    summaries, treeCounts, refreshSummaries, summariesLoading, pathForRepository,
    workspacePath: computed(() => directoryScope().root),
    hasMoreLog, loadMoreLog, logError,
    status,
    repositories,
    repositoriesLoading,
    repositoryError: computed({
      get: () => useSessionWorktreeStore().rootError(useChatStore().sessionId) || repositoryError.value,
      set: (value: string) => { repositoryError.value = value; },
    }),
    repositoryBranches,
    selectedRepositoryPath,
    mutationBusy,
    branches,
    pullRequest,
    log,
    logLoading,
    selectedPath,
    diff,
    diffLoading,
    loading,
    branchesLoading,
    diffLayout,
    commitPanelOpen,
    branchPickerOpen,
    feedback,
    opBusy,
    stashes,
    stashesLoading,
    files,
    branch,
    totalAdd,
    totalDel,
    hasChanges,
    conflictFiles,
    stagedFiles,
    unstagedFiles,
    diffSide,
    diffSideOf,
    stage,
    unstage,
    stageAll,
    unstageAll,
    resolveConflicts,
    generateMessage,
    commitStaged,
    refreshStatus,
    refreshRepositories,
    selectRepository,
    startStatusWatch,
    stopStatusWatch,
    refreshBranches,
    refreshLog,
    logRef,
    setLogRef,
    selectFile,
    diffTabs,
    activeDiffTab,
    openFileTab,
    closeDiffTab,
    checkout,
    createBranch,
    commit,
    commitBatched,
    push,
    fetchRemote,
    pull,
    merge,
    mergeAbort,
    cleanupBranches,
    discard,
    refreshStashes,
    stashPush,
    stashApply,
    stashDrop,
    reset,
    statusBadge,
    cwd,
    completionModel,
    openGitPanel,
  };
});
