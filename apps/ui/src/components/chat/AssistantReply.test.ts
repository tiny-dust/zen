import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { applyStreamToMessage, type ChatMessage } from "@vela/shared";
import AssistantReply from "./AssistantReply.vue";
import { replyTimeline } from "./message-groups";
import type { ToolPart } from "./tool-part";

const read: ToolPart = { type: "tool", toolName: "readFile", toolCallId: "read", state: "ok", args: { path: "src/App.vue" }, output: "content" };
function reply(): ChatMessage {
  return { id: "a", role: "assistant", content: "", createdAt: 5 };
}
const ask = { askId: "q", toolCallId: "ask", question: "选择哪个目录？", options: [], allowFreeText: true };

describe("助手回复与过程摘要", () => {
  it("正文交错时保持单个折叠入口，运行中追加内容后仍按时间展开", async () => {
    const message = reply();
    message.parts = [
      { type: "reasoning", text: "先看文件" }, read,
      { type: "text", text: "已定位" }, { type: "reasoning", text: "再验证" },
    ];
    const w = mount(AssistantReply, { props: { message, streaming: true } });
    await flushPromises();
    expect(w.findAll(".activity-toggle")).toHaveLength(1);
    expect(w.text()).toContain("已定位");
    expect(w.text()).not.toContain("先看文件");
    expect(w.find(".tool-row").exists()).toBe(false);
    await w.get(".activity-toggle").trigger("click");
    await w.setProps({ message: { ...message, parts: [...message.parts, { ...read, toolCallId: "other" }, { type: "text", text: "已完成" }] }, streaming: false });
    await flushPromises();
    const content = w.get(".activity-content").text();
    expect(content.indexOf("先看文件")).toBeLessThan(content.indexOf("读取文件"));
    expect(content.indexOf("读取文件")).toBeLessThan(content.indexOf("再验证"));
    expect(w.get(".activity-toggle").attributes("aria-expanded")).toBe("true");
    expect(w.findAll(".tool-row")).toHaveLength(2);
    expect(w.findAll(".md-content").map(item => item.text())).toEqual(["已定位", "已完成"]);
    expect(w.findAll('[role="status"]')).toHaveLength(0);
    w.unmount();
  });

  it("问答和派发在折叠区外，不重复工具记录或待答卡", async () => {
    const message = reply();
    message.parts = [
      { type: "tool", toolName: "spawnAgent", state: "ok", toolCallId: "spawn1" },
      { type: "tool", toolName: "spawnAgent", state: "ok", toolCallId: "spawn2" },
      { type: "tool", toolName: "askUser", state: "running", toolCallId: "ask", args: { question: ask.question } },
    ];
    applyStreamToMessage(message, { type: "ask_user", sessionId: "s", question: ask });
    const w = mount(AssistantReply, { props: { message, streaming: true }, global: { stubs: { DelegationGroup: true } } });
    expect(w.findAll("delegation-group-stub")).toHaveLength(1);
    expect(w.find(".reply-question").exists()).toBe(false);
    applyStreamToMessage(message, { type: "ask_resolved", sessionId: "s", askId: "q", toolCallId: "ask", answer: "项目目录" });
    applyStreamToMessage(message, { type: "tool_end", sessionId: "s", toolCallId: "ask", toolName: "askUser", ok: true, summary: "已答复", output: { answer: "项目目录" } });
    await w.setProps({ message: { ...message }, streaming: false });
    expect(w.findAll(".reply-question")).toHaveLength(1);
    expect(w.text()).toContain(ask.question);
    expect(w.text()).toContain("项目目录");
    expect(w.find(".activity-toggle").exists()).toBe(false);
    w.unmount();
  });

  it("旧问答、独立工具行与推理并入对应回复，失败原因不会充当回答", async () => {
    const message = { ...reply(), content: "旧回复", reasoning: "旧思考" };
    const old: ChatMessage = { role: "tool", id: "legacy", content: "", createdAt: 2, meta: { toolName: "readFile", ok: true } };
    const questions = [true, false].map((ok, i): ChatMessage => ({
      ...old, id: "ask" + i,
      meta: { toolName: "askUser", ok, args: { question: ask.question }, output: ok ? { answer: "目录 A" } : "error" },
    }));
    const rows = replyTimeline([old, ...questions, message]);
    expect(rows).toHaveLength(1);
    if (rows[0]?.type !== "message") throw Error("Missing assistant message");
    const w = mount(AssistantReply, { props: { message, beforeTools: rows[0].beforeTools } });
    await flushPromises();
    expect(w.findAll(".activity-toggle")).toHaveLength(1);
    expect(w.findAll(".reply-question")).toHaveLength(2);
    expect(w.text()).toContain("目录 A");
    expect(w.text()).toContain("未答复");
    expect(w.text()).toContain("旧回复");
    expect(w.text()).not.toContain("旧思考");
    expect(w.text()).not.toContain("error");
    w.unmount();
  });
});
