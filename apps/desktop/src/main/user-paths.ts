import { homedir } from "node:os";
import { join } from "node:path";

/** 用户目录由主进程、工作进程和独立工具共用，避免依赖 Electron。 */
export function zenRoot(): string {
  return join(homedir(), ".vela");
}

export function zenWorktreesRoot(): string {
  return join(zenRoot(), "worktrees");
}

export function zenCacheRoot(): string {
  return join(zenRoot(), "cache");
}

export function zenSkillsRoot(): string {
  return join(zenRoot(), "skills");
}
