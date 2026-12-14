import { randomUUID } from "node:crypto";
import type { ManagedServiceProtectRequest, ManagedServiceValidation } from "@vela/shared";

interface ValidationLease {
  validation: ManagedServiceValidation;
  instanceIds: Set<string>;
  ttlMs: number;
}

/** Used only under the manager's serialized transaction; never stored in SQLite. */
export class ManagedServiceValidationLeases {
  private leases = new Map<string, ValidationLease>();

  protect(request: ManagedServiceProtectRequest, instanceIds: string[]): ManagedServiceValidation {
    const scope = request.scope ?? "run";
    const ttlMs = Math.min(30 * 60000, Math.max(60000, request.ttlMs ?? 15 * 60000));
    const existing = [...this.leases.values()].find(lease => lease.validation.instanceId === request.instanceId
      && lease.validation.ownerSessionId === request.sessionId && lease.validation.scope === scope);
    const validation: ManagedServiceValidation = {
      id: existing?.validation.id ?? randomUUID(), instanceId: request.instanceId,
      ownerSessionId: request.sessionId, scope, expiresAt: Date.now() + ttlMs,
      ...(request.reason?.trim() ? { reason: request.reason.trim().slice(0, 500) } : {}),
    };
    this.leases.set(validation.id, { validation, instanceIds: new Set(instanceIds), ttlMs });
    return structuredClone(validation);
  }
  get(id: string): ManagedServiceValidation | undefined {
    const value = this.leases.get(id)?.validation;
    return value ? structuredClone(value) : undefined;
  }
  forInstance(id: string): ManagedServiceValidation | undefined {
    const lease = [...this.leases.values()].find(value => value.instanceIds.has(id));
    return lease ? structuredClone(lease.validation) : undefined;
  }
  conflict(instanceIds: string[], ownerSessionId?: string): ManagedServiceValidation | undefined {
    const lease = [...this.leases.values()].find(value => value.validation.ownerSessionId !== ownerSessionId
      && instanceIds.some(id => value.instanceIds.has(id)));
    return lease ? structuredClone(lease.validation) : undefined;
  }
  renew(id: string): ManagedServiceValidation | undefined {
    const lease = this.leases.get(id);
    if (!lease) return;
    lease.validation.expiresAt = Date.now() + lease.ttlMs;
    return structuredClone(lease.validation);
  }
  renewSession(sessionId: string, runOnly: boolean): void {
    for (const lease of this.leases.values()) {
      if (lease.validation.ownerSessionId === sessionId && (!runOnly || lease.validation.scope === "run")) this.renew(lease.validation.id);
    }
  }
  release(id: string): void { this.leases.delete(id); }
  releaseSession(sessionId: string, runOnly: boolean): void {
    for (const lease of this.leases.values()) {
      if (lease.validation.ownerSessionId === sessionId && (!runOnly || lease.validation.scope === "run")) this.leases.delete(lease.validation.id);
    }
  }
  releaseInstance(instanceId: string): void {
    for (const lease of this.leases.values()) {
      if (lease.instanceIds.has(instanceId)) this.leases.delete(lease.validation.id);
    }
  }
  replaceInstance(previous: string, replacement: string): void {
    for (const lease of this.leases.values()) {
      if (!lease.instanceIds.delete(previous)) continue;
      lease.instanceIds.add(replacement);
      if (lease.validation.instanceId === previous) lease.validation.instanceId = replacement;
    }
  }
  clear(): void { this.leases.clear(); }
  purgeExpired(): boolean {
    let changed = false;
    for (const lease of this.leases.values()) {
      if (lease.validation.expiresAt <= Date.now()) { this.leases.delete(lease.validation.id); changed = true; }
    }
    return changed;
  }
  nextExpiry(): number | undefined {
    let expiry: number | undefined;
    for (const lease of this.leases.values()) expiry = Math.min(expiry ?? Infinity, lease.validation.expiresAt);
    return expiry;
  }
}
