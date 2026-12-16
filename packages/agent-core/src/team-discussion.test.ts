import { afterEach, expect, it, vi } from "vitest";
import type { DiscussionAgentBridge, DiscussionAgentOutcome } from "./agent-config";
import { runTeamDiscussion } from "./team-discussion";

const outcome: DiscussionAgentOutcome = { topic: "方案", status: "completed", rounds: 1, completedRounds: 1, members: ["甲", "乙"], conclusion: null, absent: [] };
afterEach(() => vi.useRealTimers());

it("超过30秒的讨论使用短RPC轮询，不占用单个长宿主调用", async () => {
  vi.useFakeTimers();
  let finished = false;
  const status = vi.fn(async () => finished ? { done: true, status: "completed", outcome } : { done: false, status: "running" });
  const cancel = vi.fn(async () => undefined);
  const bridge: DiscussionAgentBridge = { start: vi.fn(async () => ({ id: "d1" })), status, cancel };
  const progress = vi.fn();
  const result = runTeamDiscussion(bridge, { topic: "方案", memberIds: [] }, undefined, progress);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(status.mock.calls.length).toBeGreaterThan(30);
  expect(progress).toHaveBeenCalled();
  finished = true; await vi.advanceTimersByTimeAsync(1000);
  expect(await result).toEqual(outcome);
  expect(cancel).not.toHaveBeenCalled();
});

it("进入总结时立即更新进度，同一阶段不重复播报", async () => {
  vi.useFakeTimers();
  let status = "running";
  const progress = vi.fn();
  const result = runTeamDiscussion({
    start: async () => ({ id: "d1" }),
    status: async () => ({ status, done: status === "completed", outcome }),
  }, { topic: "方案", memberIds: [] }, undefined, progress);
  await vi.advanceTimersByTimeAsync(2_000);
  status = "summarizing";
  await vi.advanceTimersByTimeAsync(1_000);
  expect(progress).toHaveBeenCalledTimes(2);
  expect(progress).toHaveBeenLastCalledWith(expect.stringContaining("（summarizing）"));
  status = "completed";
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(result).resolves.toEqual(outcome);
});

it("取消等待会关闭本次讨论，迟到轮询不会恢复工具", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const cancel = vi.fn(async () => undefined);
  const bridge: DiscussionAgentBridge = { start: async () => ({ id: "d1" }), status: async () => ({ done: false, status: "running" }), cancel };
  const result = runTeamDiscussion(bridge, { topic: "方案", memberIds: [] }, controller.signal);
  const rejected = expect(result).rejects.toThrow("中断");
  await vi.advanceTimersByTimeAsync(10);
  controller.abort();
  await rejected;
  expect(cancel).toHaveBeenCalledWith("d1");
});

it("无终态讨论25分钟后终止且保留可回看的记录", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn(async () => undefined);
  const result = runTeamDiscussion({ start: async () => ({ id: "d1" }), status: async () => ({ done: false, status: "running" }), cancel }, { topic: "方案", memberIds: [] });
  const rejected = expect(result).rejects.toThrow("超过25分钟");
  await vi.advanceTimersByTimeAsync(0);
  vi.setSystemTime(Date.now() + 25 * 60_000);
  await vi.advanceTimersByTimeAsync(1000);
  await rejected;
  expect(cancel).toHaveBeenCalledWith("d1");
});

it("清理失败保留原始等待错误，并明确停止未确认", async () => {
  const result = runTeamDiscussion({
    start: async () => ({ id: "d1" }),
    status: async () => { throw new Error("状态读取失败"); },
    cancel: async () => { throw new Error("存储忙"); },
  }, { topic: "方案", memberIds: [] });
  await expect(result).rejects.toThrow("状态读取失败；讨论停止未确认：存储忙");
});
