// 回归：会话进行中主进程繁忙时，切换会话不能让界面永远停在「点了没反应」。
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatStore } from "@/stores/chat";

import type { SessionRecord } from "@zen/shared";

const record = (id: string): SessionRecord => ({
  id,
  title: id,
  workspaceId: null,
  draft: "",
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
});

let pinia: ReturnType<typeof createPinia>;

beforeEach(() => {
  localStorage.clear();
  pinia = createPinia();
  setActivePinia(pinia);
  vi.stubGlobal("zen", {
    app: { info: vi.fn().mockResolvedValue({}) },
    agent: { onEvent: vi.fn(() => () => undefined), run: vi.fn().mockResolvedValue({ ok: true }) },
    session: {
      // 主进程忙于跑 Agent：快照请求迟迟不返回
      snapshot: vi.fn(() => new Promise(() => undefined)),
      open: vi.fn(() => new Promise(() => undefined)),
      setDraft: vi.fn().mockResolvedValue(undefined),
      setModel: vi.fn().mockResolvedValue(undefined),
    },
    workspace: { list: vi.fn().mockResolvedValue([]) },
    git: { info: vi.fn().mockResolvedValue({ repo: "", branch: "" }), status: vi.fn().mockResolvedValue(null) },
  });
});

afterEach(() => {
  disposePinia(pinia);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("会话切换超时", () => {
  it("快照超时后保留当前会话并给出提示，而不是挂住", async () => {
    vi.useFakeTimers();
    const chat = useChatStore();
    const before = chat.sessionId;

    const switching = chat.loadSession(record("s2"));
    await vi.advanceTimersByTimeAsync(6100);
    await expect(switching).resolves.toBeUndefined();

    expect(chat.sessionId).toBe(before);
    expect(chat.lastError).toContain("超时");
  });
});
