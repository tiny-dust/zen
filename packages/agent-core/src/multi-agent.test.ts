import { describe, expect, it, vi } from "vitest";

import type { ExpertProfile } from "@vela/shared";

import { MultiAgentOrchestrator, ResourceLock } from "./multi-agent";

/**
 * 多 Agent 调度回归：
 * - 空闲超时（无进展）取消；活跃保活；等待用户暂停空闲计时
 * - 无墙钟上限：持续有进展 / 等待用户不会因运行时长被杀
 * - 多问询并发：多个子任务同时 ask，分别回答后都能完成
 */

function createOrchestrator(
  runChild: ConstructorParameters<typeof MultiAgentOrchestrator>[0]["runChild"],
  overrides: Partial<ConstructorParameters<typeof MultiAgentOrchestrator>[0]> = {},
) {
  return new MultiAgentOrchestrator({
    parentSessionId: "sess-test",
    emit: () => {},
    resourceLock: new ResourceLock(),
    runChild,
    ...overrides,
  });
}

/** 轮询到允许重试为止（验证「旧 attempt 确认停止后才可重试」） */
async function retryWhenSettled(
  orchestrator: MultiAgentOrchestrator,
  agentId: string,
  timeoutMs = 2000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (orchestrator.retry(agentId)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
}

describe("MultiAgentOrchestrator 空闲超时与保活", () => {
  it("失联子任务空闲超时后不并发重试，迟到日志也不能改写失败终态", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      let lateLog = (_text: string) => {};
      const orchestrator = createOrchestrator((spec) => {
        calls += 1;
        lateLog = spec.onLog;
        return new Promise(() => {});
      }, { subAgentIdleTimeoutMs: 40, cancelSettleTimeoutMs: 20 });
      const spawned = orchestrator.spawn({ name: "失联", task: "never resolves", maxAttempts: 3 });
      const waiting = orchestrator.waitForAgents([spawned.id]);
      await vi.advanceTimersByTimeAsync(200);
      const [node] = await waiting;
      expect(node?.status).toBe("error");
      expect(node?.error).toContain("清理未确认");
      expect(calls).toBe(1);
      lateLog("late result must not publish");
      expect(orchestrator.list()[0]?.log.some((line) => line.text === "late result must not publish")).toBe(false);
      expect(orchestrator.retry(spawned.id)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("无进展时按空闲超时取消，重试耗尽后标记失败", async () => {
    let calls = 0;
    const orchestrator = createOrchestrator(
      (spec) => {
        calls += 1;
        // 模型无进展，但收到取消会确认停止；清理确认后才可重试。
        return new Promise((resolve) => {
          spec.signal.addEventListener("abort", () => resolve({ ok: false, text: "", error: "cancelled" }), { once: true });
        });
      },
      { subAgentIdleTimeoutMs: 40 },
    );

    const spawned = orchestrator.spawn({
      name: "慢任务",
      task: "永远跑不完的任务",
      maxAttempts: 2,
    });

    const [node] = await orchestrator.waitForAgents([spawned.id]);
    expect(calls).toBe(2);
    expect(node?.status).toBe("error");
    expect(node?.error).toContain("超时");
    expect(node?.error).toContain("空闲");
    expect(node?.log.some((line) => line.text.includes("将重试"))).toBe(true);
  });

  it("空闲超时中断会触发子会话取消信号", async () => {
    const signals: AbortSignal[] = [];
    const orchestrator = createOrchestrator(
      (spec) => {
        signals.push(spec.signal);
        return new Promise(() => {});
      },
      { subAgentIdleTimeoutMs: 30, cancelSettleTimeoutMs: 20 },
    );

    const spawned = orchestrator.spawn({ name: "挂死任务", task: "x" });
    await orchestrator.waitForAgents([spawned.id]);

    expect(signals.length).toBeGreaterThanOrEqual(1);
    expect(signals[0]?.aborted).toBe(true);
  });

  it("持续 onProgress 保活，不被空闲超时误杀", async () => {
    let progress = 0;
    const orchestrator = createOrchestrator(
      async (spec) => {
        // 每 15ms 一次进展，总时长 ~180ms；空闲阈值 50ms
        for (let i = 0; i < 12; i += 1) {
          await new Promise((r) => setTimeout(r, 15));
          progress += 1;
          spec.onProgress();
        }
        return { ok: true, text: `done-${progress}` };
      },
      { subAgentIdleTimeoutMs: 50 },
    );

    const spawned = orchestrator.spawn({ name: "活跃任务", task: "持续推进" });
    const [node] = await orchestrator.waitForAgents([spawned.id]);
    expect(node?.status).toBe("done");
    expect(progress).toBe(12);
  });

  it("工具执行中暂停空闲计时，长工具不被误杀", async () => {
    const orchestrator = createOrchestrator(
      async (spec) => {
        spec.onToolRunning(true);
        // 模拟长命令：远超空闲阈值
        await new Promise((r) => setTimeout(r, 160));
        spec.onToolRunning(false);
        return { ok: true, text: "tool-finished" };
      },
      { subAgentIdleTimeoutMs: 40 },
    );

    const spawned = orchestrator.spawn({ name: "长工具", task: "跑长命令" });
    const [node] = await orchestrator.waitForAgents([spawned.id]);
    expect(node?.status).toBe("done");
    expect(node?.result).toContain("tool-finished");
  });

  it("等待用户回答时状态为 waiting_user 且空闲计时暂停", async () => {
    let release: ((answer: string) => void) | undefined;
    const orchestrator = createOrchestrator(
      async (spec) => {
        spec.onWaitingUser(true);
        const answer = await new Promise<string>((resolve) => {
          release = resolve;
        });
        spec.onWaitingUser(false);
        return { ok: true, text: `answered:${answer}` };
      },
      { subAgentIdleTimeoutMs: 40 },
    );

    const spawned = orchestrator.spawn({ name: "问询任务", task: "问用户" });
    // 等到进入 waiting_user
    await new Promise((r) => setTimeout(r, 20));
    expect(orchestrator.list()[0]?.status).toBe("waiting_user");
    expect(orchestrator.list()[0]?.waitingUser).toBe(true);

    // 超过空闲阈值仍不应被杀
    await new Promise((r) => setTimeout(r, 80));
    expect(orchestrator.list()[0]?.status).toBe("waiting_user");

    expect(release).toBeTypeOf("function");
    release?.("yes");
    const [node] = await orchestrator.waitForAgents([spawned.id]);
    expect(node?.status).toBe("done");
    expect(node?.result).toContain("answered:yes");
    expect(node?.waitingUser).toBe(false);
  });

  it("长时间运行不被墙钟上限杀掉：持续进展 + 等待用户后仍能完成", async () => {
    let release: ((answer: string) => void) | undefined;
    const orchestrator = createOrchestrator(
      async (spec) => {
        // 先持续进展远超空闲阈值，再等待用户回答；无墙钟上限下都不应被取消
        for (let i = 0; i < 8; i += 1) {
          await new Promise((r) => setTimeout(r, 30));
          spec.onProgress();
        }
        spec.onWaitingUser(true);
        const answer = await new Promise<string>((resolve) => {
          release = resolve;
        });
        spec.onWaitingUser(false);
        return { ok: true, text: `long-run:${answer}` };
      },
      { subAgentIdleTimeoutMs: 40 },
    );

    const spawned = orchestrator.spawn({ name: "长跑任务", task: "跑很久但不空闲" });
    // Wait for the transition rather than assuming eight real timers finish in
    // 280ms while other suites compete for the event loop.
    await vi.waitFor(() => expect(orchestrator.list()[0]?.status).toBe("waiting_user"));
    expect(orchestrator.list()[0]?.error).toBeUndefined();

    release?.("done");
    const [node] = await orchestrator.waitForAgents([spawned.id]);
    expect(node?.status).toBe("done");
    expect(node?.result).toContain("long-run:done");
  });
});

describe("MultiAgentOrchestrator 多问询并发", () => {
  it("团队模式首次派发必须先讨论，或解释跳过并取得用户选择", async () => {
    const decision = vi.fn(async () => "discuss" as const);
    const orchestrator = createOrchestrator(async () => ({ ok: true, text: "完成" }), {
      requireTeamDecision: true,
      requestTeamSkipDecision: decision,
    });
    const tool = orchestrator.buildTools().spawnAgent!;
    const options = { toolCallId: "team-1", messages: [] } as never;
    expect(() => orchestrator.spawn({ name: "前端", task: "开发" })).toThrow(/先讨论/);
    await expect(tool.execute!({ name: "前端", task: "开发" }, options))
      .resolves.toMatchObject({ started: false, reason: expect.stringContaining("skipDiscussionReason") });
    expect(decision).not.toHaveBeenCalled();
    expect(orchestrator.list()).toHaveLength(0);

    const forced = await tool.execute!({ name: "前端", task: "开发", skipDiscussionReason: "仅是单文件样式微调" }, options);
    expect(forced).toMatchObject({ started: false });
    expect(decision).toHaveBeenCalledWith("仅是单文件样式微调", "team-1");
    expect(orchestrator.list()).toHaveLength(0);
    await expect(tool.execute!({ name: "后端", task: "开发", skipDiscussionReason: "只是单文件小改动" }, options))
      .resolves.toMatchObject({ started: false });
    expect(decision).toHaveBeenCalledTimes(1);

    orchestrator.setDiscussionState("running");
    expect(() => orchestrator.spawn({ name: "分析", task: "先看代码", stage: "analysis" })).toThrow(/尚无可执行结论/);
    await expect(tool.execute!({ name: "分析", task: "先看代码" }, options))
      .resolves.toMatchObject({ started: false, reason: expect.stringContaining("尚无可执行结论") });
    orchestrator.setDiscussionState("completed");
    const afterDiscussion = await tool.execute!({ name: "前端", task: "开发" }, options) as { id: string };
    expect((await orchestrator.waitForAgents([afterDiscussion.id]))[0]?.status).toBe("done");
    orchestrator.beginUserTurn();
    expect(() => orchestrator.spawn({ name: "后端", task: "新一轮开发" })).toThrow(/先讨论/);
  });

  it("并发派发共用一张跳过问询；同意后两项继续，问询取消后可重试", async () => {
    let answer: ((choice: "direct" | "discuss") => void) | undefined;
    const request = vi.fn(() => new Promise<"direct" | "discuss">((resolve) => { answer = resolve; }));
    const orchestrator = createOrchestrator(async () => ({ ok: true, text: "完成" }), {
      requireTeamDecision: true,
      requestTeamSkipDecision: request,
    });
    const tool = orchestrator.buildTools().spawnAgent!;
    const options = { toolCallId: "team-2", messages: [] } as never;
    const first = tool.execute!({ name: "前端", task: "UI", skipDiscussionReason: "两个互不依赖的机械改动" }, options);
    const second = tool.execute!({ name: "后端", task: "API", skipDiscussionReason: "两个互不依赖的机械改动" }, options);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(orchestrator.list()).toHaveLength(0);
    answer?.("direct");
    const started = await Promise.all([first, second]) as Array<{ id: string }>;
    expect(started).toHaveLength(2);
    expect(orchestrator.list()).toHaveLength(2);
    await orchestrator.waitForAgents(started.map((item) => item.id));

    let reject: ((error: Error) => void) | undefined;
    const cancelledRequest = vi.fn(() => new Promise<"direct" | "discuss">((_, fail) => { reject = fail; }));
    const cancelled = createOrchestrator(async () => ({ ok: true, text: "完成" }), {
      requireTeamDecision: true,
      requestTeamSkipDecision: cancelledRequest,
    });
    const cancelledTool = cancelled.buildTools().spawnAgent!;
    const pending = cancelledTool.execute!({ name: "前端", task: "UI", skipDiscussionReason: "只是改一行界面文字" }, options);
    await vi.waitFor(() => expect(cancelledRequest).toHaveBeenCalledTimes(1));
    reject?.(new Error("会话已取消"));
    await expect(pending).rejects.toThrow("会话已取消");
    expect(cancelled.list()).toHaveLength(0);
    const retry = cancelledTool.execute!({ name: "前端", task: "UI", skipDiscussionReason: "只是改一行界面文字" }, options);
    await vi.waitFor(() => expect(cancelledRequest).toHaveBeenCalledTimes(2));
    reject?.(new Error("会话已取消"));
    await expect(retry).rejects.toThrow("会话已取消");
  });

  it("已发起团队讨论时，实施阶段等到有效结论才允许派发", async () => {
    const orchestrator = createOrchestrator(async () => ({ ok: true, text: "完成" }));
    orchestrator.setDiscussionState("running");
    expect(() => orchestrator.spawn({ name: "前端", task: "开发", stage: "development" })).toThrow(/仍在进行/);
    expect(() => orchestrator.spawn({ name: "前端", task: "开发" })).toThrow(/仍在进行/);
    orchestrator.setDiscussionState("failed");
    expect(() => orchestrator.spawn({ name: "后端", task: "开发", stage: "development" })).toThrow(/未得到有效结论/);
    orchestrator.setDiscussionState("awaiting_answers", ["接口字段如何命名？", "是否兼容旧数据？"]);
    expect(() => orchestrator.spawn({ name: "后端", task: "开发", stage: "development" })).toThrow(/2 个待确认问题/);
    orchestrator.answerDiscussionQuestion("接口字段如何命名？");
    expect(() => orchestrator.spawn({ name: "后端", task: "开发", stage: "development" })).toThrow(/1 个待确认问题/);
    orchestrator.answerDiscussionQuestion("无关问题");
    expect(() => orchestrator.spawn({ name: "后端", task: "开发", stage: "development" })).toThrow(/1 个待确认问题/);
    orchestrator.answerDiscussionQuestion("是否兼容旧数据？");
    expect(orchestrator.spawn({ name: "兼容调用", task: "开发" }).stage).toBe("development");
    expect(orchestrator.spawn({ name: "后端", task: "开发", stage: "development" }).stage).toBe("development");
    orchestrator.setDiscussionState("completed");
    const launched = orchestrator.spawn({ name: "前端", task: "开发", stage: "development" });
    expect((await orchestrator.waitForAgents([launched.id]))[0]?.status).toBe("done");
  });

  it("讨论问题可按原问题文本匹配；测试不能早于开发或跳过失败任务", async () => {
    const orchestrator = createOrchestrator(async (spec) =>
      spec.name === "失败开发" ? { ok: false, text: "", error: "失败" } : { ok: true, text: "完成" });
    orchestrator.setDiscussionState("awaiting_answers", ["是否兼容旧数据？"]);
    expect(orchestrator.answerDiscussionQuestion("  是否兼容旧数据?  ")).toEqual({ matched: true, pending: [] });
    expect(() => orchestrator.spawn({ name: "测试", task: "验证", stage: "testing" })).toThrow(/先派发开发/);
    const failed = orchestrator.spawn({ name: "失败开发", task: "开发", stage: "development" });
    await orchestrator.waitForAgents([failed.id]);
    expect(() => orchestrator.spawn({ name: "测试", task: "验证", stage: "testing" })).toThrow(/先修复/);
    const fix = orchestrator.spawn({ name: "修复", task: "修复开发失败", stage: "fix" });
    await orchestrator.waitForAgents([fix.id]);
    const tester = orchestrator.spawn({ name: "测试", task: "验证", stage: "testing" });
    expect((await orchestrator.waitForAgents([tester.id]))[0]?.status).toBe("done");
  });

  it("团队测试阶段自动等待所有开发与修复任务，轨迹保留阶段", async () => {
    const releases = new Map<string, () => void>();
    const started: string[] = [];
    const events: Array<{ type: string; agents?: Array<{ stage?: string }> }> = [];
    const orchestrator = createOrchestrator(async (spec) => {
      started.push(spec.name);
      if (spec.name === "测试") return { ok: true, text: "通过" };
      await new Promise<void>((resolve) => { releases.set(spec.name, resolve); });
      return { ok: true, text: "完成" };
    }, { emit: (event) => { if (event.type === "agent_tree") events.push(event); } });
    const frontend = orchestrator.spawn({ name: "前端", task: "开发 UI", stage: "development" });
    const backend = orchestrator.spawn({ name: "后端", task: "修复 API", stage: "fix" });
    const tester = orchestrator.spawn({ name: "测试", task: "回归", stage: "testing" });
    expect(tester.status).toBe("waiting_deps");
    expect(tester.dependsOn).toEqual([frontend.id, backend.id]);
    expect(started).not.toContain("测试");
    expect(events.some((event) => event.agents?.some((agent) => agent.stage === "testing"))).toBe(true);
    for (let attempt = 0; attempt < 30 && releases.size < 2; attempt++) await new Promise((resolve) => setTimeout(resolve, 1));
    releases.get("前端")?.();
    await orchestrator.waitForAgents([frontend.id]);
    expect(started).not.toContain("测试");
    releases.get("后端")?.();
    const result = await orchestrator.waitForAgents([tester.id]);
    expect(result[0]?.status).toBe("done");
    expect(started.at(-1)).toBe("测试");
  });

  it("两个子任务同时问询，分别回答后都能完成", async () => {
    type Resolver = (answer: string) => void;
    const resolvers = new Map<string, Resolver>();
    const asked: string[] = [];

    const orchestrator = createOrchestrator(
      async (spec) => {
        spec.onWaitingUser(true);
        asked.push(spec.agentId);
        const answer = await new Promise<string>((resolve) => {
          resolvers.set(spec.agentId, resolve);
        });
        spec.onWaitingUser(false);
        return { ok: true, text: `ok:${answer}` };
      },
      {
        concurrencyLimit: 2,
        subAgentIdleTimeoutMs: 10_000,
      },
    );

    const a = orchestrator.spawn({ name: "A", task: "问 A" });
    const b = orchestrator.spawn({ name: "B", task: "问 B" });

    // 等两个都进入 waiting_user
    for (let i = 0; i < 50; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      if (resolvers.size >= 2) {
        break;
      }
    }
    expect(resolvers.size).toBe(2);
    const mid = orchestrator.list();
    expect(mid.every((n) => n.status === "waiting_user")).toBe(true);

    // 先答 A，B 仍等待
    resolvers.get(a.id)?.("answer-A");
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      const nodes = orchestrator.list();
      if (nodes.find((n) => n.id === a.id)?.status === "done") {
        break;
      }
    }
    expect(orchestrator.list().find((n) => n.id === a.id)?.status).toBe("done");
    expect(orchestrator.list().find((n) => n.id === b.id)?.status).toBe("waiting_user");

    // 再答 B
    resolvers.get(b.id)?.("answer-B");
    const nodes = await orchestrator.waitForAgents([a.id, b.id]);
    expect(nodes.map((n) => n.status)).toEqual(["done", "done"]);
    expect(nodes[0]?.result).toContain("answer-A");
    expect(nodes[1]?.result).toContain("answer-B");
  });

  it("并发槽包含 waiting_user：等待回答时不再启动新任务", async () => {
    const started: string[] = [];
    const orchestrator = createOrchestrator(
      async (spec) => {
        started.push(spec.name);
        spec.onWaitingUser(true);
        await new Promise(() => {});
        return { ok: true, text: "x" };
      },
      {
        concurrencyLimit: 1,
        subAgentIdleTimeoutMs: 10_000,
      },
    );

    orchestrator.spawn({ name: "first", task: "1" });
    orchestrator.spawn({ name: "second", task: "2" });
    await new Promise((r) => setTimeout(r, 30));
    expect(started).toEqual(["first"]);
    expect(orchestrator.list().find((n) => n.name === "second")?.status).toBe("queued");
  });
});

describe("MultiAgentOrchestrator 依赖 / 重试 / 取消 / 工具", () => {
  it("依赖满足后入队执行；依赖失败则自身失败；未知依赖被忽略", async () => {
    const orchestrator = createOrchestrator(async (spec) =>
      spec.task === "会失败"
        ? { ok: false, text: "", error: "故意失败" }
        : { ok: true, text: "ok" },
    );

    const base = orchestrator.spawn({ name: "base", task: "基础任务" });
    const child = orchestrator.spawn({ name: "child", task: "依赖任务", dependsOn: [base.id, "ghost-id"] });
    expect(child.status).toBe("waiting_deps");
    // 不存在的依赖 id 直接被过滤，不会卡死
    expect(child.dependsOn).toEqual([base.id]);

    const nodes = await orchestrator.waitForAgents([base.id, child.id]);
    expect(nodes.map((n) => n.status)).toEqual(["done", "done"]);
    expect(nodes[1]?.log.some((line) => line.text.includes("依赖已满足"))).toBe(true);

    const failing = orchestrator.spawn({
      name: "failing",
      task: "会失败",
      maxAttempts: 1,
    });
    await orchestrator.waitForAgents([failing.id]);
    const after = orchestrator.spawn({ name: "after", task: "依赖失败任务", dependsOn: [failing.id] });
    const [failedChild] = await orchestrator.waitForAgents([after.id]);
    expect(failedChild?.status).toBe("error");
    expect(failedChild?.error).toContain("依赖的子任务失败");
  });

  it("失败按 maxAttempts 重试，耗尽后标记 error；runChild 抛异常同样收尾", async () => {
    let attempts = 0;
    const orchestrator = createOrchestrator(async () => {
      attempts += 1;
      return { ok: false, text: "", error: "子任务炸了" };
    });
    const spawned = orchestrator.spawn({ name: "retry", task: "x", maxAttempts: 2 });
    const [node] = await orchestrator.waitForAgents([spawned.id]);
    expect(attempts).toBe(2);
    expect(node?.status).toBe("error");
    expect(node?.error).toBe("子任务炸了");
    expect(node?.log.some((line) => line.text.includes("将重试"))).toBe(true);

    const throwing = createOrchestrator(async () => {
      throw new Error("runChild 崩了");
    });
    const crashed = throwing.spawn({ name: "crash", task: "x" });
    const [crashedNode] = await throwing.waitForAgents([crashed.id]);
    expect(crashedNode?.status).toBe("error");
    expect(crashedNode?.error).toBe("runChild 崩了");
  });

  it("父会话 signal 中止会级联取消子任务", async () => {
    const parent = new AbortController();
    const orchestrator = createOrchestrator(
      (spec) =>
        new Promise((_, reject) => {
          spec.signal.addEventListener("abort", () => reject(new Error("已取消")), { once: true });
        }),
      { getParentSignal: () => parent.signal },
    );

    const spawned = orchestrator.spawn({ name: "cancellable", task: "x", maxAttempts: 3 });
    await new Promise((r) => setTimeout(r, 10));
    parent.abort();
    const [node] = await orchestrator.waitForAgents([spawned.id]);
    expect(node?.status).toBe("cancelled");
    expect(node?.reason).toBe("cancelled");
  });

  it("onTranscript/onLog 写入节点并裁剪超长日志", async () => {
    const orchestrator = createOrchestrator(async (spec) => {
      for (let i = 0; i < 50; i += 1) {
        spec.onLog(`log-${i}`);
      }
      spec.onTranscript?.([{ kind: "text", text: "记录" }] as never);
      return { ok: true, text: "done" };
    });

    const spawned = orchestrator.spawn({ name: "logs", task: "x" });
    const [node] = await orchestrator.waitForAgents([spawned.id]);
    expect(node?.log.length).toBe(40);
    expect(node?.transcript).toEqual([{ kind: "text", text: "记录" }]);
    const snapshot = orchestrator.snapshot();
    expect(snapshot.agents[0]?.transcript).toEqual([{ kind: "text", text: "记录" }]);
  });

  it("busyResource 随资源锁占用变化", async () => {
    const lock = new ResourceLock();
    const orchestrator = createOrchestrator(
      async (spec) =>
        lock.run(spec.agentId, "write", async () => {
          await new Promise((r) => setTimeout(r, 40));
          return { ok: true, text: "written" };
        }),
      { resourceLock: lock },
    );

    const spawned = orchestrator.spawn({ name: "writer", task: "x" });
    await new Promise((r) => setTimeout(r, 15));
    expect(orchestrator.list()[0]?.busyResource).toBe("write");
    const [node] = await orchestrator.waitForAgents([spawned.id]);
    expect(node?.status).toBe("done");
    expect(orchestrator.list()[0]?.busyResource).toBeNull();
  });

  it("cancelAll 取消进行中任务；dispose 后不再调度新任务", async () => {
    const orchestrator = createOrchestrator(
      (spec) =>
        new Promise((_, reject) => {
          spec.signal.addEventListener("abort", () => reject(new Error("取消")), { once: true });
        }),
      { subAgentIdleTimeoutMs: 10_000 },
    );

    const running = orchestrator.spawn({ name: "r", task: "x", maxAttempts: 3 });
    await new Promise((r) => setTimeout(r, 10));
    await orchestrator.cancelAll();
    const [cancelled] = await orchestrator.waitForAgents([running.id]);
    expect(cancelled?.status).toBe("cancelled");
    expect(cancelled?.error).toBe("主会话已取消");

    orchestrator.dispose();
    const late = orchestrator.spawn({ name: "late", task: "x" });
    await new Promise((r) => setTimeout(r, 20));
    expect(orchestrator.list().find((n) => n.id === late.id)?.status).toBe("queued");
  });

  it("buildTools：spawnAgent / listAgents / waitForAgents / collectAgentResults", async () => {
    const orchestrator = createOrchestrator(async () => ({ ok: true, text: "结果文本" }));
    const tools = orchestrator.buildTools();
    const options = { toolCallId: "tc", messages: [] } as never;

    const spawned = (await tools.spawnAgent!.execute!(
      { name: "t1", task: "任务一", maxAttempts: 2 },
      options,
    )) as { id: string; status: string };
    // spawn 返回快照时 runOne 可能已把状态推进到 running
    expect(["queued", "running"]).toContain(spawned.status);

    const listed = (await tools.listAgents!.execute!({}, options)) as Array<{
      id: string;
      hasResult: boolean;
    }>;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(spawned.id);
    expect(typeof listed[0]?.hasResult).toBe("boolean");

    const waited = (await tools.waitForAgents!.execute!({ ids: [spawned.id] }, options)) as Array<{
      status: string;
      result: string;
    }>;
    expect(waited[0]?.status).toBe("done");
    expect(waited[0]?.result).toContain("结果文本");

    const collected = (await tools.collectAgentResults!.execute!(
      { ids: [spawned.id] },
      options,
    )) as Array<{ result: string; task: string }>;
    expect(collected[0]?.task).toBe("任务一");
    expect(collected[0]?.result).toContain("结果文本");

    const all = (await tools.collectAgentResults!.execute!({}, options)) as unknown[];
    expect(all).toHaveLength(1);
    const none = (await tools.waitForAgents!.execute!({}, options)) as unknown[];
    expect(none).toHaveLength(1);
  });
});

describe("MultiAgentOrchestrator 手动重试与结果保留", () => {
  it("失败的子任务手动重试后重新排队执行，尝试次数重置", async () => {
    let calls = 0;
    const orchestrator = createOrchestrator(async () => {
      calls += 1;
      if (calls === 1) {
        return { ok: false, text: "", error: "第一次失败" };
      }
      return { ok: true, text: "重试成功" };
    });

    const spawned = orchestrator.spawn({ name: "易失败任务", task: "跑一次", maxAttempts: 1 });
    const [failed] = await orchestrator.waitForAgents([spawned.id]);
    expect(failed?.status).toBe("error");
    expect(failed?.attempts).toBe(1);

    expect(orchestrator.retry(spawned.id)).toBe(true);
    const [retried] = await orchestrator.waitForAgents([spawned.id]);
    expect(retried?.status).toBe("done");
    expect(retried?.result).toBe("重试成功");
    // 重试预算重新计算（重新从第 1 次开始）
    expect(retried?.attempts).toBe(1);
    expect(retried?.error).toBeUndefined();
    expect(retried?.log.some((line) => line.text.includes("手动重试"))).toBe(true);
    expect(calls).toBe(2);
  });

  it("已取消的子任务可手动重试", async () => {
    let calls = 0;
    const orchestrator = createOrchestrator(
      (spec) =>
        new Promise((resolve) => {
          calls += 1;
          if (calls > 1) {
            resolve({ ok: true, text: "恢复执行" });
            return;
          }
          spec.signal.addEventListener(
            "abort",
            () => resolve({ ok: false, text: "", error: "cancelled" }),
            { once: true },
          );
        }),
    );

    const spawned = orchestrator.spawn({ name: "可取消任务", task: "x", maxAttempts: 1 });
    await new Promise((r) => setTimeout(r, 10));
    orchestrator.cancelAll();
    const [cancelled] = await orchestrator.waitForAgents([spawned.id]);
    expect(cancelled?.status).toBe("cancelled");

    // 取消后旧 attempt 仍在收尾：必须等它确认停止才允许重试
    expect(await retryWhenSettled(orchestrator, spawned.id)).toBe(true);
    const [retried] = await orchestrator.waitForAgents([spawned.id]);
    expect(retried?.status).toBe("done");
    expect(retried?.result).toBe("恢复执行");
  });

  it("完成/进行中的子任务与不存在的 id 拒绝重试", async () => {
    const orchestrator = createOrchestrator(async () => ({ ok: true, text: "ok" }));
    const spawned = orchestrator.spawn({ name: "成功任务", task: "x" });
    await orchestrator.waitForAgents([spawned.id]);
    expect(orchestrator.retry(spawned.id)).toBe(false);
    expect(orchestrator.retry("missing-id")).toBe(false);
  });

  it("依赖的子任务仍失败时拒绝重试（先重试依赖）", async () => {
    const orchestrator = createOrchestrator(async () => ({
      ok: false,
      text: "",
      error: "依赖源失败",
    }));
    const first = orchestrator.spawn({ name: "A", task: "a", maxAttempts: 1 });
    const second = orchestrator.spawn({
      name: "B",
      task: "b",
      dependsOn: [first.id],
      maxAttempts: 1,
    });
    await orchestrator.waitForAgents([first.id, second.id]);
    expect(orchestrator.list().find((item) => item.id === second.id)?.error).toBe(
      "依赖的子任务失败，未执行",
    );
    expect(orchestrator.retry(second.id)).toBe(false);
    expect(orchestrator.retry(first.id)).toBe(true);
  });

  it("终态结果完整保留，不再截断到 2000 字符", async () => {
    const long = "报告内容 ".repeat(1_000); // 约 5K 字符
    const orchestrator = createOrchestrator(async () => ({ ok: true, text: long }));
    const spawned = orchestrator.spawn({ name: "长报告", task: "x" });
    const [node] = await orchestrator.waitForAgents([spawned.id]);
    expect(node?.result).toBe(long);
  });
});

describe("MultiAgentOrchestrator 专家派发", () => {
  const experts: ExpertProfile[] = [
    {
      id: "tpl-frontend",
      name: "前端专家",
      scope: "页面实现",
      instructions: "复用既有组件。",
      model: { providerId: "p1", modelId: "expert-model" },
      enabled: true,
    },
    {
      id: "tpl-off",
      name: "停用专家",
      scope: "停用",
      instructions: "x",
      model: null,
      enabled: false,
    },
  ];

  function spawnTool(orchestrator: MultiAgentOrchestrator) {
    const tool = orchestrator.buildTools().spawnAgent as unknown as {
      execute: (input: Record<string, unknown>, options: unknown) => Promise<unknown>;
    };
    return tool.execute;
  }

  it("按 id 或名称解析专家：写入节点快照并把完整 profile 透传 runChild", async () => {
    let received: ExpertProfile | undefined;
    const orchestrator = createOrchestrator(
      async (spec) => {
        received = spec.expert;
        return { ok: true, text: "ok" };
      },
      { experts: () => experts },
    );
    const execute = spawnTool(orchestrator);

    const byId = await execute(
      { name: "前端任务", task: "实现页面", expert: "tpl-frontend" },
      { toolCallId: "call-1", messages: [] },
    );
    expect(byId).toMatchObject({ expert: { id: "tpl-frontend", name: "前端专家" } });

    const byName = await execute(
      { name: "前端任务2", task: "实现另一个页面", expert: "前端专家" },
      { toolCallId: "call-2", messages: [] },
    );
    expect(byName).toMatchObject({ expert: { id: "tpl-frontend", name: "前端专家" } });

    await orchestrator.waitForAgents(orchestrator.list().map((node) => node.id));
    expect(received?.id).toBe("tpl-frontend");
    // 专家指定模型记入节点快照
    expect(orchestrator.list()[0]?.expert).toEqual({
      id: "tpl-frontend",
      name: "前端专家",
      model: "expert-model",
    });
  });

  it("专家模型跨供应商也记入节点展示（是否实际生效由派发层决定）", async () => {
    const crossExpert: ExpertProfile = {
      id: "tpl-cross",
      name: "跨供应商专家",
      scope: "任意",
      instructions: "x",
      model: { providerId: "other-p", modelId: "cross-model" },
      enabled: true,
    };
    const orchestrator = createOrchestrator(async () => ({ ok: true, text: "ok" }), {
      experts: () => [crossExpert],
    });
    const execute = spawnTool(orchestrator);
    await execute({ name: "跨供应商任务", task: "y", expert: "tpl-cross" }, { toolCallId: "c", messages: [] });
    await orchestrator.waitForAgents(orchestrator.list().map((node) => node.id));
    expect(orchestrator.list()[0]?.expert).toEqual({
      id: "tpl-cross",
      name: "跨供应商专家",
      model: "cross-model",
    });
  });

  it("专家不存在或已停用时返回明确错误且不派发", async () => {
    const orchestrator = createOrchestrator(async () => ({ ok: true, text: "ok" }), {
      experts: () => experts,
    });
    const execute = spawnTool(orchestrator);

    await expect(
      execute({ name: "x", task: "y", expert: "missing" }, { toolCallId: "c", messages: [] }),
    ).resolves.toBe("expert unavailable: missing");
    await expect(
      execute({ name: "x", task: "y", expert: "tpl-off" }, { toolCallId: "c", messages: [] }),
    ).resolves.toBe("expert unavailable: tpl-off");
    expect(orchestrator.list()).toHaveLength(0);
  });

  it("未选专家时保持通用子 Agent，节点不带 expert", async () => {
    const orchestrator = createOrchestrator(async () => ({ ok: true, text: "ok" }), {
      experts: () => experts,
    });
    const execute = spawnTool(orchestrator);
    await execute({ name: "通用任务", task: "y" }, { toolCallId: "c", messages: [] });
    expect(orchestrator.list()[0]?.expert).toBeUndefined();
  });
});

type RunChildSpec = Parameters<
  ConstructorParameters<typeof MultiAgentOrchestrator>[0]["runChild"]
>[0];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("MultiAgentOrchestrator 单个子任务取消", () => {
  it("已请求取消后子任务即使返回成功也不得改成done或报取消失败", async () => {
    const orchestrator = createOrchestrator((spec) => new Promise((resolve) => {
      spec.signal.addEventListener("abort", () => resolve({ ok: true, text: "迟到的成功" }), { once: true });
    }), { subAgentIdleTimeoutMs: 10000 });
    const node = orchestrator.spawn({ name: "取消竞争", task: "等待" });
    await sleep(1);
    expect(await orchestrator.cancelAgent(node.id)).toMatchObject({ ok: true, status: "cancelled" });
    expect(orchestrator.list()[0]?.status).toBe("cancelled");
    expect(orchestrator.list()[0]?.result).toBeUndefined();
  });
  it("取消 running 的 A 不影响 B；重复取消幂等", async () => {
    const orchestrator = createOrchestrator(
      (spec) =>
        new Promise((resolve) => {
          if (spec.task === "hang") {
            spec.signal.addEventListener(
              "abort",
              () => resolve({ ok: false, text: "", error: "cancelled" }),
              { once: true },
            );
            return;
          }
          setTimeout(() => resolve({ ok: true, text: `${spec.name}-done` }), 30);
        }),
      { subAgentIdleTimeoutMs: 10_000, cancelSettleTimeoutMs: 1000 },
    );

    const a = orchestrator.spawn({ name: "A", task: "hang", maxAttempts: 3 });
    const b = orchestrator.spawn({ name: "B", task: "short", maxAttempts: 3 });
    await sleep(10);
    expect(orchestrator.list().map((node) => node.status)).toEqual(["running", "running"]);

    expect(await orchestrator.cancelAgent(a.id)).toMatchObject({ ok: true, status: "cancelled" });
    // 重复取消幂等
    expect(await orchestrator.cancelAgent(a.id)).toMatchObject({ ok: true, status: "cancelled" });

    const [nodeB] = await orchestrator.waitForAgents([b.id]);
    expect(nodeB?.status).toBe("done");
    expect(nodeB?.result).toContain("B-done");
    // 被取消的 A 不被自动重试
    expect(orchestrator.list().find((node) => node.id === a.id)?.attempts).toBe(1);
  });

  it("取消 queued 子任务：不启动、不占并发槽", async () => {
    const calls: string[] = [];
    const orchestrator = createOrchestrator(
      (spec) =>
        new Promise((resolve) => {
          calls.push(spec.name);
          spec.signal.addEventListener(
            "abort",
            () => resolve({ ok: false, text: "", error: "cancelled" }),
            { once: true },
          );
        }),
      { concurrencyLimit: 1, subAgentIdleTimeoutMs: 10_000 },
    );

    const running = orchestrator.spawn({ name: "A", task: "hold" });
    await sleep(10);
    const queued = orchestrator.spawn({ name: "B", task: "queued-hold" });
    expect(orchestrator.list().find((node) => node.id === queued.id)?.status).toBe("queued");

    expect(await orchestrator.cancelAgent(queued.id)).toMatchObject({
      ok: true,
      status: "cancelled",
    });
    await sleep(20);
    // 被取消的 queued 任务从未启动
    expect(calls).toEqual(["A"]);
    expect(orchestrator.list().find((node) => node.id === queued.id)?.status).toBe("cancelled");

    expect(await orchestrator.cancelAgent(running.id)).toMatchObject({ ok: true });
  });

  it("清理未确认时如实回报失败并禁止重试", async () => {
    const orchestrator = createOrchestrator(() => new Promise(() => {}), {
      subAgentIdleTimeoutMs: 10_000,
      cancelSettleTimeoutMs: 40,
    });
    const spawned = orchestrator.spawn({ name: "stubborn", task: "x", maxAttempts: 3 });
    await sleep(10);

    const result = await orchestrator.cancelAgent(spawned.id);
    expect(result.ok).toBe(false);
    expect(result.status).toBe("error");
    expect(result.error).toContain("未在 40ms 内停止");
    // 不假报已停止，也不允许重试（旧 attempt 仍在跑）
    expect(orchestrator.list()[0]?.status).toBe("error");
    expect(orchestrator.retry(spawned.id)).toBe(false);
  });

  it("取消忽略 abort 的子任务后，主 Agent 的等待在清理宽限后结束", async () => {
    vi.useFakeTimers();
    try {
      const orchestrator = createOrchestrator(() => new Promise(() => {}), {
        subAgentIdleTimeoutMs: 1000, cancelSettleTimeoutMs: 40,
      });
      const spawned = orchestrator.spawn({ name: "失联任务", task: "never settles" });
      await vi.advanceTimersByTimeAsync(0);
      let settled = false;
      const waiting = orchestrator.waitForAgents([spawned.id]).then((nodes) => {
        settled = true;
        return nodes;
      });
      const cancelling = orchestrator.cancelAgent(spawned.id);
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(true);
      expect((await waiting)[0]).toMatchObject({ status: "error", waitingUser: false });
      expect(await cancelling).toMatchObject({ ok: false, status: "error" });
      expect(orchestrator.retry(spawned.id)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancelAll 等待取消确认，失联子任务宽限到期后以清理失败收尾", async () => {
    vi.useFakeTimers();
    try {
      const orchestrator = createOrchestrator(() => new Promise(() => {}), {
        subAgentIdleTimeoutMs: 1000, cancelSettleTimeoutMs: 40,
      });
      const spawned = orchestrator.spawn({ name: "失联任务", task: "never settles" });
      await vi.advanceTimersByTimeAsync(0);
      let settled = false;
      const cancelling = orchestrator.cancelAll("父运行失败").then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(20);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(40);
      await cancelling;
      expect(orchestrator.list()[0]).toMatchObject({ status: "error", waitingUser: false });
      expect(orchestrator.list()[0]?.error).toContain("清理未确认");
      expect(orchestrator.retry(spawned.id)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("取消后可重试，但必须等旧 attempt 确认停止", async () => {
    let calls = 0;
    const orchestrator = createOrchestrator(
      (spec) => {
        calls += 1;
        if (calls > 1) {
          return Promise.resolve({ ok: true, text: "retried" });
        }
        return new Promise((resolve) => {
          spec.signal.addEventListener(
            "abort",
            () => resolve({ ok: false, text: "", error: "cancelled" }),
            { once: true },
          );
        });
      },
      { subAgentIdleTimeoutMs: 10_000 },
    );

    const spawned = orchestrator.spawn({ name: "A", task: "x" });
    await sleep(10);
    expect(await orchestrator.cancelAgent(spawned.id)).toMatchObject({ ok: true });
    expect(await retryWhenSettled(orchestrator, spawned.id)).toBe(true);
    const [node] = await orchestrator.waitForAgents([spawned.id]);
    expect(node?.status).toBe("done");
    expect(node?.result).toBe("retried");
  });

  it("旧 attempt 的迟到回调不改写新尝试状态", async () => {
    const specs: RunChildSpec[] = [];
    const orchestrator = createOrchestrator(
      async (spec) => {
        specs.push(spec);
        if (specs.length === 1) {
          return { ok: false, text: "", error: "第一次失败" };
        }
        await sleep(40);
        return { ok: true, text: "第二次成功" };
      },
      { subAgentIdleTimeoutMs: 10_000 },
    );

    const spawned = orchestrator.spawn({ name: "retry", task: "x", maxAttempts: 2 });
    const deadline = Date.now() + 2000;
    while (specs.length < 2 && Date.now() < deadline) {
      await sleep(5);
    }
    expect(specs).toHaveLength(2);

    // 旧 attempt 迟到的日志 / 时间线 / waiting_user 都不该影响新 attempt
    specs[0]!.onLog("迟到的旧日志");
    specs[0]!.onTranscript?.([{ id: "old", t: 0, kind: "text", text: "旧时间线" }]);
    specs[0]!.onWaitingUser(true);

    expect(orchestrator.list()[0]?.status).toBe("running");
    const [node] = await orchestrator.waitForAgents([spawned.id]);
    expect(node?.status).toBe("done");
    expect(node?.result).toBe("第二次成功");
    expect(node?.log.some((line) => line.text.includes("迟到的旧日志"))).toBe(false);
    expect(node?.transcript?.some((entry) => entry.text === "旧时间线") ?? false).toBe(false);
    expect(node?.waitingUser).toBe(false);
  });

  it("waitForAgents 的 signal 只打断等待，不取消子任务", async () => {
    let cancelled = false;
    const orchestrator = createOrchestrator(
      (spec) =>
        new Promise((resolve) => {
          spec.signal.addEventListener(
            "abort",
            () => {
              cancelled = true;
              resolve({ ok: false, text: "", error: "cancelled" });
            },
            { once: true },
          );
        }),
      { subAgentIdleTimeoutMs: 10_000 },
    );

    const spawned = orchestrator.spawn({ name: "A", task: "x" });
    await sleep(10);

    const controller = new AbortController();
    const waiting = orchestrator.waitForAgents([spawned.id], controller.signal);
    await sleep(5);
    controller.abort();
    const nodes = await waiting;
    expect(nodes[0]?.status).toBe("running");
    expect(cancelled).toBe(false);
    expect(orchestrator.list()[0]?.status).toBe("running");

    expect(await orchestrator.cancelAgent(spawned.id)).toMatchObject({ ok: true });
  });

  it("取消已结束的子任务被拒绝并给出原因；未知 id 返回 unknown", async () => {
    const orchestrator = createOrchestrator(async () => ({ ok: true, text: "ok" }));
    const spawned = orchestrator.spawn({ name: "A", task: "x" });
    await orchestrator.waitForAgents([spawned.id]);

    const result = await orchestrator.cancelAgent(spawned.id);
    expect(result.ok).toBe(false);
    expect(result.status).toBe("done");
    expect(result.error).toContain("无法取消");
    expect(await orchestrator.cancelAgent("missing-id")).toMatchObject({
      ok: false,
      status: "unknown",
    });
  });
});
