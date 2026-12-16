import { describe, expect, it } from "vitest";

import { groupMessageParts, groupTimelineMessages, replySections, summarizeTools } from "./message-groups";
import type { ToolPart } from "./tool-part";
import type { ChatMessage, ChatMessagePart } from "@vela/shared";

function tool(id: string, toolName = "readFile", state: ToolPart["state"] = "ok"): ToolPart {
  return { type: "tool", toolCallId: id, toolName, state };
}

function legacy(id: string): ChatMessage {
  return { id, role: "tool", content: "已读取", createdAt: 1, meta: { toolName: "readFile", ok: true } };
}

describe("groupMessageParts", () => {
  it("combines consecutive mixed tools without crossing text or reasoning boundaries", () => {
    const parts: ChatMessagePart[] = [
      { type: "reasoning", text: "inspect" }, tool("a"), tool("b", "runTerminal"),
      { type: "text", text: "update" }, tool("c", "loadSkill"),
      { type: "reasoning", text: "next step" }, tool("d", "webSearch"),
    ];
    const groups = groupMessageParts(parts);
    expect(groups.map((group) => group.type)).toEqual(["reasoning", "tools", "text", "tools", "reasoning", "tools"]);
    expect(groups[1]).toMatchObject({ index: 1, tools: [parts[1], parts[2]] });
    expect(parts).toHaveLength(7);
    expect(groupMessageParts([])).toEqual([]);
  });

  it("keeps the group key stable as streaming adds tools and preserves live tool identity", () => {
    const parts: ChatMessagePart[] = [tool("a", "runTerminal", "running")];
    const first = groupMessageParts(parts)[0];
    parts.push(tool("b"));
    const next = groupMessageParts(parts)[0];
    expect(next?.key).toBe(first?.key);
    if (next?.type === "tools") expect(next.tools[0]).toBe(parts[0]);
  });
});

describe("groupTimelineMessages", () => {
  it("groups legacy tools but never crosses user, assistant, or system messages", () => {
    const groups = groupTimelineMessages([
      legacy("1"), legacy("2"),
      { id: "u", role: "user", content: "next", createdAt: 2 }, legacy("3"),
      { id: "s", role: "system", content: "notice", createdAt: 3 }, legacy("4"),
    ]);
    expect(groups.map((group) => group.type)).toEqual(["tools", "message", "tools", "message", "tools"]);
    expect(groups[0]).toMatchObject({ tools: [{ toolCallId: "1" }, { toolCallId: "2" }] });
  });

  it("retains interrupted legacy states and malformed records", () => {
    const message = legacy("1");
    message.meta = { toolName: "runTerminal", ok: false, state: "interrupted", summary: "connection lost" };
    expect(groupTimelineMessages([message])[0]).toMatchObject({ tools: [{ state: "interrupted", error: "connection lost" }] });
    const malformed: ChatMessage = { id: "2", role: "tool", content: "old format", createdAt: 1 };
    expect(groupTimelineMessages([malformed])[0]).toMatchObject({ type: "message", message: malformed });
  });

  it("keeps the contextCompact card a standalone message instead of a tools group", () => {
    const card: ChatMessage = {
      id: "c", role: "tool", content: "", createdAt: 1,
      meta: { toolName: "contextCompact", ok: true, state: "ok", summary: "已折叠 4 轮更早对话" },
    };
    // 紧邻旧版工具消息也不并入组，保持单卡一级折叠
    const groups = groupTimelineMessages([legacy("1"), card]);
    expect(groups.map((group) => group.type)).toEqual(["tools", "message"]);
    expect(groups[1]).toMatchObject({ type: "message", message: card });
  });
});

describe("summarizeTools", () => {
  it("counts actions and preserves every non-success state in collapsed summaries", () => {
    const summary = summarizeTools([
      tool("a"), tool("b"), tool("c", "runTerminal", "running"),
      tool("d", "loadSkill", "error"), tool("e", "writeFile", "denied"),
      tool("f", "editFile", "awaiting-approval"), tool("g", "webSearch", "cancelled"),
    ]);
    expect(summary.label).toContain("读取文件 2");
    expect(summary.active).toBe(true);
    expect(summary.states.map((state) => state.label)).toEqual(["待审批 1", "执行中 1", "失败 1", "已拒绝 1", "已取消 1", "完成 2"]);
  });
});

describe("replySections", () => {
  it("只收起明确的进度提示，保留工具前的结论、问句和结构化正文", () => {
    const message: ChatMessage = {
      id: "msg", role: "assistant", createdAt: 1, content: "", meta: { run: { reason: "stop" } },
      parts: [
        { type: "text", text: "该版本会破坏旧存档。" }, tool("1"),
        { type: "text", text: "我先检查存档吗？" }, tool("2"),
        { type: "text", text: "我先检查\n- 配置\n- 日志" }, tool("3"),
        { type: "text", text: "Let me check that." }, tool("4"),
        { type: "text", text: "已核对。" },
      ],
    };
    const { activity, body } = replySections(message);
    expect(activity.filter(part => part.type === "text")).toEqual([message.parts![6]]);
    expect(body).toHaveLength(4);
    expect(body.at(-1)).toMatchObject({ text: "已核对。" });
  });
});
