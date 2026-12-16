export * from "./agent-events";
export * from "./agent-chat";

export interface WorkspaceFile {
  path: string;
  name: string;
  isDir: boolean;
}

/** 文件树懒加载：单层目录条目 */
export interface DirEntry {
  name: string;
  isDir: boolean;
}

export interface ReadFileResult {
  content: string;
  size: number;
  truncated: boolean;
}

/**
 * 文件预览结果（workspace:preview-file）：
 * 图片按扩展名识别走 data URL；文本 512KB 截断；其余二进制报 unsupported。
 * path 允许绝对路径（用户上传/Agent 产物在工作区外的情况），相对路径按 cwd 解析。
 */
export type FilePreview =
  | { kind: "image"; dataUrl: string; size: number }
  | { kind: "text"; content: string; size: number; truncated: boolean }
  | { kind: "unsupported"; size: number };

/** git status --porcelain 的文件级变更（X=暂存区，Y=工作区） */
export interface GitFileChange {
  path: string;
  x: string;
  y: string;
  add: number;
  del: number;
  untracked: boolean;
}

export interface GitStatus {
  branch: string;
  files: GitFileChange[];
  /** 待推送：本地领先上游的提交数；无上游分支时缺省 */
  ahead?: number;
  /** 落后远程：本地落后上游的提交数；无上游分支时缺省 */
  behind?: number;
  /** 合并进行中（存在 MERGE_HEAD）：UI 引导在变更面板解决冲突后提交 */
  merging?: boolean;
}

/** 工作区目录中发现的独立 Git 工作树。path 作为仓库切换的稳定键。 */
export interface GitRepository {
  path: string;
  /** 相对扫描目录的路径；扫描目录本身为 "."。 */
  relativePath: string;
  name: string;
}

export interface GitLogEntry {
  hash: string;
  parents: string[];
  author: string;
  time: number;
  subject: string;
  /** %D 装饰：HEAD -> 分支、远端分支、tag 等（图谱分支徽标） */
  refs: string[];
}

/** 单个提交的变更文件（diff-tree name-status + numstat 合并，按首父对比） */
export interface GitCommitFile {
  path: string;
  /** A/M/D/T 等原始状态字母 */
  status: string;
  add: number;
  del: number;
}

/** 单个提交的完整信息（图谱展开详情） */
export interface GitCommitDetail {
  hash: string;
  parents: string[];
  author: string;
  authorEmail: string;
  committer: string;
  committerEmail: string;
  authorTime: number;
  committerTime: number;
  subject: string;
  /** 完整提交信息（含正文） */
  body: string;
  files: GitCommitFile[];
}

/** 分批提交的单批结果；失败批次 hash 为空 */
export interface GitCommitBatch {
  message: string;
  files: string[];
  hash: string;
}

/** 本地/远程分支条目 */
export interface GitBranchInfo {
  name: string;
  /** 本地分支实际跟踪的上游，如 upstream/release */
  upstream?: string;
  current: boolean;
  /** 远程分支的 remote 名，如 origin */
  remote?: string;
}

export interface GitBranches {
  local: GitBranchInfo[];
  remote: GitBranchInfo[];
}

export interface GitBranchCleanupSkipped {
  name: string;
  reason: "current" | "worktree" | "unmerged" | "delete-failed" | "no-remote" | "fetch-failed";
  /** fetch --prune 后发现原追踪的 upstream 已不存在 */
  upstreamGone: boolean;
  error?: string;
}

export interface GitBranchCleanupResult {
  ok: boolean;
  deleted: Array<{ name: string; upstreamGone: boolean }>;
  skipped: GitBranchCleanupSkipped[];
  error?: string;
}

/** 当前分支关联的 PR（无则为 null） */
export interface GitPullRequest {
  number: number;
  title: string;
  url: string;
  state: "open" | "closed" | "merged" | "draft";
}

/** 远端同步操作（fetch / pull / merge / stash）的通用结果 */
export interface GitSyncResult {
  ok: boolean;
  error?: string;
  output?: string;
  /** 冲突文件相对路径（merge / pull / stash apply 冲突时非空） */
  conflicts?: string[];
  /** fetch / pull 后当前分支领先/落后上游的提交数；无上游时缺省 */
  ahead?: number;
  behind?: number;
}

/** stash 条目（git stash list 解析结果） */
export interface GitStashEntry {
  /** stash@{n} 的序号 n */
  index: number;
  /** 短哈希 */
  hash: string;
  /** 贮藏主题（首行说明） */
  message: string;
}

export const BUILTIN_SKILLS: Array<{ id: string; label: string; description: string }> = [
  { id: "commit-helper", label: "Commit Helper", description: "按仓库规范生成提交信息" },
];
