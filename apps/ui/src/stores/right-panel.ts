import { defineStore } from "pinia";
import { computed, ref } from "vue";

import { createSessionBuckets } from "@/stores/session-buckets";
import { useLayoutStore } from "@/stores/layout";
import { i18n } from "@/locales";

export type RightPanelKind =
  | "files"
  | "browser"
  | "git"
  | "agents"
  | "terminals"
  | "services"
  | "workspace"
  | "skill"
  | "workflow"
  | "errors"
  | "external"
  | "trace"
  | "discussion"
  | "side-chat";

/** 常规面板：每种至多一个实例；侧边对话按记录多开，走 ensureSideChat */
export type ManagedPanelKind = Exclude<RightPanelKind, "side-chat">;

export interface RightPanelTab {
  id: string;
  kind: RightPanelKind;
  title: string;
}

interface FileTreeView {
  selected: string;
  line?: number;
  query: string;
  expanded: Set<string>;
  splitPct: number;
  drafts: Map<string, { base: string; content: string }>;
}

/** 侧边对话 tab id：一条记录只允许一个标签 */
export function sideChatTabId(recordId: string): string {
  return `side-chat:${recordId}`;
}

/** tab id → 侧边对话记录 id（非侧边对话 tab 返回空串） */
export function sideChatRecordId(tabId: string): string {
  return tabId.startsWith("side-chat:") ? tabId.slice("side-chat:".length) : "";
}

/** 面板类型 → 标题：tab 与右栏「打开面板」菜单共用，同一文案只写一次（getter 延迟翻译，随语言切换刷新） */
export const PANEL_TITLES: Record<RightPanelKind, string> = {
  get files() {
    return i18n.global.t("app.panel.files");
  },
  get browser() {
    return i18n.global.t("app.panel.browser");
  },
  get git() {
    return i18n.global.t("app.panel.git");
  },
  get agents() {
    return i18n.global.t("app.panel.agents");
  },
  get terminals() {
    return i18n.global.t("app.panel.terminals");
  },
  get workspace() {
    return i18n.global.t("workspaceManagement.title");
  },
  get services() {
    return i18n.global.t("app.panel.services");
  },
  get skill() {
    return i18n.global.t("app.panel.skill");
  },
  get errors() {
    return i18n.global.t("app.panel.errors");
  },
  get workflow() {
    return i18n.global.t("app.panel.workflow");
  },
  get external() {
    return i18n.global.t("app.panel.external");
  },
  get trace() {
    return i18n.global.t("trace.panelTitle");
  },
  get discussion() {
    return i18n.global.t("chat.teamBoard.panelTitle");
  },
  get "side-chat"() {
    return i18n.global.t("sideChat.tabTitle");
  },
};

/**
 * 右侧工具栏 Tab：每种面板至多一个实例（新建后不能再建，只能关闭后再开）。
 * Tab 布局按工作区分桶：同一工作目录的会话共享右栏面板现场，
 * 切换工作区时暂存已开面板，切回时恢复。
 */
export const useRightPanelStore = defineStore("rightPanel", () => {
  const layout = useLayoutStore();
  const workspaceScope = ref("");
  const tabs = ref<RightPanelTab[]>([{ id: "files", kind: "files", title: PANEL_TITLES.files }]);
  const activeId = ref("files");
  const workspaceTargetId = ref("");
  /** 待定位文件路径：消息流点击文件名时设置，FilePanel 消费后清空 */
  const pendingReveal = ref("");
  /** 技能文档面板目标：输入框技能 tag 点击时设置（name 展示、dir 取文件） */
  const skillPreview = ref<{ name: string; dir: string; path?: string } | null>(null);
  const discussionTarget = ref<{ sessionId: string; discussionId: string; memberId?: string; round?: number } | null>(null);

  // 同一工作区的工作树可能不同。只留用户选择与未保存的编辑，磁盘内容重新读取。
  const fileViews = new Map<string, FileTreeView>();
  function fileView(root: string | undefined) {
    const key = JSON.stringify([workspaceScope.value, root]);
    let view = fileViews.get(key);
    if (!view) {
      view = { selected: "", query: "", expanded: new Set([""]), splitPct: 42, drafts: new Map() };
      fileViews.set(key, view);
    }
    return view;
  }

  /** 单个工作区的右栏 Tab 布局（分桶快照） */
  interface PanelBucketState {
    tabs: RightPanelTab[];
    activeId: string;
    workspaceTargetId: string;
    pendingReveal: string;
    skillPreview: typeof skillPreview.value;
    discussionTarget: typeof discussionTarget.value;
    layout?: { width: number; collapsed: boolean; sessionOpen: boolean };
  }

  const buckets = createSessionBuckets<PanelBucketState>({
    initial: () => ({
      tabs: [{ id: "files", kind: "files", title: PANEL_TITLES.files }],
      activeId: "files",
      workspaceTargetId: "",
      pendingReveal: "",
      skillPreview: null,
      discussionTarget: null,
    }),
    // 侧边对话 tab 属于某个主会话，不进工作区快照
    capture: () => {
      const own = tabs.value.filter((item) => item.kind !== "side-chat");
      return {
        tabs: own,
        workspaceTargetId: workspaceTargetId.value,
        pendingReveal: pendingReveal.value,
        skillPreview: skillPreview.value,
        discussionTarget: discussionTarget.value,
        layout: { width: layout.rightWidth, collapsed: layout.rightCollapsed, sessionOpen: layout.sessionOpen },
        activeId: own.some((item) => item.id === activeId.value)
          ? activeId.value
          : (own[own.length - 1]?.id ?? "files"),
      };
    },
    restore: (state) => {
      tabs.value = state.tabs;
      workspaceTargetId.value = state.workspaceTargetId;
      activeId.value = state.activeId;
      pendingReveal.value = state.pendingReveal;
      skillPreview.value = state.skillPreview;
      discussionTarget.value = state.discussionTarget;
      if (workspaceScope.value) layout.restoreRightPanel(state.layout);
    },
  });

  /** 侧边对话 tab 按主会话分桶：切走会话暂存，切回恢复（关标签不动记录） */
  const sideChatBuckets = new Map<string, { tabs: RightPanelTab[]; activeId: string }>();
  let sideChatScope = "";

  /** 会话和工作区同时切换时，先保存旧侧聊，再恢复新工作区，避免把旧标签拼到新工作区。 */
  function bindWorkspaceScope(workspaceId: string, sessionId?: string) {
    const scope = workspaceId || "common";
    if (workspaceScope.value === scope && sessionId === undefined) return;
    const key = sessionId ? JSON.stringify([scope, sessionId]) : "";
    if (workspaceScope.value === scope && key === sideChatScope) return;
    if (sideChatScope) {
      const own = tabs.value.filter((item) => item.kind === "side-chat");
      if (own.length) {
        sideChatBuckets.set(sideChatScope, {
          tabs: own.map((item) => ({ ...item })),
          activeId: own.some((item) => item.id === activeId.value) ? activeId.value : "",
        });
      } else {
        sideChatBuckets.delete(sideChatScope);
      }
    }
    if (workspaceScope.value !== scope) layout.exitTraceFocus();
    buckets.switchTo(scope);
    sideChatScope = key;
    const saved = sideChatBuckets.get(key);
    const kept = tabs.value.filter((item) => item.kind !== "side-chat");
    if (saved || kept.length !== tabs.value.length || !kept.length) {
      tabs.value = [...kept, ...(saved?.tabs ?? [])];
      if (!tabs.value.length) tabs.value.push({ id: "files", kind: "files", title: PANEL_TITLES.files });
      if (saved?.activeId) activeId.value = saved.activeId;
      else if (!tabs.value.some((item) => item.id === activeId.value)) {
        activeId.value = tabs.value[tabs.value.length - 1]!.id;
      }
    }
    workspaceScope.value = scope;
  }

  const activeTab = computed(() => tabs.value.find((item) => item.id === activeId.value) ?? null);
  const kinds = computed(() => new Set(tabs.value.map((item) => item.kind)));

  function hasKind(kind: RightPanelKind) {
    return kinds.value.has(kind);
  }

  function activate(id: string) {
    if (tabs.value.some((item) => item.id === id)) {
      activeId.value = id;
    }
  }

  /** 打开（或创建）某类面板并切到它；已存在则只激活 */
  function ensureTab(kind: ManagedPanelKind) {
    layout.ensureRightOpen();
    const existing = tabs.value.find((item) => item.kind === kind);
    if (existing) {
      activeId.value = existing.id;
      return existing;
    }
    const tab: RightPanelTab = { id: kind, kind, title: PANEL_TITLES[kind] };
    tabs.value.push(tab);
    activeId.value = tab.id;
    return tab;
  }

  function openWorkspace(id = "") {
    workspaceTargetId.value = id;
    return ensureTab("workspace");
  }

  function openDiscussion(target: { sessionId: string; discussionId: string; memberId?: string; round?: number }) {
    discussionTarget.value = target;
    return ensureTab("discussion");
  }

  function closeTab(id: string) {
    if (tabs.value.length <= 1) {
      return;
    }
    const index = tabs.value.findIndex((item) => item.id === id);
    if (index < 0) {
      return;
    }
    const closed = tabs.value[index];
    tabs.value.splice(index, 1);
    if (closed?.kind === "files") pendingReveal.value = "";
    if (closed?.kind === "workspace") workspaceTargetId.value = "";
    if (closed?.kind === "skill") skillPreview.value = null;
    if (closed?.kind === "discussion") discussionTarget.value = null;
    if (activeId.value === id) {
      activeId.value = tabs.value[Math.max(0, index - 1)].id;
    }
    // 关闭浏览器 tab 时立刻隐藏原生视图，避免残留页面盖住 UI
    if (closed?.kind === "browser") {
      void window.vela?.browser?.setBounds(null, false).catch(() => undefined);
    }
  }

  /** 打开文件面板并定位到指定文件（消息流内点击文件名） */
  function revealFile(path: string) {
    pendingReveal.value = path;
    ensureTab("files");
  }

  /** 打开技能文档面板并切到指定技能（输入框技能 tag 点击） */
  function openSkill(name: string, dir: string) {
    skillPreview.value = { name, dir };
    const tab = ensureTab("skill");
    tab.title = name;
    return tab;
  }

  /**
   * 打开某条侧边对话的记录标签并切到它：同一条记录只允许一个标签。
   * 关闭标签不删记录，历史菜单再调一次即可重开。
   */
  function ensureSideChat(record: { id: string; title: string }) {
    layout.ensureRightOpen();
    const id = sideChatTabId(record.id);
    const existing = tabs.value.find((item) => item.id === id);
    if (existing) {
      existing.title = record.title;
      activeId.value = id;
      return existing;
    }
    const tab: RightPanelTab = { id, kind: "side-chat", title: record.title };
    tabs.value.push(tab);
    activeId.value = id;
    return tab;
  }

  /** 关闭侧边对话标签（只关视图，记录不动） */
  function closeSideChat(recordId: string) {
    closeTab(sideChatTabId(recordId));
  }

  const sideChatTabIds = computed(() =>
    tabs.value.filter((item) => item.kind === "side-chat").map((item) => item.id),
  );

  return {
    tabs,
    activeId,
    workspaceTargetId,
    openWorkspace,
    fileView,
    openDiscussion,
    pendingReveal,
    skillPreview,
    discussionTarget,
    activeTab,
    kinds,
    sideChatTabIds,
    hasKind,
    activate,
    ensureTab,
    ensureSideChat,
    closeTab,
    closeSideChat,
    revealFile,
    openSkill,
    bindWorkspaceScope,
    workspaceScope,
  };
});
