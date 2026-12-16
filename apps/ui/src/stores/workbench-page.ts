import { defineStore } from "pinia";
import { computed, ref } from "vue";

import { useRightPanelStore } from "@/stores/right-panel";

/**
 * 轨道分类入口 → 内容区整页（对齐 nomi：点分类在内容区切页，不弹窗）。
 * 单值状态即单一真源：同时只有一个整页打开，`chat` 表示回到对话。
 */
export type WorkbenchPage =
  | "workspace"
  | "chat"
  | "fleet"
  | "scheduler"
  | "plugins"
  | "skills"
  | "mcp"
  | "features"
  | "inbox"
  | "tasks"
  | "workIntegration"
  | "settings";

export const useWorkbenchPageStore = defineStore("workbenchPage", () => {
  const page = ref<WorkbenchPage>("chat");

  const workspaceId = ref("");

  function openWorkspace(id: string) {
    workspaceId.value = id;
    useRightPanelStore().openWorkspace(id);
    page.value = "chat";
  }

  const isChat = computed(() => page.value === "chat");
  const isOpen = (target: WorkbenchPage) => page.value === target;

  function open(next: WorkbenchPage) {
    page.value = next;
  }

  function close() {
    page.value = "chat";
  }

  /** 再点同一个分类回到对话（与 nomi 的分类入口一致） */
  function toggle(next: WorkbenchPage) {
    page.value = page.value === next ? "chat" : next;
  }

  return { page, workspaceId, openWorkspace, isChat, isOpen, open, close, toggle };
});
