import { computed, onScopeDispose, ref, toValue, watch } from "vue";
import type { MaybeRefOrGetter } from "vue";
import type { SessionRepositoryAction, SessionRepositoryChange } from "@vela/shared";
import { i18n } from "@/locales";
import { workspaceErrorMessage, workspaceReadError } from "@/lib/workspace-errors";
import { useSessionWorktreeStore } from "@/stores/session-worktree";

/** This card owns its read scope; it never repoints the workspace-management or Git stores. */
export function useSessionChanges(
  workspaceId: MaybeRefOrGetter<string>,
  sessionId: MaybeRefOrGetter<string>,
  workspacePath?: MaybeRefOrGetter<string | null | undefined>,
) {
  const rows = ref<SessionRepositoryChange[]>([]);
  const error = ref("");
  const notice = ref("");
  const feedback = ref("");
  const loading = ref(false);
  const busy = ref(false);
  let revision = 0;
  let scope = 0;
  let disposed = false;
  let refreshing = false;
  const selected = computed(() => ({ workspaceId: toValue(workspaceId), sessionId: toValue(sessionId) }));

  async function refresh(silent = false) {
    if (disposed || (silent && (refreshing || busy.value || notice.value))) return;
    const target = selected.value;
    const version = ++revision;
    if (!target.workspaceId || !target.sessionId || target.workspaceId === "common") { rows.value = []; loading.value = false; return; }
    refreshing = true;
    if (!silent) { loading.value = true; error.value = ""; notice.value = ""; }
    try {
      if (!window.vela?.workspaceManagement?.sessionChanges) throw new Error(i18n.global.t("sessionEnvironment.unavailable"));
      const next = await window.vela.workspaceManagement.sessionChanges(target.workspaceId, target.sessionId);
      if (!disposed && version === revision) { rows.value = next; error.value = ""; }
    } catch (cause) {
      if (disposed || version !== revision) return;
      if (workspaceReadError(cause)) {
        // The old repository actions are no longer valid. A manual retry or a new binding resumes polling.
        rows.value = [];
        error.value = "";
        feedback.value = "";
        notice.value = workspaceErrorMessage(cause);
      } else error.value = workspaceErrorMessage(cause);
    } finally {
      if (version === revision) { loading.value = false; refreshing = false; }
    }
  }

  async function act(row: SessionRepositoryChange, action: SessionRepositoryAction["action"], branch?: string, model?: SessionRepositoryAction["model"]): Promise<boolean> {
    if (busy.value || disposed || !rows.value.some(item => item.repositoryPath === row.repositoryPath && item.executionPath === row.executionPath)) return false;
    const target = { ...selected.value };
    const version = scope;
    busy.value = true; error.value = ""; feedback.value = "";
    try {
      const api = window.vela?.workspaceManagement;
      if (!api?.sessionAction) throw new Error(i18n.global.t("sessionEnvironment.unavailable"));
      const result = await api.sessionAction({
        ...target, repositoryPath: row.repositoryPath, executionPath: row.executionPath,
        expectedBranch: row.branch, expectedHead: row.head, action, ...(branch ? { branch } : {}), ...(model ? { model } : {}),
      });
      if (disposed || version !== scope) return result.ok;
      if (!result.ok) { error.value = result.error ? workspaceErrorMessage(result.error) : i18n.global.t("sessionEnvironment.failed"); return false; }
      if (action === "handoff") await useSessionWorktreeStore().load(target.sessionId);
      if (version !== scope || disposed) return true;
      feedback.value = result.message ? i18n.global.t("sessionEnvironment.committed", { message: result.message }) : i18n.global.t("sessionEnvironment.done");
      if (result.aiNote) feedback.value += ` · ${result.aiNote}`;
      await refresh();
      return true;
    } catch (cause) {
      if (!disposed && version === scope) error.value = workspaceErrorMessage(cause);
      return false;
    } finally { if (!disposed && version === scope) busy.value = false; }
  }

  watch([selected, () => toValue(workspacePath)], () => {
    scope++; revision++; refreshing = false; busy.value = false; rows.value = []; error.value = ""; notice.value = ""; feedback.value = "";
    void refresh();
  }, { immediate: true });
  const timer = setInterval(() => void refresh(true), 5000);
  onScopeDispose(() => { disposed = true; revision++; scope++; clearInterval(timer); });
  return { rows, error, notice, feedback, loading, busy, refresh, act };
}
