import { describe, expect, it } from "vitest";

import {
  delegateStatusKey,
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
  it("映射子 Agent 全部状态到摘要文案", () => {
    expect(delegateStatusKey(part({ id: "a1" }), node("queued"))).toBe("queued");
    expect(delegateStatusKey(part({ id: "a1" }), node("waiting_deps"))).toBe("waitingDeps");
    expect(delegateStatusKey(part({ id: "a1" }), node("waiting_user"))).toBe("waitingUser");
    expect(delegateStatusKey(part({ id: "a1" }), node("running"))).toBe("running");
    expect(delegateStatusKey(part({ id: "a1" }), node("done"))).toBe("done");
    expect(delegateStatusKey(part({ id: "a1" }), node("error"))).toBe("error");
    expect(delegateStatusKey(part({ id: "a1" }), node("cancelled"))).toBe("cancelled");
  });

  it("没有实时节点时退回工具段自身状态，不把工具返回当成专家完成", () => {
    expect(delegateStatusKey(part(undefined, "input-streaming"), null)).toBe("spawning");
    expect(delegateStatusKey(part(undefined, "running"), null)).toBe("spawning");
    expect(delegateStatusKey(part(undefined, "awaiting-approval"), null)).toBe("approval");
    expect(delegateStatusKey(part({ started: false }), null)).toBe("blocked");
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
});
