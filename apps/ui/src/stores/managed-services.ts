import { defineStore } from "pinia";
import { onScopeDispose, ref, shallowRef } from "vue";

import type { ManagedServiceDefinition, ManagedServiceInstance, ManagedServiceResult, WorkspaceProjectLaunchRequest, WorkspaceProjectLaunchResult } from "@vela/shared";

import { i18n } from "@/locales";

export const useManagedServicesStore = defineStore("managedServices", () => {
  const workspaceId = ref("");
  const definitions = shallowRef<ManagedServiceDefinition[]>([]);
  const instances = shallowRef<ManagedServiceInstance[]>([]);
  const instancesByWorkspace = shallowRef<Record<string, ManagedServiceInstance[]>>({});
  const definitionsByWorkspace = shallowRef<Record<string, ManagedServiceDefinition[]>>({});
  const error = ref("");
  const loading = ref(false);
  const pending = ref(false);
  const focusedId = ref("");
  const actionErrors = ref<Record<string, string>>({});
  const now = ref(Date.now());
  let clock: ReturnType<typeof setInterval> | undefined;
  let version = 0;
  let lifetimeVersion = 0;
  const workspaceRequests = new Map<string, number>();
  let scopeVersion = 0;
  let eventVersion = 0;
  let unbind: (() => void) | undefined;

  function bindEvents() {
    if (!clock) clock = setInterval(() => { now.value = Date.now(); }, 1000);
    if (unbind || !window.vela?.managedServices?.onChange) return;
    unbind = window.vela.managedServices.onChange((list) => {
      eventVersion++;
      const next: Record<string, ManagedServiceInstance[]> = Object.fromEntries(Object.keys(instancesByWorkspace.value).map((id) => [id, []]));
      for (const item of list) (next[item.workspaceId] ??= []).push(item);
      instancesByWorkspace.value = next;
      instances.value = next[workspaceId.value] ?? [];
    });
  }

  async function load(id: string, options: { select?: boolean } = {}) {
    const select = options.select !== false;
    const request = ++version;
    const lifetime = lifetimeVersion;
    workspaceRequests.set(id, request);
    const events = eventVersion;
    if (select && workspaceId.value !== id) {
      scopeVersion++;
      definitions.value = definitionsByWorkspace.value[id] ?? [];
      instances.value = instancesByWorkspace.value[id] ?? [];
      pending.value = false;
      actionErrors.value = {};
    }
    if (select) workspaceId.value = id;
    loading.value = true;
    error.value = "";
    try {
      if (!window.vela?.managedServices) throw new Error(i18n.global.t("workspaceManagement.unavailable"));
      const [recipes, running] = await Promise.all([
        window.vela.managedServices.definitions({ workspaceId: id }),
        window.vela.managedServices.list({ workspaceId: id }),
      ]);
      if (workspaceRequests.get(id) !== request || lifetime !== lifetimeVersion) return;
      if (recipes.ok) {
        const scoped = recipes.value.filter((item) => item.workspaceId === id);
        definitionsByWorkspace.value = { ...definitionsByWorkspace.value, [id]: scoped };
        if (workspaceId.value === id) definitions.value = scoped;
      }
      if (running.ok && events === eventVersion) {
        const scoped = running.value.filter((item) => item.workspaceId === id);
        instancesByWorkspace.value = { ...instancesByWorkspace.value, [id]: scoped };
        if (workspaceId.value === id) instances.value = scoped;
      }
      if (request === version) error.value = [recipes.ok ? "" : recipes.error, running.ok ? "" : running.error].filter(Boolean).join("\n");
    } catch (cause) {
      if (request === version) error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (request === version) loading.value = false;
    }
  }

  // Catalog starts share the same lock as restarts and stops. A returned question
  // is not a failure: the catalog presents it next to the initiating command.
  async function launchProject(request: WorkspaceProjectLaunchRequest): Promise<WorkspaceProjectLaunchResult> {
    if (pending.value) return { ok: false, code: "conflict", error: i18n.global.t("workspaceManagement.loading") };
    const scope = scopeVersion;
    pending.value = true;
    error.value = "";
    try {
      if (!window.vela?.workspaceManagement?.launchProjectCommand) throw new Error(i18n.global.t("workspaceManagement.unavailable"));
      const result = await window.vela.workspaceManagement.launchProjectCommand(request);
      if (scope === scopeVersion && (result.ok || (result.code !== "trust-required" && result.code !== "choice-required"))) {
        await load(request.workspaceId, { select: false });
      }
      return result;
    } catch (cause) {
      // A failed IPC response does not prove that the host never started a process.
      if (scope === scopeVersion) await load(request.workspaceId, { select: false });
      return { ok: false, code: "conflict", error: cause instanceof Error ? cause.message : String(cause) };
    } finally {
      if (scope === scopeVersion) pending.value = false;
    }
  }

  async function act(run: () => Promise<ManagedServiceResult<unknown>>, instanceId = "", targetWorkspaceId = ""): Promise<boolean> {
    if (pending.value) return false;
    const scope = scopeVersion;
    const knownInstance = Object.values(instancesByWorkspace.value).flat().find((item) => item.id === instanceId);
    const id = targetWorkspaceId || knownInstance?.workspaceId || workspaceId.value;
    pending.value = true;
    error.value = "";
    if (instanceId) actionErrors.value = { ...actionErrors.value, [instanceId]: "" };
    try {
      const result = await run();
      if (scope !== scopeVersion) return result.ok;
      // Refresh even after a failed startup: cleanup failures must remain inspectable.
      await load(id, { select: false });
      if (scope === scopeVersion && !result.ok) {
        if (instanceId && result.code === "validation-protected") actionErrors.value = { ...actionErrors.value, [instanceId]: result.error };
        else error.value = result.error;
      }
      return result.ok;
    } catch (cause) {
      if (scope === scopeVersion) error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      if (scope === scopeVersion) pending.value = false;
    }
  }

  function api() {
    if (!window.vela?.managedServices) throw new Error(i18n.global.t("workspaceManagement.unavailable"));
    return window.vela.managedServices;
  }

  function instancesForWorkspace(id: string) { return instancesByWorkspace.value[id] ?? instances.value.filter((item) => item.workspaceId === id); }
  function definitionsForWorkspace(id: string) { return definitionsByWorkspace.value[id] ?? definitions.value.filter((item) => item.workspaceId === id); }

  const save = (definition: ManagedServiceDefinition) => act(() => api().save(definition), "", definition.workspaceId);
  function definitionWorkspace(id: string) { return Object.values(definitionsByWorkspace.value).flat().find((item) => item.id === id)?.workspaceId || workspaceId.value; }
  const remove = (id: string) => act(() => api().remove(id), "", definitionWorkspace(id));
  const acquire = (definitionId: string, consumerId: string) => act(() => api().acquire({ definitionId, consumerId, sessionId: consumerId }), "", definitionWorkspace(definitionId));
  const release = (instanceId: string, consumerId: string) => act(() => api().release({ instanceId, consumerId }), instanceId);
  const acknowledge = (instanceId: string) => act(() => api().acknowledge({ instanceId }), instanceId);
  const stop = (instanceId: string, sessionId?: string) => act(() => api().stop({ instanceId, sessionId }), instanceId);
  const restart = (instanceId: string, sessionId?: string) => act(() => api().restart({ instanceId, sessionId }), instanceId);
  const protect = (instanceId: string, sessionId: string) => act(() => api().protect({ instanceId, sessionId, scope: "session" }), instanceId);
  const renewValidation = (instanceId: string, id: string, sessionId: string) => act(() => api().renewValidation({ id, sessionId }), instanceId);
  const releaseValidation = (instanceId: string, id: string, sessionId: string) => act(() => api().releaseValidation({ id, sessionId }), instanceId);
  function validationFor(instance: ManagedServiceInstance) {
    return instance.validation && instance.validation.expiresAt > now.value ? instance.validation : undefined;
  }
  function protectedByOther(instance: ManagedServiceInstance, sessionId: string) {
    const validation = validationFor(instance);
    return !!validation && validation.ownerSessionId !== sessionId;
  }

  function dispose() {
    version++;
    lifetimeVersion++;
    workspaceRequests.clear();
    scopeVersion++;
    clearInterval(clock);
    clock = undefined;
    unbind?.();
    unbind = undefined;
    loading.value = false;
    pending.value = false;
  }
  onScopeDispose(dispose);

  return { workspaceId, definitions, instances, instancesForWorkspace, definitionsForWorkspace, error, loading, pending, focusedId, actionErrors, validationFor, protectedByOther, protect, renewValidation, releaseValidation, bindEvents, load, launchProject, save, remove, acquire, release, stop, restart, acknowledge, dispose };
});
