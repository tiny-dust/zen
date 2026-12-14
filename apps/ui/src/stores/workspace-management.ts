import { defineStore } from "pinia";
import { ref, shallowRef } from "vue";

import type { WorkspaceOverview } from "@vela/shared";

import { i18n } from "@/locales";
import { workspaceErrorMessage, workspaceReadError } from "@/lib/workspace-errors";
import { useSessionWorktreeStore } from "@/stores/session-worktree";

/** Management has its own target. It never changes chat, Git, or execution roots. */
export const useWorkspaceManagementStore = defineStore("workspaceManagement", () => {
  const workspaceId = ref("");
  const sessionId = ref("");
  const overview = shallowRef<WorkspaceOverview | null>(null);
  const error = ref("");
  const directoryIssue = ref<"missing" | "denied">();
  const directoryReady = ref(false);
  const directoryPath = ref("");
  let lastReadError = "";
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

  function handleDirectoryError(cause: unknown) {
    const issue = workspaceReadError(cause);
    if (issue !== "missing" && issue !== "denied") return false;
    directoryIssue.value = issue;
    directoryReady.value = false;
    overview.value = null;
    error.value = "";
    clearDiff();
    return true;
  }

  async function load(id: string, filterSession = "", options: { silent?: boolean } = {}) {
    if (options.silent && (refreshing.value || pending.value || directoryIssue.value)) return;
    const sameScope = workspaceId.value === id && sessionId.value === filterSession;
    const silent = options.silent === true && sameScope;
    const version = ++loadVersion;
    if (workspaceId.value !== id) {
      directoryReady.value = false;
      directoryIssue.value = undefined;
      directoryPath.value = "";
    }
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
      const bridge = api();
      if (!silent || !directoryReady.value) {
        // One cheap directory check gates the independent overview, project and plugin reads.
        const path = await bridge.directory?.(id);
        if (version !== loadVersion) return;
        directoryPath.value = path ?? "";
        directoryReady.value = true;
        directoryIssue.value = undefined;
      }
      let result: WorkspaceOverview;
      let hasScope = !!filterSession;
      try {
        result = await bridge.overview(id, filterSession || undefined);
      } catch (cause) {
        if (version !== loadVersion) return;
        if (!filterSession || workspaceReadError(cause) !== "session") throw cause;
        // The session moved or disappeared since the sidebar loaded. Rebuild the selector
        // from workspace metadata without exposing another session's changes.
        hasScope = false;
        overview.value = null;
        clearDiff();
        result = await bridge.overview(id);
      }
      if (version !== loadVersion) return;
      // An unselected chat may load metadata, but must never expose the repository catalog.
      overview.value = hasScope ? result : { ...result, repositories: [], changes: [], isolations: [] };
      if (!silent || result.error || error.value === lastReadError) error.value = result.error ?? "";
      lastReadError = result.error ?? "";
    } catch (cause) {
      if (version === loadVersion && !handleDirectoryError(cause)) {
        lastReadError = workspaceErrorMessage(cause);
        error.value = lastReadError;
      }
    } finally {
      if (version === loadVersion) {
        loading.value = false;
        refreshing.value = false;
      }
    }
  }

  function api() {
    if (!window.vela?.workspaceManagement) throw new Error(i18n.global.t("workspaceManagement.unavailable"));
    return window.vela.workspaceManagement;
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
    directoryIssue.value = undefined;
    directoryReady.value = false;
    directoryPath.value = "";
    overview.value = null;
    loading.value = false;
    refreshing.value = false;
    pending.value = false;
    clearDiff();
  }

  return { workspaceId, sessionId, overview, error, directoryIssue, directoryReady, directoryPath, handleDirectoryError,
    loading, refreshing, pending, diff, diffPath, diffLoading, diffError, load, showDiff, clearDiff, checkout, release, createWorkcopy, removeWorkcopy, dispose };
});
