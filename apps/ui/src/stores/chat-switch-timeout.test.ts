// 回归：会话进行中主进程繁忙时，切换会话不能让界面永远停在「点了没反应」。
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatStore } from "@/stores/chat";
import { openSessionById } from "@/lib/open-session";
import { useWorkspaceStore } from "@/stores/workspace";

import type { SessionRecord } from "@vela/shared";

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
  vi.stubGlobal("vela", {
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
  it("打开快照后工作树卡住也会超时，不在原会话发送给目标会话的消息", async () => {
    vi.useFakeTimers();
    const chat = useChatStore();
    const before = chat.sessionId;
    const target = record("s2");
    Object.assign(window.vela!.session, {
      snapshot: vi.fn().mockResolvedValue({ session: target, messages: [] }),
      worktree: vi.fn(() => new Promise(() => undefined)),
      create: vi.fn().mockResolvedValue(record(before)),
    });
    const switching = chat.loadSession(target);
    chat.input = "给新会话的指令";
    const sending = chat.send();
    await vi.advanceTimersByTimeAsync(6100);
    expect(chat.lastError).toContain("超时");
    await Promise.all([switching, sending]);
    expect(chat.sessionId).toBe(before);
    expect(chat.input).toBe("给新会话的指令");
    expect(window.vela!.session.create).not.toHaveBeenCalled();
    expect(window.vela!.agent.run).not.toHaveBeenCalled();
  });

  it("快速点回当前会话可取消尚未完成的切换", async () => {
    const chat = useChatStore();
    const before = chat.sessionId;
    const target = record("s2");
    vi.mocked(window.vela!.session.snapshot).mockResolvedValueOnce({ session: target, messages: [] });
    const switching = chat.loadSession(target);
    await chat.loadSession(record(before));
    await switching;
    expect(chat.sessionId).toBe(before);
  });

  it("按 ID 跳转时，目标快照已失效不能报告成功或改动选中工作区", async () => {
    localStorage.clear();
    const workspace = useWorkspaceStore();
    const target = { ...record("s2"), workspaceId: "work" };
    Object.assign(window.vela!.workspace, {
      list: vi.fn().mockResolvedValue([{ id: "common", sessions: [] }, { id: "work", sessions: [target] }]),
    });
    vi.mocked(window.vela!.session.snapshot).mockResolvedValueOnce(null);
    expect(await openSessionById("s2")).toBe(false);
    expect(workspace.activeId).toBe("common");
  });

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
