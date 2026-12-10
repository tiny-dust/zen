import { afterEach, expect, it, vi } from "vitest";
import {
  beginAgentPreparation, cancelAgentPreparation, cancelAllAgentPreparations,
  isAgentPreparing,
} from "./agent-preparation";

afterEach(() => { cancelAllAgentPreparations(); vi.useRealTimers(); });

it("整体停止取消所有准备，已经运行的阶段不受准备取消入口影响", async () => {
  vi.useFakeTimers();
  const first = beginAgentPreparation("shutdown-first");
  const second = beginAgentPreparation("shutdown-second");
  const running = beginAgentPreparation("shutdown-running");
  running.endPreparation();
  let firstStopped = false;
  const pendingFirst = first.wait(() => new Promise(() => {})).catch(() => { firstStopped = true; });
  let secondStopped = false;
  const pendingSecond = second.wait(() => new Promise(() => {})).catch(() => { secondStopped = true; });
  cancelAllAgentPreparations();
  await vi.advanceTimersByTimeAsync(0);
  expect(firstStopped).toBe(true);
  expect(secondStopped).toBe(true);
  await Promise.all([pendingFirst, pendingSecond]);
  expect(isAgentPreparing(first.sessionId)).toBe(false);
  expect(isAgentPreparing(second.sessionId)).toBe(false);
  expect(cancelAgentPreparation(running.sessionId)).toBe(false);
  expect(() => running.assertCurrent()).not.toThrow();
});

it("P/A共享代际，正常模型运行不占准备预算，下一阶段得到完整新预算", async () => {
  vi.useFakeTimers();
  const lease = beginAgentPreparation("phase-budget");
  await vi.advanceTimersByTimeAsync(110_000);
  lease.endPreparation();
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(() => lease.assertCurrent()).not.toThrow();
  expect(isAgentPreparing(lease.sessionId)).toBe(false);
  lease.beginPhase();
  await vi.advanceTimersByTimeAsync(119_999);
  expect(() => lease.assertCurrent()).not.toThrow();
  await vi.advanceTimersByTimeAsync(1);
  expect(() => lease.assertCurrent()).toThrow("准备超时");
});

it("旧代际不能调用新的准备操作，即使旧异步请求迟到完成", async () => {
  vi.useFakeTimers();
  const old = beginAgentPreparation("generation-test");
  let release = () => {};
  const oldRequest = new Promise<void>((resolve) => { release = resolve; });
  const previous = old.wait(() => oldRequest).catch((error: unknown) => error);
  const current = beginAgentPreparation(old.sessionId);
  release();
  await expect(previous).resolves.toMatchObject({ code: "preparation_superseded" });
  let called = false;
  await expect(old.wait(() => { called = true; })).rejects.toMatchObject({ code: "preparation_superseded" });
  expect(called).toBe(false);
  expect(current.isPreparing()).toBe(true);
});
