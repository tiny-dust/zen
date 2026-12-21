import { defineStore } from "pinia";
import { computed, onScopeDispose, ref, shallowRef } from "vue";
import { isCompletedServiceRecord, managedServiceHistoryKey } from "@vela/shared";

import type { ManagedServiceDefinition, ManagedServiceInstance, ManagedServiceResult, ManagedServiceTerminalRequest, WorkspaceProjectLaunchRequest, WorkspaceProjectLaunchResult } from "@vela/shared";

import { createPanelState } from "@/stores/panel-state";
import { i18n } from "@/locales";

export const useManagedServicesStore = defineStore("managedServices", () => {
  const workspaceId = ref("");
  const definitions = shallowRef<ManagedServiceDefinition[]>([]);
  const instances = shallowRef<ManagedServiceInstance[]>([]);
  const instancesByWorkspace = shallowRef<Record<string, ManagedServiceInstance[]>>({});
  const definitionsByWorkspace = shallowRef<Record<string, ManagedServiceDefinition[]>>({});
  const error = ref("");
  const loading = ref(false);
  // Shared by every panel. A command belongs to its actual checkout, including before
  // the host publishes an instance. Changing views must not drop an in-flight guard.
  const operations = ref(new Map<string, string>());
  const pending = computed(() => [...operations.value.values()].some(id => id === workspaceId.value));
  const cancelling = ref(new Set<string>());
  const cancelled = ref(new Set<string>());
  const commandKey = (id: string, path: string, command: string) => JSON.stringify([id, path, command]);
  const definitionKey = (id: string, definitionId: string) => JSON.stringify([id, definitionId]);
  const isLaunching = (id: string, path: string, command: string) => operations.value.has(commandKey(id, path, command));
  const isAcquiring = (item: ManagedServiceDefinition) => operations.value.has(definitionKey(item.workspaceId, item.id));
  function instancePending(item: ManagedServiceInstance) {
    return operations.value.has(item.id) || operations.value.has(definitionKey(item.workspaceId, item.definitionId))
      || isLaunching(item.workspaceId, item.cwd, item.command);
  }
  // Terminal input and cancellation must remain available during an interactive launch.
  async function cancelStartup(instance: ManagedServiceInstance, sessionId?: string) {
    if (cancelling.value.has(instance.id) || (sessionId && sessionId !== instance.creatorSessionId) ||
      instance.status !== "starting" || instance.ownership === "external") return;
    cancelling.value.add(instance.id);
    try {
      const result = await api().stop({ instanceId: instance.id, ...(sessionId ? { sessionId } : { workspaceId: instance.workspaceId }), cancelStartupOnly: true });
      if (!result.ok) return result.error;
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause);
    } finally {
      cancelling.value.delete(instance.id);
    }
  }
  const focusedId = createPanelState(() => ({ focusedId: "" })).field("focusedId");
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
      cancelled.value.clear();
      actionErrors.value = {};
    }
    if (select) workspaceId.value = id;
    const isSelectedRequest = () => workspaceId.value === id && workspaceRequests.get(id) === request;
    if (isSelectedRequest()) {
      loading.value = true;
      error.value = "";
    }
    try {
      if (!window.vela?.managedServices) throw new Error(i18n.global.t("workspaceManagement.unavailable"));
      const [recipes, running] = await Promise.all([
        workspaceId.value === id ? window.vela.managedServices.definitions({ workspaceId: id }) : undefined,
        window.vela.managedServices.list({ workspaceId: id }),
      ]);
      if (workspaceRequests.get(id) !== request || lifetime !== lifetimeVersion) return;
      if (recipes?.ok) {
        const scoped = recipes.value.filter((item) => item.workspaceId === id);
        definitionsByWorkspace.value = { ...definitionsByWorkspace.value, [id]: scoped };
        if (workspaceId.value === id) definitions.value = scoped;
      }
      if (running.ok && events === eventVersion) {
        const scoped = running.value.filter((item) => item.workspaceId === id);
        instancesByWorkspace.value = { ...instancesByWorkspace.value, [id]: scoped };
        if (workspaceId.value === id) instances.value = scoped;
      }
      const listError = running.ok || events !== eventVersion ? "" : running.error;
      if (isSelectedRequest()) error.value = [...new Set([recipes && !recipes.ok ? recipes.error : "", listError].filter(Boolean))].join("\n");
      return listError;
    } catch (cause) {
      if (workspaceRequests.get(id) !== request || lifetime !== lifetimeVersion) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      if (isSelectedRequest()) error.value = message;
      return message;
    } finally {
      if (isSelectedRequest()) loading.value = false;
    }
  }

  async function launchProject(request: WorkspaceProjectLaunchRequest): Promise<WorkspaceProjectLaunchResult> {
    const key = commandKey(request.workspaceId, request.checkoutPath ?? request.projectPath, request.command);
    if (operations.value.has(key)) return { ok: false, code: "conflict", error: i18n.global.t("workspaceManagement.loading") };
    const scope = scopeVersion;
    operations.value.set(key, request.workspaceId);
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
      operations.value.delete(key);
    }
  }

  async function act(run: () => Promise<ManagedServiceResult<unknown>>, instanceId = "", targetWorkspaceId = "", onTimeout?: () => void, definitionId = ""): Promise<boolean> {
    const scope = scopeVersion;
    const knownInstance = Object.values(instancesByWorkspace.value).flat().find((item) => item.id === instanceId);
    const id = targetWorkspaceId || knownInstance?.workspaceId || workspaceId.value;
    const key = instanceId || definitionKey(id, definitionId);
    if (operations.value.has(key) || (knownInstance && instancePending(knownInstance))) return false;
    operations.value.set(key, id);
    if (id === workspaceId.value) error.value = "";
    const target = instanceId || definitionId;
    cancelled.value.delete(target);
    if (target) actionErrors.value[target] = "";
    try {
      let result: ManagedServiceResult<unknown>;
      try {
        const res = await run(); result = res && typeof res === "object" ? res : { ok: true, value: res };
      } catch (cause) {
        result = { ok: false, code: "internal", error: cause instanceof Error ? cause.message : String(cause) };
      }
      if (scope !== scopeVersion) return result.ok;
      // Refresh even after a failed startup: cleanup failures must remain inspectable.
      await load(id, { select: false });
      if (scope === scopeVersion && !result.ok) {
        if (result.code === "cancelled") cancelled.value.add(target);
        else if (result.code === "stop-timeout" && onTimeout && (!result.instanceId || result.instanceId === instanceId)) onTimeout();
        else if (instanceId && instancesForWorkspace(id).some(item => item.id === instanceId)) actionErrors.value[instanceId] = result.error;
        else if (id === workspaceId.value) {
          if (definitionId) actionErrors.value[definitionId] = result.error;
          error.value = result.error;
        }
      }
      return result.ok;
    } finally {
      operations.value.delete(key);
    }
  }

  function api() {
    if (!window.vela?.managedServices) throw new Error(i18n.global.t("workspaceManagement.unavailable"));
    return window.vela.managedServices;
  }

  // Prompt replies are scoped to a live instance and must bypass the pending launch lock.
  async function terminal(request: ManagedServiceTerminalRequest) {
    try {
      const result = await api().terminal(request);
      return result.ok;
    } catch {
      return false;
    }
  }

  function instancesForWorkspace(id: string) { return instancesByWorkspace.value[id] ?? instances.value.filter((item) => item.workspaceId === id); }
  function definitionsForWorkspace(id: string) { return definitionsByWorkspace.value[id] ?? definitions.value.filter((item) => item.workspaceId === id); }

  const save = (definition: ManagedServiceDefinition) => act(() => api().save(definition), "", definition.workspaceId, undefined, definition.id);
  function definitionWorkspace(id: string) { return Object.values(definitionsByWorkspace.value).flat().find((item) => item.id === id)?.workspaceId || workspaceId.value; }
  const remove = (id: string) => act(() => api().remove(id), "", definitionWorkspace(id), undefined, id);
  const acquire = (definitionId: string, consumerId: string) => act(() => api().acquire({ definitionId, consumerId, sessionId: consumerId }), "", definitionWorkspace(definitionId), undefined, definitionId);
  const acquireShared = (definition: ManagedServiceDefinition) => act(() => api().acquire({
    workspaceId: definition.workspaceId, definitionId: definition.id,
  }), "", definition.workspaceId, undefined, definition.id);
  const controlShared = (action: "stop" | "restart", instance: ManagedServiceInstance, force = false, onTimeout?: () => void) =>
    act(() => api()[action]({ instanceId: instance.id, workspaceId: instance.workspaceId, ...(action === "stop" && force ? { force: true } : {}) }), instance.id, instance.workspaceId, action === "stop" && !force ? onTimeout : undefined);
  const release = (instanceId: string, consumerId: string) => act(() => api().release({ instanceId, consumerId }), instanceId);
  const acknowledge = (instanceId: string) => act(() => api().acknowledge({ instanceId }), instanceId);
  const stop = (instanceId: string, sessionId?: string, force = false, onTimeout?: () => void) =>
    act(() => api().stop({ instanceId, sessionId, ...(force ? { force: true } : {}) }), instanceId, "", force ? undefined : onTimeout);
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
    operations.value.clear();
    cancelling.value.clear();
    cancelled.value.clear();
  }
  onScopeDispose(dispose);

  // remove() deletes a recipe. Only acknowledge() can remove a completed instance.
  function canDismiss(item: ManagedServiceInstance) {
    return isCompletedServiceRecord(item) && !validationFor(item);
  }
  function completedIdsFor(item: ManagedServiceInstance) {
    const key = managedServiceHistoryKey(item);
    return instancesForWorkspace(item.workspaceId)
      .filter(entry => managedServiceHistoryKey(entry) === key && canDismiss(entry))
      .map(entry => entry.id);
  }
  async function dismiss(item: ManagedServiceInstance, completedIds = completedIdsFor(item)) {
    const current = instancesForWorkspace(item.workspaceId).find(entry => entry.id === item.id && entry.startedAt === item.startedAt);
    if (!current || !canDismiss(current) || !completedIds.includes(current.id)) return false;
    const ok = await act(() => api().acknowledge({ workspaceId: item.workspaceId, instanceId: item.id, completedIds }), item.id, item.workspaceId);
    if (!ok) return false;
    const removed = new Set(completedIds);
    if (instancesForWorkspace(item.workspaceId).some(entry => removed.has(entry.id))) return false;
    if (removed.has(focusedId.value)) focusedId.value = "";
    for (const id of removed) delete actionErrors.value[id];
    return true;
  }

  return { isLaunching, isAcquiring, instancePending, canDismiss, completedIdsFor, dismiss, terminal, acquireShared, controlShared, cancelStartup, cancelling, cancelled, workspaceId, definitions, instances, instancesForWorkspace, definitionsForWorkspace, error, loading, pending, focusedId, actionErrors, validationFor, protectedByOther, protect, renewValidation, releaseValidation, bindEvents, load, launchProject, save, remove, acquire, release, stop, restart, acknowledge, dispose };
});
