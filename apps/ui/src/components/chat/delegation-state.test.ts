import { describe, expect, it } from "vitest";

import {
  delegateStatusKey,
  fanoutMood,
  lineOver,
  lineStateOf,
  nodeOf,
} from "@/components/chat/delegation-state";

import type { ToolPart } from "@/components/chat/tool-part";
import type { AgentNode } from "@/stores/agents";

function part(output: Record<string, unknown> | undefined, state: ToolPart["state"] = "ok"): ToolPart {
  return { type: "tool", toolCallId: "spawn-1", toolName: "spawnAgent", state, output };
}

function node(status: AgentNode["status"]): AgentNode {
  return {
    id: "a1",
    sessionId: "s1",
    parentId: null,
    name: "前端专家",
    task: "对齐消息列表视觉",
    status,
    dependsOn: [],
    attempts: 1,
    maxAttempts: 1,
    log: [],
  };
}

describe("delegation-state 状态映射", () => {
  it("映射子 Agent 全部状态到卡片文案与连线状态", () => {
    expect(delegateStatusKey(part({ id: "a1" }), node("queued"))).toBe("queued");
    expect(delegateStatusKey(part({ id: "a1" }), node("waiting_deps"))).toBe("waitingDeps");
    expect(delegateStatusKey(part({ id: "a1" }), node("waiting_user"))).toBe("waitingUser");
    expect(delegateStatusKey(part({ id: "a1" }), node("running"))).toBe("running");
    expect(delegateStatusKey(part({ id: "a1" }), node("done"))).toBe("done");
    expect(delegateStatusKey(part({ id: "a1" }), node("error"))).toBe("error");
    expect(delegateStatusKey(part({ id: "a1" }), node("cancelled"))).toBe("cancelled");

    expect(lineStateOf("queued")).toBe("queued");
    expect(lineStateOf("waitingDeps")).toBe("queued");
    expect(lineStateOf("waitingUser")).toBe("awaiting");
    expect(lineStateOf("spawning")).toBe("running");
    expect(lineStateOf("running")).toBe("running");
    expect(lineStateOf("done")).toBe("completed");
    expect(lineStateOf("error")).toBe("failed");
    expect(lineStateOf("cancelled")).toBe("cancelled");
    // 没有结论时只当「已派发、未完成」，不冒充完成
    expect(lineStateOf("")).toBe("queued");
  });

  it("没有实时节点时退回工具段自身状态，不把工具返回当成专家完成", () => {
    expect(delegateStatusKey(part(undefined, "input-streaming"), null)).toBe("spawning");
    expect(delegateStatusKey(part(undefined, "running"), null)).toBe("running");
    expect(delegateStatusKey(part(undefined, "error"), null)).toBe("error");
    expect(delegateStatusKey(part(undefined, "denied"), null)).toBe("error");
    expect(delegateStatusKey(part(undefined, "cancelled"), null)).toBe("cancelled");
    expect(delegateStatusKey(part(undefined, "interrupted"), null)).toBe("cancelled");
    // 工具已返回但结果里带派发时状态：照实取
    expect(delegateStatusKey(part({ id: "a1", status: "waiting_user" }), null)).toBe("waitingUser");
    // 工具 ok 但没有状态：不给结论
    expect(delegateStatusKey(part({ id: "a1" }), null)).toBe("");
  });

  it("按 output.id 找实时节点", () => {
    const target = node("running");
    expect(nodeOf(part({ id: "a1" }), [target])).toBe(target);
    expect(nodeOf(part({ id: "a2" }), [target])).toBeNull();
    expect(nodeOf(part(undefined), [target])).toBeNull();
  });

  it("主会话情绪：等待回答 > 仍在跑 > 失败 > 全部完成", () => {
    expect(fanoutMood(["completed", "awaiting"])).toBe("awaiting");
    expect(fanoutMood(["completed", "running"])).toBe("running");
    expect(fanoutMood(["queued", "completed"])).toBe("running");
    expect(fanoutMood(["completed", "failed"])).toBe("failed");
    expect(fanoutMood(["completed", "cancelled"])).toBe("completed");
  });

  it("终态判定：完成/失败/取消都算结束", () => {
    expect(lineOver("completed")).toBe(true);
    expect(lineOver("failed")).toBe(true);
    expect(lineOver("cancelled")).toBe(true);
    expect(lineOver("running")).toBe(false);
    expect(lineOver("awaiting")).toBe(false);
    expect(lineOver("queued")).toBe(false);
  });
});
