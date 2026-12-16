import { isAbsolute, join, relative, sep } from "node:path";
import type { WorkspaceProject, WorkspaceProjectScan, WorkspaceServiceCheckout } from "@vela/shared";
import { execFileAsync } from "./git-exec";
import { parseWorktreeListPorcelain } from "./git-worktrees";

/** Only the host can extend listener matching. A linked checkout isn't a new launch or log root. */
export async function serviceCheckoutCatalog(scan: WorkspaceProjectScan) {
  const projects = new Map(scan.projects.map(project => [project.path, project]));
  const roots = new Set(scan.repositoryPaths);
  const repositories = [...new Set(scan.projects.map(item => item.repositoryPath).filter(path => roots.has(path)))];
  const checkouts: WorkspaceServiceCheckout[] = [];
  const additional: WorkspaceProject[] = [];
  const known = new Set<string>();
  // Use one bounded Git query per repo, never one per script, process or listener poll.
  const queue = repositories.values();
  async function collect() {
    for (const cwd of queue) {
      try {
        const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain", "-z"],
          { cwd, timeout: 3000, windowsHide: true, maxBuffer: 1024 * 1024 });
        const entries = parseWorktreeListPorcelain(stdout).filter(item => !item.bare && !item.prunable && isAbsolute(item.path));
        if (!entries.some(entry => relative(entry.path, cwd) === "")) continue;
        // Two linked worktrees may both be inside the opened directory. Keep the main one as the card.
        const source = entries.find(entry => repositories.some(repo => relative(entry.path, repo) === ""));
        if (!source || relative(source.path, cwd) !== "") continue;
        for (const project of scan.projects) {
          if (project.repositoryPath !== cwd) continue;
          const suffix = relative(cwd, project.path);
          if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith(".." + sep)) continue;
          for (const entry of entries) {
            const path = join(entry.path, suffix);
            if (known.has(path)) continue;
            known.add(path);
            const root = join(entry.path);
            checkouts.push({ projectPath: project.path, path, root, branch: entry.branchRef.replace(/^refs\/heads\//, "") || undefined, head: entry.head });
            if (!projects.has(path)) additional.push({ ...project, path, repositoryPath: root });
          }
        }
      } catch {
        // Missing Git, a broken checkout or a timeout must not prevent normal service discovery.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, repositories.length) }, collect));
  // A hidden test copy can lack .git. Associate it only for display, never for process authorization.
  const hidden = (item: WorkspaceProject) => item.relativePath.split(/[\\/]/).some(part => /^\.[^.]/.test(part));
  const primary = scan.projects.filter(item => roots.has(item.repositoryPath) && !hidden(item)
    && !checkouts.some(link => link.path === item.path && link.projectPath !== item.path));
  for (const project of scan.projects) {
    if (!project.manifestName || !hidden(project) || known.has(project.path) || roots.has(project.repositoryPath)) continue;
    const matches = primary.filter(item => item.pluginId === project.pluginId && item.manifestName === project.manifestName);
    if (matches.length === 1) checkouts.push({ projectPath: matches[0]!.path, path: project.path, root: project.repositoryPath });
  }
  return { checkouts, additional };
}
