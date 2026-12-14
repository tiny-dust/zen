// 讨论 IPC 契约：6 个通道、参数守卫、状态摘要广播与 preload 方法对应关系。
// 服务层整体 mock（这里只验证装配与穿透，编排行为见 discussion-service.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DISCUSSION_UPDATED_CHANNEL } from "@vela/shared";
import type { DiscussionSummary } from "@vela/shared";

const state = vi.hoisted(() => ({
  handlers: [] as Array<{ channel: string; fn: (...args: unknown[]) => unknown }>,
  listeners: [] as Array<{ channel: string; fn: (event: unknown, payload: DiscussionSummary) => void }>,
  removed: [] as Array<{ channel: string; fn: unknown }>,
}));

const serviceMock = vi.hoisted(() => ({
  setEmitter: vi.fn(),
  createDiscussion: vi.fn(),
  cancelDiscussion: vi.fn(),
  finishDiscussion: vi.fn(),
  retrySummary: vi.fn(),
  getDiscussion: vi.fn(),
  listDiscussions: vi.fn(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      state.handlers.push({ channel, fn });
    },
  },
  ipcRenderer: {
    invoke: vi.fn(),
    on: (channel: string, fn: (event: unknown, payload: DiscussionSummary) => void) => {
      state.listeners.push({ channel, fn });
    },
    removeListener: (channel: string, fn: unknown) => {
      state.removed.push({ channel, fn });
    },
  },
}));

vi.mock("./discussion-service", () => ({ discussions: serviceMock }));

import { ipcRenderer } from "electron";

import { discussionsApi } from "../preload/discussions";
import { registerDiscussionIpc } from "./discussion-ipc";

function handler(channel: string): (...args: unknown[]) => unknown {
  const found = state.handlers.find((item) => item.channel === channel);
  if (!found) {
    throw new Error(`未注册通道：${channel}`);
  }
  return found.fn;
}

beforeEach(() => {
  state.handlers = [];
  state.listeners = [];
  state.removed = [];
  vi.clearAllMocks();
});

describe("主进程 IPC", () => {
  it("注册 7 个通道并接上状态摘要广播", () => {
    const broadcast = vi.fn();
    registerDiscussionIpc(broadcast);
    expect(state.handlers.map((item) => item.channel).sort()).toEqual([
      "discussions:cancel",
      "discussions:create",
      "discussions:finish",
      "discussions:get",
      "discussions:list",
      "discussions:list-teams",
      "discussions:retry-summary",
    ]);
    // 讨论服务通过同一个事件通道推精简摘要（不含发言正文）
    expect(serviceMock.setEmitter).toHaveBeenCalledTimes(1);
    const emit = serviceMock.setEmitter.mock.calls[0]![0] as (summary: DiscussionSummary) => void;
    const summary = { id: "d1", status: "running" } as DiscussionSummary;
    emit(summary);
    expect(broadcast).toHaveBeenCalledWith(DISCUSSION_UPDATED_CHANNEL, summary);
  });

  it("入参原样透传，非字符串 id 统一降级为空串", async () => {
    registerDiscussionIpc(vi.fn());
    const input = { sessionId: "s1", topic: "议题", memberIds: ["a", "b"], hostId: "a" };

    await handler("discussions:create")({}, input);
    expect(serviceMock.createDiscussion).toHaveBeenCalledWith(input);

    await handler("discussions:list")({}, "s1");
    expect(serviceMock.listDiscussions).toHaveBeenCalledWith("s1");
    await handler("discussions:list")({}, 42);
    expect(serviceMock.listDiscussions).toHaveBeenLastCalledWith("");

    await handler("discussions:get")({}, "d1");
    expect(serviceMock.getDiscussion).toHaveBeenCalledWith("d1");
    await handler("discussions:get")({}, null);
    expect(serviceMock.getDiscussion).toHaveBeenLastCalledWith("");

    await handler("discussions:cancel")({}, "d1");
    expect(serviceMock.cancelDiscussion).toHaveBeenCalledWith("d1");
    await handler("discussions:finish")({}, "d1");
    expect(serviceMock.finishDiscussion).toHaveBeenCalledWith("d1");
    await handler("discussions:retry-summary")({}, "d1");
    expect(serviceMock.retrySummary).toHaveBeenCalledWith("d1");
  });
});

describe("preload 契约", () => {
  it("方法对应通道，onUpdated 可订阅可退订", async () => {
    const invoke = vi.mocked(ipcRenderer.invoke);
    await discussionsApi.discussions.list("s1");
    expect(invoke).toHaveBeenLastCalledWith("discussions:list", "s1");
    await discussionsApi.discussions.get("d1");
    expect(invoke).toHaveBeenLastCalledWith("discussions:get", "d1");
    await discussionsApi.discussions.cancel("d1");
    expect(invoke).toHaveBeenLastCalledWith("discussions:cancel", "d1");
    await discussionsApi.discussions.finish("d1");
    expect(invoke).toHaveBeenLastCalledWith("discussions:finish", "d1");
    await discussionsApi.discussions.retrySummary("d1");
    expect(invoke).toHaveBeenLastCalledWith("discussions:retry-summary", "d1");

    const seen: DiscussionSummary[] = [];
    const off = discussionsApi.discussions.onUpdated((summary) => seen.push(summary));
    expect(state.listeners[0]!.channel).toBe(DISCUSSION_UPDATED_CHANNEL);
    const summary = { id: "d1", status: "completed" } as DiscussionSummary;
    state.listeners[0]!.fn({}, summary);
    expect(seen).toEqual([summary]);
    off();
    expect(state.removed[0]!.channel).toBe(DISCUSSION_UPDATED_CHANNEL);
  });
});
