import type { RepoWorktree } from "@vela/shared";
import { i18n } from "@/locales";

export function worktreeRemovalBlock(tree: RepoWorktree, repositoryPath?: string): string {
  if (tree.blockedReason) return tree.blockedReason;
  if (tree.sessionId) return i18n.global.t("worktree.kindZenTitle");
  if (tree.locked) return i18n.global.t("worktree.kindLockedTitle");
  if (tree.current || tree.path === repositoryPath) return i18n.global.t("worktree.inUse");
  if (tree.kind !== "linked" || tree.bare || (tree.missing ? !tree.prunable : !tree.operable || tree.prunable))
    return i18n.global.t("worktree.notOperable");
  return "";
}
