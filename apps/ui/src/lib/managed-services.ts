import type { ManagedServiceInstance, WorkspaceLocalService } from "@vela/shared";

/** A launcher can be alive before it has selected a target or opened a socket.
 * Keep observations separate from configured ports and lifecycle controls. */
export function serviceDisplayState(item: ManagedServiceInstance) {
  if (item.terminal === "waiting") return "waiting";
  if (item.status === "ready" && item.ownership !== "external" && !item.ports.length)
    return item.listeners?.ports.length ? "listening" : "process";
  return item.status;
}

export function serviceDisplayPorts(item: ManagedServiceInstance) {
  return serviceDisplayState(item) === "listening" ? item.listeners!.ports : item.ports;
}

export function serviceCanStop(instance: ManagedServiceInstance) {
  return (instance.ownership !== "external" || instance.controllable === true)
    && ["ready", "unhealthy", "cleanup-unconfirmed"].includes(instance.status);
}

/** Internal retention leases are not session consumers. */
export function managedServiceSessionConsumers(instance: ManagedServiceInstance): string[] {
  return instance.consumers.filter((id) => !id.startsWith("keepalive:") && !id.startsWith("restart:") && id !== `workspace:${instance.workspaceId}`);
}

export function managedServiceBelongsToSession(instance: ManagedServiceInstance, sessionId: string): boolean {
  return !!sessionId && (instance.creatorSessionId === sessionId || instance.consumers.includes(sessionId));
}

/** Keep actionable generations while hiding terminal records replaced at the same working directory. */
export function visibleManagedServiceInstances(instances: ManagedServiceInstance[]): ManagedServiceInstance[] {
  const key = (instance: ManagedServiceInstance) => JSON.stringify([instance.workspaceId, instance.definitionId, instance.cwd]);
  const latest = new Map<string, number>();
  instances.forEach((instance, index) => {
    const previous = latest.get(key(instance));
    if (previous === undefined || instance.startedAt >= instances[previous].startedAt) latest.set(key(instance), index);
  });
  return instances.filter((instance, index) => !["exited", "failed"].includes(instance.status) || latest.get(key(instance)) === index);
}

/** Observations are display-only. A live managed generation already represents its listeners. */
export function visibleLocalServices(listeners: WorkspaceLocalService[], instances: ManagedServiceInstance[]) {
  const live = instances.filter(item => ["ready", "starting", "unhealthy", "stopping"].includes(item.status));
  const seenPids = new Set(live.flatMap(item => [...(item.pids ?? []), ...(item.listeners?.pids ?? [])]));
  const portKey = (path: string, port: number) => `${path}\0${port}`;
  const seenPorts = new Set(live.flatMap(item => item.ports.map(port => portKey(item.cwd, port))));
  const visible: WorkspaceLocalService[] = [];
  for (const listener of listeners) {
    if (listener.pids.some(pid => seenPids.has(pid))) continue;
    const ports = listener.ports.filter(port => !seenPorts.has(portKey(listener.projectPath, port)));
    if (!ports.length) continue;
    listener.pids.forEach(pid => seenPids.add(pid));
    ports.forEach(port => seenPorts.add(portKey(listener.projectPath, port)));
    visible.push({ ...listener, ports });
  }
  return visible;
}
