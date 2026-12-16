import type { WorkspaceProject } from "@vela/shared";

export type CatalogProject = WorkspaceProject & { kind?: "repository" | "managed" };
export interface ProjectBranch {
  project: CatalogProject;
  children: ProjectBranch[];
  runningChildren: number;
  pinned: boolean;
  running: boolean;
}

function canonical(path: string) {
  // Windows drive letters and UNC roots are case insensitive. Preserve case on Unix.
  return (/^(?:[a-z]:[\\/]|\\\\)/i.test(path) ? path.replaceAll("\\", "/").toLowerCase() : path).replace(/\/+$/, "");
}

export function directoryProject(path: string, root: string, kind: "repository" | "managed"): CatalogProject {
  const name = path.split(/[\\/]/).at(-1) || path;
  const relativePath = root && canonical(path) === canonical(root) ? "."
    : root && canonical(path).startsWith(canonical(root) + "/") ? path.slice(canonical(root).length + 1) : name;
  return { kind, path, name, relativePath, repositoryPath: path, language: "", framework: "", icon: "code", pluginId: "", commands: [] };
}

/** Build each user group independently. Only materialize Git ancestors with a real descendant. */
export function projectTree(
  projects: CatalogProject[], repositories: string[], root: string, pins: string[],
  running: (project: WorkspaceProject) => boolean,
): ProjectBranch[] {
  const nodes = new Map<string, ProjectBranch>();
  const pinnedPaths = new Set(pins);
  const git = new Map(repositories.map(path => [canonical(path), path]));
  function add(project: CatalogProject) {
    nodes.set(canonical(project.path), {
      project, children: [], runningChildren: 0, running: project.kind !== "repository" && running(project),
      pinned: !project.kind && pinnedPaths.has(project.relativePath),
    });
  }
  for (const project of projects) {
    add(project);
    if (root && project.repositoryPath && canonical(project.repositoryPath) !== canonical(root))
      git.set(canonical(project.repositoryPath), project.repositoryPath);
  }
  const roots: ProjectBranch[] = [];
  // Ancestors added while walking the Map are themselves visited, including nested Git roots.
  for (const [path, branch] of nodes) {
    let prefix = path;
    let parent: ProjectBranch | undefined;
    while (prefix.includes("/")) {
      prefix = prefix.slice(0, prefix.lastIndexOf("/"));
      const repo = git.get(prefix);
      if (!nodes.has(prefix) && repo) add(directoryProject(repo, root, "repository"));
      parent = nodes.get(prefix);
      if (parent) break;
    }
    (parent?.children ?? roots).push(branch);
  }
  function order(items: ProjectBranch[]) {
    for (const branch of items) {
      order(branch.children);
      for (const child of branch.children) {
        branch.pinned ||= child.pinned;
        branch.runningChildren += child.runningChildren + Number(child.running);
      }
    }
    items.sort((a, b) => Number(b.pinned) - Number(a.pinned)
      || Number(!!(b.running || b.runningChildren)) - Number(!!(a.running || a.runningChildren))
      || Number(a.project.kind === "managed") - Number(b.project.kind === "managed")
      || a.project.relativePath.localeCompare(b.project.relativePath));
  }
  order(roots);
  return roots;
}
