import type { Ref } from "vue";
import { computed } from "vue";

import type { BrowserHistoryItem } from "@vela/shared";

import { i18n } from "@/locales";
import { siteKey } from "@/lib/site-url";

const HISTORY_LIMIT = 50;
const SUGGESTION_LIMIT = 8;
/** 旧版全局历史 key：只供公共区首次迁移 */
export const LEGACY_HISTORY_KEY = "zen.browser.history";

function historyKeyOf(sessionId: string): string {
  return `zen.browser.history:${sessionId}`;
}

/** 同一页面只保留最近一次：按归一化地址去重（忽略 hash / 尾斜杠 / 跟踪参数） */
function dedupeHistory(items: BrowserHistoryItem[]): BrowserHistoryItem[] {
  const seen = new Set<string>();
  const out: BrowserHistoryItem[] = [];
  for (const item of items) {
    const key = siteKey(item.url);
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(item);
  }
  return out;
}

function parseHistory(raw: string | null): BrowserHistoryItem[] {
  try {
    const list = JSON.parse(raw || "[]");
    if (!Array.isArray(list)) {
      return [];
    }
    return dedupeHistory(
      list.filter(
        (item): item is BrowserHistoryItem =>
          Boolean(item) &&
          typeof (item as BrowserHistoryItem).url === "string" &&
          Boolean((item as BrowserHistoryItem).url),
      ),
    ).slice(0, HISTORY_LIMIT);
  } catch {
    return [];
  }
}

/** 读取某个 key 的历史（坏 JSON / 非数组 / 脏条目安全回落空表） */
export function loadHistory(key: string): BrowserHistoryItem[] {
  return parseHistory(localStorage.getItem(key));
}

export function saveHistory(key: string, items: BrowserHistoryItem[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(items.slice(0, HISTORY_LIMIT)));
  } catch {
    // quota / private mode
  }
}

/** 旧全局历史只对公共区可见，用户清空后不再恢复。 */
export function loadSessionHistory(sessionId: string): BrowserHistoryItem[] {
  const key = historyKeyOf(sessionId);
  if (sessionId === "common" && localStorage.getItem(key) === null) return loadHistory(LEGACY_HISTORY_KEY);
  return loadHistory(key);
}

/**
 * 按输入匹配历史联想：空输入给最近 N 条，非空按 URL/主机前缀 → 标题前缀 → 包含 排序。
 * 地址栏（BrowserPanel）与右侧起始页（PanelHome）共用同一口径。
 */
export function matchBrowserHistory(history: BrowserHistoryItem[], query: string): BrowserHistoryItem[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return history.slice(0, SUGGESTION_LIMIT);
  }
  const bare = q.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  return history
    .map((item, index) => {
      const url = item.url.toLowerCase();
      const host = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
      const title = (item.title || "").toLowerCase();
      let score = -1;
      if (url.startsWith(q) || host.startsWith(bare)) score = 0;
      else if (title.startsWith(q) || title.startsWith(bare)) score = 1;
      else if (host.includes(bare) || url.includes(q)) score = 2;
      else if (title.includes(q)) score = 3;
      return { item, index, score };
    })
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .slice(0, SUGGESTION_LIMIT)
    .map((entry) => entry.item);
}

/** 浏览历史子域的依赖：联想要读当前输入，清空要提示 */
export interface BrowserHistoryOptions {
  urlInput: Ref<string>;
  panelNote: Ref<string>;
  /** 历史列表（按 chat 会话分桶，由 browser store 持有并随会话切换恢复） */
  history: Ref<BrowserHistoryItem[]>;
  /** 持久化回调（browser store 按当前会话 key 落盘） */
  persist: (items: BrowserHistoryItem[]) => void;
}

/** 浏览历史：地址栏联想建议 + 增删清（列表本体由调用方持有，随会话分桶） */
export function createBrowserHistory(options: BrowserHistoryOptions) {
  const { urlInput, panelNote, history, persist } = options;

  const suggestions = computed(() => matchBrowserHistory(history.value, urlInput.value));

  function pushHistory(url: string, title: string) {
    if (!url || url === "about:blank") {
      return;
    }
    // 同一页面（忽略 hash / 尾斜杠 / 跟踪参数）只留最新一条，历史里不堆重复地址
    const key = siteKey(url);
    const next = dedupeHistory([
      { url, title: title || url, visitedAt: Date.now() },
      ...history.value.filter((item) => siteKey(item.url) !== key),
    ]).slice(0, HISTORY_LIMIT);
    history.value = next;
    persist(next);
  }

  function removeHistory(url: string) {
    // 删除按同一去重口径：把该页面的所有写法一起清掉
    const key = siteKey(url);
    const next = history.value.filter((item) => siteKey(item.url) !== key);
    history.value = next;
    persist(next);
  }

  function clearHistory() {
    history.value = [];
    persist([]);
    panelNote.value = i18n.global.t("app.browserHistory.cleared");
  }

  return { history, suggestions, pushHistory, removeHistory, clearHistory };
}

export type BrowserHistory = ReturnType<typeof createBrowserHistory>;
