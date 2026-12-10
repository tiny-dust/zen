import type { ManagedServiceInstance } from "@zen/shared";

/** Internal retention leases are not session consumers. */
export function managedServiceSessionConsumers(instance: ManagedServiceInstance): string[] {
  return instance.consumers.filter((id) => !id.startsWith("keepalive:") && !id.startsWith("restart:"));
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
