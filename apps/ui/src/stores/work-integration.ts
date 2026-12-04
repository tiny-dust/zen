import { defineStore } from "pinia";
import { computed, ref } from "vue";

import type {
  WorkCollectEvent,
  WorkCollectRun,
  WorkIntegrationSettings,
  WorkIntegrationStatus,
  WorkItem,
  WorkItemStatus,
} from "@zen/shared";

export type WorkRange = "today" | "week" | "all";

function rangeBounds(range: WorkRange): { from?: number; to?: number } {
  const now = new Date();
  if (range === "all") {
    return {};
  }
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (range === "week") {
    // 周一为一周起点；跨周未完成项靠「全部」也能看到
    const weekday = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - weekday);
  }
  return { from: start.getTime() };
}

export const useWorkIntegrationStore = defineStore("work-integration", () => {
  const status = ref<WorkIntegrationStatus | null>(null);
  const items = ref<WorkItem[]>([]);
  const runs = ref<WorkCollectRun[]>([]);
  const loading = ref(false);
  const collecting = ref(false);
  const range = ref<WorkRange>("today");
  const lastEvent = ref<WorkCollectEvent | null>(null);
  const error = ref("");

  const settings = computed<WorkIntegrationSettings | null>(() => status.value?.settings ?? null);
  const counts = computed(() => status.value?.counts ?? { today: 0, week: 0, pendingConfirm: 0, todo: 0 });

  async function refresh(): Promise<void> {
    if (!window.zen?.workIntegration) {
      return;
    }
    loading.value = true;
    try {
      status.value = await window.zen.workIntegration.status();
      await Promise.all([loadItems(), loadRuns()]);
    } finally {
      loading.value = false;
    }
  }

  async function loadItems(): Promise<void> {
    if (!window.zen?.workIntegration) {
      return;
    }
    items.value = await window.zen.workIntegration.listItems(rangeBounds(range.value));
  }

  async function loadRuns(): Promise<void> {
    if (!window.zen?.workIntegration) {
      return;
    }
    runs.value = await window.zen.workIntegration.listRuns(50);
  }

  async function setRange(next: WorkRange): Promise<void> {
    range.value = next;
    await loadItems();
  }

  async function setSettings(patch: Partial<WorkIntegrationSettings>): Promise<void> {
    if (!window.zen?.workIntegration) {
      return;
    }
    const next = await window.zen.workIntegration.setSettings(patch);
    if (status.value) {
      status.value = { ...status.value, settings: next };
    }
  }

  async function runNow(): Promise<void> {
    if (!window.zen?.workIntegration || collecting.value) {
      return;
    }
    collecting.value = true;
    error.value = "";
    try {
      const result = await window.zen.workIntegration.runNow();
      if (!result.ok && result.error) {
        error.value = result.error;
      }
      await refresh();
    } finally {
      collecting.value = false;
    }
  }

  async function setItemStatus(itemId: string, next: WorkItemStatus): Promise<void> {
    await window.zen?.workIntegration.setItemStatus(itemId, next);
    await Promise.all([loadItems(), refreshStatusOnly()]);
  }

  async function assignWorkspace(itemId: string, workspacePath: string): Promise<void> {
    await window.zen?.workIntegration.assignWorkspace(itemId, workspacePath);
    await loadItems();
  }

  async function advance(itemId: string): Promise<{ ok: boolean; sessionId?: string; reason?: string }> {
    const result = (await window.zen?.workIntegration.advance(itemId)) ?? { ok: false };
    await loadItems();
    return result;
  }

  async function refreshStatusOnly(): Promise<void> {
    if (!window.zen?.workIntegration) {
      return;
    }
    status.value = await window.zen.workIntegration.status();
  }

  /** 订阅 main 侧广播；返回取消订阅函数 */
  function subscribe(): () => void {
    const api = window.zen?.workIntegration;
    if (!api) {
      return () => {};
    }
    const offChanged = api.onChanged((next) => {
      status.value = next;
    });
    const offItems = api.onItemsChanged(() => {
      void loadItems();
      void loadRuns();
    });
    const offRun = api.onRunEvent((event) => {
      lastEvent.value = event;
      collecting.value = event.phase !== "done" && event.phase !== "error";
    });
    return () => {
      offChanged();
      offItems();
      offRun();
    };
  }

  return {
    status,
    settings,
    counts,
    items,
    runs,
    loading,
    collecting,
    range,
    lastEvent,
    error,
    refresh,
    loadItems,
    loadRuns,
    setRange,
    setSettings,
    runNow,
    setItemStatus,
    assignWorkspace,
    advance,
    subscribe,
  };
});
