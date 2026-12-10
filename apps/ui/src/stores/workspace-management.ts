import { defineStore } from "pinia";
import { ref, shallowRef } from "vue";

import type { WorkspaceOverview } from "@zen/shared";

import { i18n } from "@/locales";
import { useSessionWorktreeStore } from "@/stores/session-worktree";

/** Management has its own target. It never changes chat, Git, or execution roots. */
export const useWorkspaceManagementStore = defineStore("workspaceManagement", () => {
  const workspaceId = ref("");
  const sessionId = ref("");
  const overview = shallowRef<WorkspaceOverview | null>(null);
  const error = ref("");
  const loading = ref(false);
  const refreshing = ref(false);
  const pending = ref(false);
  const diff = ref("");
  const diffPath = ref("");
  const diffLoading = ref(false);
  const diffError = ref("");
  let loadVersion = 0;
  let diffVersion = 0;
  let scopeVersion = 0;

  function clearDiff() {
    diffVersion++;
    diff.value = "";
    diffPath.value = "";
    diffError.value = "";
    diffLoading.value = false;
  }

  async function load(id: string, filterSession = "", options: { silent?: boolean } = {}) {
    if (options.silent && (refreshing.value || pending.value)) return;
    const sameScope = workspaceId.value === id && sessionId.value === filterSession;
    const silent = options.silent === true && sameScope;
    const version = ++loadVersion;
    if (!sameScope) {
      scopeVersion++;
      overview.value = null;
      clearDiff();
      pending.value = false;
    }
    workspaceId.value = id;
    sessionId.value = filterSession;
    if (!silent) error.value = "";
    loading.value = !silent;
    refreshing.value = true;
    try {
      if (!window.zen?.workspaceManagement) throw new Error(i18n.global.t("workspaceManagement.unavailable"));
      const result = await window.zen.workspaceManagement.overview(id, filterSession || undefined);
      if (version !== loadVersion) return;
      // An unselected chat may load metadata, but must never expose the repository catalog.
      overview.value = filterSession ? result : { ...result, repositories: [], changes: [], isolations: [] };
      if (!silent || result.error) error.value = result.error ?? "";
    } catch (cause) {
      if (version === loadVersion) error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (version === loadVersion) {
        loading.value = false;
        refreshing.value = false;
      }
    }
  }

  function api() {
    if (!window.zen?.workspaceManagement) throw new Error(i18n.global.t("workspaceManagement.unavailable"));
    return window.zen.workspaceManagement;
  }

  async function showDiff(repositoryPath: string, path: string) {
    const version = ++diffVersion;
    diff.value = "";
    diffPath.value = path;
    diffError.value = "";
    diffLoading.value = true;
    try {
      const result = await api().diff(workspaceId.value, repositoryPath, path);
      if (version === diffVersion) diff.value = result;
    } catch (cause) {
      if (version === diffVersion) diffError.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (version === diffVersion) diffLoading.value = false;
    }
  }

  async function act(run: (id: string) => Promise<{ ok: boolean; error?: string }>): Promise<boolean> {
    if (pending.value) return false;
    const version = scopeVersion;
    const id = workspaceId.value;
    pending.value = true;
    error.value = "";
    try {
      const result = await run(id);
      if (version !== scopeVersion) return result.ok;
      if (!result.ok) {
        error.value = result.error || i18n.global.t("workspaceManagement.actionFailed");
        return false;
      }
      await load(id, sessionId.value);
      return true;
    } catch (cause) {
      if (version === scopeVersion) error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      if (version === scopeVersion) pending.value = false;
    }
  }

  const checkout = (path: string, branch: string) => act((id) => api().checkout(id, path, branch));
  const release = (ownerId: string, path: string) => act((id) => api().release(id, ownerId, path));
  async function workcopyAction(targetSessionId: string, run: (id: string) => Promise<{ ok: boolean; error?: string }>): Promise<boolean> {
    if (pending.value) return false;
    const version = scopeVersion;
    try {
      return await act(run);
    } finally {
      // Partial creation/removal can invalidate the previous directory even when IPC fails.
      const actionError = version === scopeVersion ? error.value : "";
      if (version === scopeVersion) pending.value = true;
      try {
        await useSessionWorktreeStore().load(targetSessionId);
      } catch (cause) {
        if (version === scopeVersion && !actionError) error.value = cause instanceof Error ? cause.message : String(cause);
      } finally {
        if (version === scopeVersion) {
          if (actionError) error.value = actionError;
          pending.value = false;
        }
      }
    }
  }

  const removeWorkcopy = (targetSessionId: string) => workcopyAction(targetSessionId, (id) => api().removeWorkcopy(id, targetSessionId));
  const createWorkcopy = (targetSessionId: string, paths: string[]) => workcopyAction(targetSessionId, (id) => api().createWorkcopy(id, targetSessionId, paths));

  function dispose() {
    loadVersion++;
    scopeVersion++;
    loading.value = false;
    refreshing.value = false;
    pending.value = false;
    clearDiff();
  }

  return { workspaceId, sessionId, overview, error, loading, refreshing, pending, diff, diffPath, diffLoading, diffError, load, showDiff, clearDiff, checkout, release, createWorkcopy, removeWorkcopy, dispose };
});
