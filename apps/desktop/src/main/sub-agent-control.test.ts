import { describe, expect, it, vi } from "vitest";

import type { SubAgentStatus } from "@vela/shared";

import {
  assertRetryAllowed,
  cancelSubAgent,
  isCancelPending,
  type SubAgentControlSession,
} from "./sub-agent-control";

/** 假会话：一棵可改状态的会话树 + 可选的 cancelSubAgent 实现 */
function sessionOf(
  nodes: Array<{ id: string; parentId: string | null; status: SubAgentStatus }>,
  cancelSubAgent?: (agentId: string) => Promise<unknown> | unknown,
): SubAgentControlSession & { setStatus(id: string, status: SubAgentStatus): void } {
  return {
    agentTree: { agents: nodes },
    ...(cancelSubAgent ? { cancelSubAgent } : {}),
    setStatus(id, status) {
      const node = nodes.find((item) => item.id === id);
      if (node) {
        node.status = status;
      }
    },
  };
}

describe("cancelSubAgent", () => {
  it("主节点不可从这里取消：按未找到拒绝", async () => {
    const session = sessionOf([{ id: "main", parentId: null, status: "running" }]);
    expect(await cancelSubAgent(session, "s-main", "main")).toEqual({
      ok: false,
      code: "agent_not_found",
      error: "子 Agent 不存在于该会话",
    });
  });

  it("其它会话的 agentId 查不到：不误伤别的会话", async () => {
    const session = sessionOf([{ id: "sub-x", parentId: "main", status: "running" }]);
    expect((await cancelSubAgent(session, "s-other", "sub-y")).code).toBe("agent_not_found");
  });

  it("非法 agentId 返回结构化原因码", async () => {
    const session = sessionOf([{ id: "sub-1", parentId: "main", status: "running" }]);
    for (const bad of [undefined, null, 42, "   "]) {
      expect(await cancelSubAgent(session, "s1", bad)).toMatchObject({
        ok: false,
        code: "invalid_agent_id",
      });
    }
  });

  it("运行中的子 Agent：调用 agent-core 取消能力并成功", async () => {
    const cancel = vi.fn(async () => true);
    const session = sessionOf([{ id: "sub-1", parentId: "main", status: "running" }], cancel);
    expect(await cancelSubAgent(session, "s-cancel-ok", "sub-1")).toEqual({ ok: true });
    expect(cancel).toHaveBeenCalledWith("sub-1");
  });

  it("取消失败：如实回传错误，不假报成功，并拦住重试", async () => {
    const session = sessionOf(
      [{ id: "sub-2", parentId: "main", status: "running" }],
      async () => ({ ok: false, error: "进程组未退出" }),
    );
    const result = await cancelSubAgent(session, "s-cancel-fail", "sub-2");
    expect(result).toEqual({ ok: false, code: "cleanup_failed", error: "进程组未退出" });
    // 旧 attempt 还没停 → 重试被拒，原因可辨认
    expect(assertRetryAllowed(session, "s-cancel-fail", "sub-2")).toMatchObject({
      ok: false,
      code: "cancel_in_progress",
    });
    // 节点真正停下来之后，重试闸门自动放开
    session.setStatus("sub-2", "cancelled");
    expect(assertRetryAllowed(session, "s-cancel-fail", "sub-2")).toEqual({ ok: true });
  });

  it("重复取消幂等：取消中 / 已终态都返回成功且不重复下发", async () => {
    const cancel = vi.fn(async () => true);
    const session = sessionOf([{ id: "sub-3", parentId: "main", status: "running" }], cancel);
    expect(await cancelSubAgent(session, "s-idem", "sub-3")).toEqual({ ok: true });
    const again = await cancelSubAgent(session, "s-idem", "sub-3");
    expect(again).toEqual({ ok: true });
    expect(cancel).toHaveBeenCalledTimes(1);
    // 手动把节点推到终态：再点也还是成功，不报错
    session.setStatus("sub-3", "cancelled");
    expect(await cancelSubAgent(session, "s-idem", "sub-3")).toEqual({ ok: true });
  });

  it("会话版本不支持取消：给明确原因，不假装已停止", async () => {
    const session = sessionOf([{ id: "sub-4", parentId: "main", status: "running" }]);
    expect(await cancelSubAgent(session, "s-nosupport", "sub-4")).toMatchObject({
      ok: false,
      code: "cleanup_failed",
    });
  });

  it("agent-core 抛错：错误原文透出", async () => {
    const session = sessionOf(
      [{ id: "sub-5", parentId: "main", status: "running" }],
      async () => {
        throw new Error("orchestrator disposed");
      },
    );
    expect(await cancelSubAgent(session, "s-throw", "sub-5")).toEqual({
      ok: false,
      code: "cleanup_failed",
      error: "orchestrator disposed",
    });
  });
});

describe("真实 spawn() 产出的子节点（parentId 为 null）", () => {
  // agent-core MultiAgentOrchestrator.spawn() 的形状：id="sub-<ts>-<rand>"，parentId=null
  const spawned = (): { id: string; parentId: null; status: SubAgentStatus } => ({
    id: "sub-m3k2-abc123",
    parentId: null,
    status: "running",
  });

  it("parentId=null 的子节点能取消，并调到 agent-core 的取消能力", async () => {
    const cancel = vi.fn(async () => true);
    const session = sessionOf([spawned()], cancel);
    expect(await cancelSubAgent(session, "s-spawn-real", "sub-m3k2-abc123")).toEqual({ ok: true });
    expect(cancel).toHaveBeenCalledWith("sub-m3k2-abc123");
  });

  it("parentId=null 的子节点重试前置放行（不再报 agent_not_found）", () => {
    const session = sessionOf([spawned()]);
    expect(assertRetryAllowed(session, "s-spawn-real-retry", "sub-m3k2-abc123")).toEqual({
      ok: true,
    });
  });

  it("排队中的子节点同样可取消", async () => {
    const cancel = vi.fn(async () => true);
    const session = sessionOf([{ id: "sub-q", parentId: null, status: "queued" }], cancel);
    expect(await cancelSubAgent(session, "s-spawn-queued", "sub-q")).toEqual({ ok: true });
    expect(cancel).toHaveBeenCalledWith("sub-q");
  });

  it("取消中的子节点仍拦住重试，停下来后放行", async () => {
    const session = sessionOf(
      [{ id: "sub-p", parentId: null, status: "running" }],
      async () => ({ ok: false, error: "进程组未退出" }),
    );
    expect(await cancelSubAgent(session, "s-spawn-pending", "sub-p")).toMatchObject({
      code: "cleanup_failed",
    });
    expect(assertRetryAllowed(session, "s-spawn-pending", "sub-p")).toMatchObject({
      code: "cancel_in_progress",
    });
    session.setStatus("sub-p", "cancelled");
    expect(assertRetryAllowed(session, "s-spawn-pending", "sub-p")).toEqual({ ok: true });
  });
});

describe("主节点守护（按身份排除，不看 parentId）", () => {
  it.each([
    ["id 等于 sessionId", "s-guard", "s-guard"],
    ["id = main", "s-guard", "main"],
    ["id = main:<sessionId>（渲染层自造根节点）", "s-guard", "main:s-guard"],
  ])("%s：取消与重试都按未找到拒绝", async (_label, sessionId, nodeId) => {
    const cancel = vi.fn(async () => true);
    const session = sessionOf([{ id: nodeId, parentId: null, status: "running" }], cancel);
    expect(await cancelSubAgent(session, sessionId, nodeId)).toEqual({
      ok: false,
      code: "agent_not_found",
      error: "子 Agent 不存在于该会话",
    });
    expect(assertRetryAllowed(session, sessionId, nodeId)).toMatchObject({
      ok: false,
      code: "agent_not_found",
    });
    expect(isCancelPending(session, sessionId, nodeId)).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  });
});

describe("assertRetryAllowed", () => {
  it("未取消过的节点直接放行（可重试性仍由 agent-core 判定）", () => {
    const session = sessionOf([{ id: "sub-6", parentId: "main", status: "error" }]);
    expect(assertRetryAllowed(session, "s-retry-ok", "sub-6")).toEqual({ ok: true });
    expect(isCancelPending(session, "s-retry-ok", "sub-6")).toBe(false);
  });

  it("非法 id / 不存在的节点各给原因码", () => {
    const session = sessionOf([{ id: "sub-7", parentId: "main", status: "error" }]);
    expect(assertRetryAllowed(session, "s-retry-bad", "")).toMatchObject({
      code: "invalid_agent_id",
    });
    expect(assertRetryAllowed(session, "s-retry-bad", "sub-missing")).toMatchObject({
      code: "agent_not_found",
    });
  });
});
