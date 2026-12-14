import { describe, expect, it } from "vitest";

import type { AgentTranscriptEntry, ChatMessage, ChatMessagePart } from "@vela/shared";

import { buildTraceDocument } from "./document";
import { buildTraceGroups, subGroupId } from "./groups";

function tool(id: string, toolName: string, args: unknown, output?: unknown): ChatMessagePart {
  return { type: "tool", toolCallId: id, toolName, state: "ok", args, output };
}

function spawn(
  id: string,
  args: Record<string, unknown>,
  output: Record<string, unknown>,
): ChatMessagePart {
  return tool(id, "spawnAgent", args, output);
}

const expert = { id: "expert-fe", name: "前端专家" };

function messages(parts: ChatMessagePart[], startedAt = 1_000, endedAt = 30_000): ChatMessage[] {
  return [
    { id: "u1", role: "user", content: "拆一下活", createdAt: startedAt },
    {
      id: "a1",
      role: "assistant",
      content: "派完了",
      createdAt: startedAt,
      parts,
      meta: { run: { startedAt, endedAt, status: "idle" } },
    },
  ];
}

function agent(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "sub-1",
    sessionId: "s1",
    parentId: null,
    name: "子任务",
    task: "",
    status: "done",
    dependsOn: [],
    attempts: 0,
    maxAttempts: 1,
    log: [],
    ...overrides,
  };
}

function transcriptEntry(entry: Partial<AgentTranscriptEntry> & { id: string; kind: AgentTranscriptEntry["kind"]; text: string }): AgentTranscriptEntry {
  return { t: 5_000, ...entry } as AgentTranscriptEntry;
}

describe("buildTraceGroups", () => {
  it("按真实 id 建组：全部 + 主 Agent + 每个实例，计数与工具数来自真实字段", () => {
    const doc = buildTraceDocument(
      messages([
        spawn("c1", { name: "前端", task: "改样式", expert: expert.id }, { id: "sub-1", name: "前端", status: "done", expert }),
        spawn("c2", { name: "后端", task: "改接口" }, { id: "sub-2", name: "后端", status: "done" }),
      ]),
    );

    const result = buildTraceGroups({
      doc,
      agents: [
        agent({
          id: "sub-1",
          name: "前端",
          task: "改样式",
          expert,
          startedAt: 2_000,
          endedAt: 12_000,
          result: "改完了",
          transcript: [
            transcriptEntry({ id: "e1", kind: "reasoning", text: "先看文件" }),
            transcriptEntry({ id: "e2", kind: "tool", text: "readFile", toolName: "readFile", args: { path: "a.vue" } }),
          ],
        }),
        agent({
          id: "sub-2",
          name: "后端",
          task: "改接口",
          startedAt: 3_000,
          endedAt: 9_000,
          transcript: [
            transcriptEntry({ id: "e3", kind: "tool", text: "editFile", toolName: "editFile", args: { path: "api.ts" } }),
          ],
        }),
      ] as never,
    });

    expect(result.groups.map((group) => group.id)).toEqual([
      "all",
      "main",
      subGroupId("sub-1"),
      subGroupId("sub-2"),
    ]);

    const [all, main, first, second] = result.groups;
    expect(all).toMatchObject({ kind: "all", toolCount: 4 });
    expect(main).toMatchObject({ kind: "main", toolCount: 2 });
    expect(first).toMatchObject({
      kind: "sub",
      agentId: "sub-1",
      expertName: "前端专家",
      task: "改样式",
      status: "done",
      toolCount: 1,
      nodeCount: 2,
      durationMs: 10_000,
      result: "改完了",
      depth: 0,
    });
    expect(second).toMatchObject({ agentId: "sub-2", toolCount: 1, nodeCount: 1 });

    // 「全部」= 主 Agent 条目 + 两个实例的执行条目；「主 Agent」保持原轨迹
    expect(result.allDoc.orderedNodeIds).toHaveLength(doc.orderedNodeIds.length + 3);
    expect(result.mainDoc.orderedNodeIds).toEqual(doc.orderedNodeIds);
    // 实例组只含自己的条目
    expect(result.docsByGroup[subGroupId("sub-1")].orderedNodeIds).toHaveLength(2);
    expect(result.docsByGroup[subGroupId("sub-1")].stats.toolCount).toBe(1);
  });

  it("同一专家派发两次按实例区分，「第 N 次」不按名字合并", () => {
    const doc = buildTraceDocument(
      messages([
        spawn("c1", { name: "前端", task: "第一次" }, { id: "sub-1", name: "前端", status: "done", expert }),
        spawn("c2", { name: "前端", task: "第二次" }, { id: "sub-2", name: "前端", status: "done", expert }),
      ]),
    );

    const result = buildTraceGroups({
      doc,
      agents: [
        agent({ id: "sub-1", name: "前端", task: "第一次", expert, transcript: [] }),
        agent({ id: "sub-2", name: "前端", task: "第二次", expert, transcript: [] }),
      ] as never,
    });

    const subs = result.groups.filter((group) => group.kind === "sub");
    expect(subs).toHaveLength(2);
    expect(subs.map((group) => group.agentId)).toEqual(["sub-1", "sub-2"]);
    expect(subs.map((group) => group.ordinal)).toEqual([1, 2]);
    expect(subs.every((group) => group.labelTotal === 2)).toBe(true);
    // 实例标题带序号，能区分同专家的两次执行
    expect(result.allDoc.turnsById[`turn:agent:sub-1`]?.label).toContain("第 1 次");
    expect(result.allDoc.turnsById[`turn:agent:sub-2`]?.label).toContain("第 2 次");
  });

  it("缺 agent id 的派发不建组，条目只留在「全部」", () => {
    const doc = buildTraceDocument(
      messages([
        spawn("c1", { name: "无结果", task: "旧轨迹" }, {}),
        tool("c2", "readFile", { path: "a.ts" }),
      ]),
    );

    const result = buildTraceGroups({ doc, agents: [] });

    expect(result.groups.map((group) => group.kind)).toEqual(["all", "main"]);
    expect(result.allDoc.orderedNodeIds).toEqual(doc.orderedNodeIds);
    expect(result.docsByGroup[subGroupId("missing")]).toBeUndefined();
  });

  it("嵌套委派按父实例 id 分层，父组在前、子组紧随", () => {
    const doc = buildTraceDocument(
      messages([spawn("c1", { name: "父", task: "拆活" }, { id: "sub-1", name: "父", status: "done" })]),
    );

    const result = buildTraceGroups({
      doc,
      agents: [
        agent({
          id: "sub-1",
          name: "父",
          transcript: [
            transcriptEntry({
              id: "e1",
              kind: "tool",
              text: "spawnAgent",
              toolName: "spawnAgent",
              args: { name: "子", task: "细活" },
              // 真实 transcript 里 tool 输出是字符串化的 JSON，id 仍能解析出来
              output: '{"id":"sub-2"}',
            }),
          ],
        }),
        agent({ id: "sub-2", name: "子", parentId: "sub-1", transcript: [] }),
      ] as never,
    });

    const subs = result.groups.filter((group) => group.kind === "sub");
    expect(subs.map((group) => group.agentId)).toEqual(["sub-1", "sub-2"]);
    expect(subs.map((group) => group.depth)).toEqual([0, 1]);
    expect(subs[1]?.parentAgentId).toBe("sub-1");
    expect(result.allDoc.rootTurnIds.slice(-2)).toEqual(["turn:agent:sub-1", "turn:agent:sub-2"]);
  });

  it("失败 / 取消 / 重试状态来自真实状态机取值", () => {
    const doc = buildTraceDocument(
      messages([
        spawn("c1", { name: "失败", task: "a" }, { id: "sub-1", status: "error" }),
        spawn("c2", { name: "取消", task: "b" }, { id: "sub-2", status: "cancelled" }),
        spawn("c3", { name: "重试", task: "c" }, { id: "sub-3", status: "running" }),
      ]),
    );

    const result = buildTraceGroups({
      doc,
      agents: [
        agent({ id: "sub-1", status: "error", error: "炸了", attempts: 2, maxAttempts: 3 }),
        agent({ id: "sub-2", status: "cancelled", error: "主会话已取消" }),
        agent({ id: "sub-3", status: "running", attempts: 1, maxAttempts: 2 }),
      ] as never,
    });

    const byAgent = new Map(result.groups.map((group) => [group.agentId, group]));
    expect(byAgent.get("sub-1")).toMatchObject({
      status: "error",
      agentStatus: "error",
      error: "炸了",
      attempts: 2,
      maxAttempts: 3,
    });
    expect(byAgent.get("sub-2")).toMatchObject({ status: "stopped", agentStatus: "cancelled" });
    expect(byAgent.get("sub-3")).toMatchObject({ status: "running", agentStatus: "running" });
  });

  it("只有实时节点、没有派发记录的实例也归到自己的组", () => {
    const doc = buildTraceDocument(messages([]));
    const result = buildTraceGroups({
      doc,
      agents: [
        agent({
          id: "sub-9",
          name: "遗留",
          task: "旧会话",
          transcript: [transcriptEntry({ id: "e1", kind: "text", text: "做完了" })],
        }),
      ] as never,
    });

    const sub = result.groups.find((group) => group.agentId === "sub-9");
    expect(sub).toMatchObject({ kind: "sub", task: "旧会话", nodeCount: 1 });
    expect(result.allDoc.rootTurnIds).toContain("turn:agent:sub-9");
  });
});
