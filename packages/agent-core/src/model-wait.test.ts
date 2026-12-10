import { getEventListeners } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { ModelIdleError, ModelWait } from "./model-wait";

afterEach(() => { vi.useRealTimers(); });

it("多个工具执行重叠时，只在全部工具结束后重新计算模型空闲", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const wait = new ModelWait(controller.signal, 100);
  let error: unknown;
  const pending = wait.wait(new Promise(() => {})).catch((value: unknown) => { error = value; });
  const firstDone = wait.suspend();
  const secondDone = wait.suspend();
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(error).toBeUndefined();
  firstDone();
  firstDone();
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(error).toBeUndefined();
  secondDone();
  await vi.advanceTimersByTimeAsync(99);
  expect(error).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(error).toBeInstanceOf(ModelIdleError);
  wait.dispose();
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it("底层不响应取消时也立即解除等待，并在收尾时移除监听", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const wait = new ModelWait(controller.signal, 100);
  const pending = wait.wait(new Promise(() => {}));
  controller.abort();
  await expect(pending).rejects.toThrow("取消");
  wait.dispose();
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});
