import type { ManagedServiceInstance, WorkspaceLocalService, WorkspaceProject, WorkspaceServiceCheckout } from "@vela/shared";

import { serviceDisplayPorts, serviceDisplayState } from "@/lib/managed-services";

export type ServiceState = ReturnType<typeof serviceDisplayState> | "local";

/** Group display only. Keep each checkout's command, actual cwd and instance identity. */
export function serviceCheckouts(
  projects: WorkspaceProject[], checkouts: WorkspaceServiceCheckout[],
  managed: ManagedServiceInstance[], local: WorkspaceLocalService[],
) {
  const catalog = new Map(projects.map(project => [project.path, project]));
  const owners = new Map<string, string>();
  const links = new Map(checkouts.map(link => [link.path, link]));
  const children = new Map<string, WorkspaceProject[]>();
  for (const item of checkouts) {
    const primary = catalog.get(item.projectPath);
    if (!primary || item.path === primary.path || owners.has(item.path)) continue;
    owners.set(item.path, primary.path);
    const project = catalog.get(item.path) ?? { ...primary, path: item.path, relativePath: item.path, repositoryPath: item.root };
    const list = children.get(primary.path) ?? [];
    list.push(project);
    children.set(primary.path, list);
  }
  const states = new Map<string, Map<ServiceState, Set<number>>>();
  const liveCopies = new Map<string, Set<string>>();
  const liveMain = new Set<string>();
  function add(path: string, status: ServiceState, ports: number[]) {
    const owner = owners.get(path) ?? path;
    if (status === "ready" || status === "local" || status === "listening" || status === "process") {
      if (owner === path) liveMain.add(path);
      else {
        const set = liveCopies.get(owner) ?? new Set<string>();
        set.add(path);
        liveCopies.set(owner, set);
      }
    }
    const group = states.get(owner) ?? new Map<ServiceState, Set<number>>();
    states.set(owner, group);
    group.set(status, new Set([...(group.get(status) ?? []), ...ports]));
  }
  for (const instance of managed) add(instance.cwd, serviceDisplayState(instance), serviceDisplayPorts(instance));
  for (const item of local) add(item.projectPath, "local", item.ports);
  return { owners, links, children, states, liveCopies, liveMain };
}
