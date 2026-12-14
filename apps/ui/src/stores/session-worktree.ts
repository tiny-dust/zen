import { defineStore } from "pinia";
import { ref } from "vue";

import { i18n } from "@/locales";

import type { SessionWorktree } from "@vela/shared";

/** Worktree 绑定属于会话，不随当前工作区或右栏标签切换而共享。 */
export const useSessionWorktreeStore = defineStore("session-worktree", () => {
  const bySessionId = ref<Record<string, SessionWorktree | null>>({});
  const executionRootBySession = ref<Record<string, string | null>>({});
  const rootStateBySession = ref<Record<string, "loading" | "ready" | "error">>({});
  const rootErrorBySession = ref<Record<string, string>>({});
  const busyId = ref("");
  const revisionById = new Map<string, number>();

  function current(id: string): SessionWorktree | null {
    return bySessionId.value[id] ?? null;
  }

  function cwd(id: string, localPath: string | undefined): string | undefined {
    if (rootBlocked(id)) return undefined;
    return executionRootBySession.value[id] ?? current(id)?.path ?? localPath;
  }

  function rootBlocked(id: string): boolean {
    return !!window.vela?.session?.root && rootStateBySession.value[id] !== "ready";
  }

  function rootError(id: string): string {
    if (!rootBlocked(id)) return "";
    return rootErrorBySession.value[id] || i18n.global.t("workspaceManagement.resolvingRoot");
  }

  function nextRevision(id: string): number {
    const revision = (revisionById.get(id) ?? 0) + 1;
    revisionById.set(id, revision);
    return revision;
  }

  async function load(id: string): Promise<void> {
    if (!id || !window.vela?.session) return;
    const revision = nextRevision(id);
    const hasRootApi = !!window.vela.session.root;
    if (hasRootApi) {
      rootStateBySession.value = { ...rootStateBySession.value, [id]: "loading" };
      rootErrorBySession.value = { ...rootErrorBySession.value, [id]: "" };
    }
    try {
      const [worktree, root] = await Promise.all([
        window.vela.session.worktree?.(id) ?? Promise.resolve(null),
        window.vela.session.root?.(id) ?? Promise.resolve(undefined),
      ]);
      if (revisionById.get(id) !== revision) return;
      if (hasRootApi && !root) throw new Error(i18n.global.t("workspaceManagement.rootUnavailable"));
      bySessionId.value = { ...bySessionId.value, [id]: worktree };
      if (root !== undefined) executionRootBySession.value = { ...executionRootBySession.value, [id]: root };
      if (hasRootApi) rootStateBySession.value = { ...rootStateBySession.value, [id]: "ready" };
    } catch (cause) {
      if (revisionById.get(id) !== revision) return;
      rootStateBySession.value = { ...rootStateBySession.value, [id]: "error" };
      rootErrorBySession.value = { ...rootErrorBySession.value, [id]: cause instanceof Error ? cause.message : String(cause) };
      throw cause;
    }
  }

  async function create(id: string): Promise<{ ok: boolean; error?: string }> {
    if (!id || !window.vela?.session?.createWorktree || busyId.value) {
      return { ok: false };
    }
    busyId.value = id;
    const revision = nextRevision(id);
    try {
      const result = await window.vela.session.createWorktree(id);
      if (result.ok && result.worktree && revisionById.get(id) === revision) {
        bySessionId.value = { ...bySessionId.value, [id]: result.worktree };
        executionRootBySession.value = { ...executionRootBySession.value, [id]: result.worktree.path };
        rootStateBySession.value = { ...rootStateBySession.value, [id]: "ready" };
        rootErrorBySession.value = { ...rootErrorBySession.value, [id]: "" };
      }
      return result;
    } finally {
      busyId.value = "";
    }
  }

  async function remove(id: string): Promise<{ ok: boolean; error?: string }> {
    if (!id || !window.vela?.session?.removeWorktree || busyId.value) {
      return { ok: false };
    }
    busyId.value = id;
    const revision = nextRevision(id);
    try {
      const result = await window.vela.session.removeWorktree(id);
      if (result.ok && revisionById.get(id) === revision) {
        bySessionId.value = { ...bySessionId.value, [id]: null };
        executionRootBySession.value = { ...executionRootBySession.value, [id]: null };
        if (typeof window.vela.session.root === "function") await load(id);
      }
      return result;
    } finally {
      busyId.value = "";
    }
  }

  return { bySessionId, executionRootBySession, rootStateBySession, rootErrorBySession, rootBlocked, rootError, busyId, current, cwd, load, create, remove };
});
