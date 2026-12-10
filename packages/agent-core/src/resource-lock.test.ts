import { getEventListeners } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS, ResourceLock } from "./resource-lock";

/**
 * 独占资源锁：
 * - 同一时刻只有一个持有者，任务串行执行
 * - 等锁阶段可被 abort 中断（立即 reject、不执行 fn），但队位保持：后继不得越过持锁者
 * - 持锁执行中被 abort 只通知 signal；fn settle 后才释放锁并放行队列（不假装释放）
 * - release 幂等；abort 监听在等待/执行结束后移除
 * - onHold 通知占用变化；currentHolder 反映持有者
 */

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("ResourceLock", () => {
  it.each(["acquire", "release"])("%s 状态回调抛错也必须释放锁和队位", async (phase) => {
    vi.useFakeTimers();
    try {
      const lock = new ResourceLock();
      lock.onHold = (owner) => {
        if ((phase === "acquire" && owner !== null) || (phase === "release" && owner === null)) {
          throw new Error("observer failed");
        }
      };
      await expect(lock.run("first", "write", async () => "first")).rejects.toThrow("observer failed");
      lock.onHold = null;
      let settled = false;
      const next = lock.run("second", "write", async () => "second").then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      expect(lock.currentHolder).toBeNull();
      await next;
    } finally {
      vi.useRealTimers();
    }
  });

  it("独占任务串行执行且 onHold 通知占用变化", async () => {
    const lock = new ResourceLock();
    const order: string[] = [];
    const holds: Array<string | null> = [];
    lock.onHold = (ownerId) => holds.push(ownerId);

    const first = lock.run("a", "write", async () => {
      order.push("a-start");
      expect(lock.currentHolder).toBe("a");
      await delay(20);
      order.push("a-end");
    });
    const second = lock.run("b", "terminal", async () => {
      order.push("b-start");
      expect(lock.currentHolder).toBe("b");
      order.push("b-end");
    });

    await Promise.all([first, second]);
    expect(order).toEqual(["a-start", "a-end", "b-start", "b-end"]);
    expect(holds).toEqual(["a", null, "b", null]);
    expect(lock.currentHolder).toBeNull();
  });

  it("等锁阶段被 abort 时抛错放行，不执行排队任务", async () => {
    const lock = new ResourceLock();
    const controller = new AbortController();
    let ranQueued = false;

    const holder = lock.run("slow", "terminal", async () => {
      await delay(30);
      return "held";
    });
    const queued = lock.run(
      "waiting",
      "write",
      async () => {
        ranQueued = true;
        return "ran";
      },
      controller.signal,
    );

    await delay(5);
    controller.abort();

    await expect(queued).rejects.toThrow("已中断（暂停或取消）");
    expect(ranQueued).toBe(false);
    await expect(holder).resolves.toBe("held");
    // 队列槽位已放行，后续任务可继续
    await expect(lock.run("c", "write", async () => "ok")).resolves.toBe("ok");
  });

  it("signal 已中止时不执行任务直接抛错", async () => {
    const lock = new ResourceLock();
    const controller = new AbortController();
    controller.abort();

    await expect(
      lock.run("x", "browser", async () => "never", controller.signal),
    ).rejects.toThrow("已中断（暂停或取消）");
    expect(lock.currentHolder).toBeNull();
  });

  it("任务抛错也释放锁", async () => {
    const lock = new ResourceLock();
    await expect(
      lock.run("bad", "write", async () => {
        throw new Error("task failed");
      }),
    ).rejects.toThrow("task failed");
    expect(lock.currentHolder).toBeNull();
    await expect(lock.run("next", "write", async () => "ok")).resolves.toBe("ok");
  });

  it("持锁任务永不结束：取消排队者立即 reject，后继仍不得越过持锁者", async () => {
    const lock = new ResourceLock();
    const events: string[] = [];
    let finishA!: () => void;

    const a = lock.run("a", "write", async () => {
      events.push("a-start");
      await new Promise<void>((resolve) => {
        finishA = resolve;
      });
      events.push("a-end");
      return "a";
    });
    await delay(0);
    expect(lock.currentHolder).toBe("a");

    const bController = new AbortController();
    const b = lock.run(
      "b",
      "write",
      async () => {
        events.push("b-start");
        return "b";
      },
      bController.signal,
    );
    const c = lock.run("c", "write", async () => {
      events.push("c-start");
      return "c";
    });

    await delay(5);
    bController.abort();
    // 排队者立刻返回（不执行 fn）
    await expect(b).rejects.toThrow("已中断（暂停或取消）");
    // 持锁者仍在执行：后继 C 不得开始
    await delay(20);
    expect(events).toEqual(["a-start"]);
    expect(lock.currentHolder).toBe("a");

    finishA();
    await expect(a).resolves.toBe("a");
    await expect(c).resolves.toBe("c");
    expect(events).toEqual(["a-start", "a-end", "c-start"]);
    expect(lock.currentHolder).toBeNull();
  });

  it("取消持锁任务：只通知 signal，fn settle 前不放行队列", async () => {
    const lock = new ResourceLock();
    const controller = new AbortController();
    const order: string[] = [];

    const a = lock.run(
      "a",
      "terminal",
      async (signal) => {
        order.push("a-start");
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => setTimeout(resolve, 30), { once: true });
        });
        order.push("a-settled");
        return "a";
      },
      controller.signal,
    );
    const c = lock.run("c", "write", async () => {
      order.push("c-start");
      return "c";
    });

    await delay(5);
    controller.abort();
    // 已通知 signal，但锁还没释放：仍由 A 持有
    expect(lock.currentHolder).toBe("a");
    await delay(15);
    expect(order).toEqual(["a-start"]);

    await expect(a).resolves.toBe("a");
    await expect(c).resolves.toBe("c");
    expect(order).toEqual(["a-start", "a-settled", "c-start"]);
    expect(lock.currentHolder).toBeNull();
  });

  it("持锁任务忽略 abort：锁保持占用，不假装释放", async () => {
    const lock = new ResourceLock();
    const controller = new AbortController();
    const holds: Array<string | null> = [];
    lock.onHold = (ownerId) => holds.push(ownerId);
    let finishA!: () => void;

    const a = lock.run(
      "a",
      "write",
      async () => {
        await new Promise<void>((resolve) => {
          finishA = resolve;
        });
        return "a";
      },
      controller.signal,
    );
    await delay(5);
    controller.abort();
    await delay(20);
    // 执行方不理会 abort：锁仍归 A，队列不放行
    expect(lock.currentHolder).toBe("a");
    expect(holds).toEqual(["a"]);

    finishA();
    await expect(a).resolves.toBe("a");
    expect(lock.currentHolder).toBeNull();
    expect(holds).toEqual(["a", null]);
  });

  it("重复取消与重复 release 幂等：onHold 只收尾一次，后继照常执行", async () => {
    const lock = new ResourceLock();
    const holds: Array<string | null> = [];
    lock.onHold = (ownerId) => holds.push(ownerId);
    const controller = new AbortController();
    let finishA!: () => void;

    const a = lock.run("a", "write", async () => {
      await new Promise<void>((resolve) => {
        finishA = resolve;
      });
      return "a";
    });
    const b = lock.run("b", "write", async () => "b", controller.signal);
    await delay(5);
    controller.abort();
    controller.abort();
    await expect(b).rejects.toThrow("已中断（暂停或取消）");

    finishA();
    await a;
    await expect(lock.run("c", "write", async () => "c")).resolves.toBe("c");
    expect(holds).toEqual(["a", null, "c", null]);
    expect(lock.currentHolder).toBeNull();
  });

  it("失败路径只释放一次，后续任务正常串行", async () => {
    const lock = new ResourceLock();
    const holds: Array<string | null> = [];
    lock.onHold = (ownerId) => holds.push(ownerId);

    await expect(
      lock.run("bad", "write", async () => {
        throw new Error("task failed");
      }),
    ).rejects.toThrow("task failed");
    await expect(lock.run("ok", "terminal", async () => "ok")).resolves.toBe("ok");
    expect(holds).toEqual(["bad", null, "ok", null]);
  });

  it("abort 监听在等待结束/任务结束后移除（不泄漏）", async () => {
    const lock = new ResourceLock();
    const waitingSignal = new AbortController();
    const holdingSignal = new AbortController();
    let finishA!: () => void;

    const a = lock.run(
      "a",
      "write",
      async () => {
        await new Promise<void>((resolve) => {
          finishA = resolve;
        });
        return "a";
      },
      holdingSignal.signal,
    );
    await delay(0);
    expect(getEventListeners(holdingSignal.signal, "abort")).toHaveLength(1);

    const b = lock.run("b", "write", async () => "b", waitingSignal.signal);
    expect(getEventListeners(waitingSignal.signal, "abort")).toHaveLength(1);
    waitingSignal.abort();
    await expect(b).rejects.toThrow("已中断（暂停或取消）");
    expect(getEventListeners(waitingSignal.signal, "abort")).toHaveLength(0);

    finishA();
    await a;
    expect(getEventListeners(holdingSignal.signal, "abort")).toHaveLength(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("默认等锁上限是 5 分钟（可传 0 关闭）", () => {
    expect(DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS).toBe(300_000);
  });

  it("持锁者永不 settle：等锁超上限 reject lock_timeout，后继仍不得越过持锁者", async () => {
    const lock = new ResourceLock();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const events: string[] = [];
    let finishA!: () => void;
    let bStarted = false;

    const a = lock.run("agent-a", "terminal", async () => {
      await new Promise<void>((resolve) => {
        finishA = resolve;
      });
      return "a";
    });
    await delay(0);
    expect(lock.currentHolder).toBe("agent-a");

    const b = lock.run(
      "agent-b",
      "write",
      async () => {
        bStarted = true;
        return "b";
      },
      undefined,
      { acquireTimeoutMs: 20 },
    );
    const c = lock.run("agent-c", "write", async () => {
      events.push("c-start");
      return "c";
    });

    await expect(b).rejects.toThrow("lock_timeout");
    await expect(b).rejects.toMatchObject({ code: "lock_timeout", label: "write", holder: "agent-a" });
    expect(bStarted).toBe(false);
    // 超时同样保持队位：A 还占着锁，C 不得越过
    expect(lock.currentHolder).toBe("agent-a");
    await delay(30);
    expect(events).toEqual([]);

    // 日志只带 label / holder / 时长，不带命令或文件内容
    const logged = warn.mock.calls.map((args) => String(args[0])).join("\n");
    expect(logged).toContain("[resource-lock] 等锁超时");
    expect(logged).toContain("label=write");
    expect(logged).toContain("holder=agent-a");

    finishA();
    await expect(a).resolves.toBe("a");
    await expect(c).resolves.toBe("c");
    expect(events).toEqual(["c-start"]);
    expect(lock.currentHolder).toBeNull();
  });

  it("等锁上限未到就被 abort：立即按中断收场，不报 lock_timeout", async () => {
    const lock = new ResourceLock();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = new AbortController();
    let finishA!: () => void;

    const a = lock.run("a", "terminal", async () => {
      await new Promise<void>((resolve) => {
        finishA = resolve;
      });
      return "a";
    });
    await delay(0);

    const b = lock.run("b", "write", async () => "b", controller.signal, {
      acquireTimeoutMs: 5_000,
    });
    await delay(5);
    const abortedAt = Date.now();
    controller.abort();
    await expect(b).rejects.toThrow("已中断（暂停或取消）");
    expect(Date.now() - abortedAt).toBeLessThan(1_000);
    expect(warn).not.toHaveBeenCalled();

    finishA();
    await expect(a).resolves.toBe("a");
  });

  it("等锁状态回调：排队时 true→false 并带 holder，锁空闲时零回调", async () => {
    const lock = new ResourceLock();
    const idleCalls: boolean[] = [];
    await lock.run("idle", "write", async () => "ok", undefined, {
      onWait: (waiting) => idleCalls.push(waiting),
    });
    expect(idleCalls).toEqual([]);

    const seen: Array<{ waiting: boolean; holder: string | null }> = [];
    let finishA!: () => void;
    const a = lock.run("a", "terminal", async () => {
      await new Promise<void>((resolve) => {
        finishA = resolve;
      });
      return "a";
    });
    await delay(0);
    const b = lock.run("b", "terminal", async () => "b", undefined, {
      onWait: (waiting, info) => seen.push({ waiting, holder: info.holder }),
    });
    expect(seen).toEqual([{ waiting: true, holder: "a" }]);

    finishA();
    await a;
    await expect(b).resolves.toBe("b");
    expect(seen).toEqual([
      { waiting: true, holder: "a" },
      { waiting: false, holder: null },
    ]);
  });
});
