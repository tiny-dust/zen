import { defineStore } from "pinia";
import { ref } from "vue";

import { i18n } from "@/locales";
import { workspaceErrorMessage, workspaceReadError } from "@/lib/workspace-errors";

/** Management has its own target. It never changes chat, Git, or execution roots. */
export const useWorkspaceManagementStore = defineStore("workspaceManagement", () => {
  const workspaceId = ref("");
  const error = ref("");
  const directoryIssue = ref<"missing" | "denied">();
  const directoryReady = ref(false);
  const directoryPath = ref("");
  const refreshing = ref(false);
  let loadVersion = 0;

  function handleDirectoryError(cause: unknown) {
    const issue = workspaceReadError(cause);
    if (issue !== "missing" && issue !== "denied") return false;
    directoryIssue.value = issue;
    directoryReady.value = false;
    error.value = "";
    return true;
  }

  async function load(id: string) {
    const version = ++loadVersion;
    if (workspaceId.value !== id) {
      workspaceId.value = id;
      directoryReady.value = false;
      directoryIssue.value = undefined;
      directoryPath.value = "";
    }
    error.value = "";
    refreshing.value = true;
    try {
      const bridge = window.vela?.workspaceManagement;
      if (!bridge) throw new Error(i18n.global.t("workspaceManagement.unavailable"));
      const path = await bridge.directory?.(id);
      if (version !== loadVersion) return;
      directoryPath.value = path ?? "";
      directoryReady.value = true;
      directoryIssue.value = undefined;
    } catch (cause) {
      if (version === loadVersion && !handleDirectoryError(cause)) error.value = workspaceErrorMessage(cause);
    } finally {
      if (version === loadVersion) refreshing.value = false;
    }
  }

  function dispose() {
    loadVersion++;
    directoryIssue.value = undefined;
    directoryReady.value = false;
    directoryPath.value = "";
    refreshing.value = false;
  }

  return { workspaceId, error, directoryIssue, directoryReady, directoryPath, handleDirectoryError, refreshing, load, dispose };
});
