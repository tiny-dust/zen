import { flushPromises, mount } from "@vue/test-utils";
import { nextTick, reactive } from "vue";
import { describe, expect, it } from "vitest";
import { applyStreamToMessage, type ChatMessage } from "@vela/shared";
import AssistantReply from "./AssistantReply.vue";
import AskUserCard from "./AskUserCard.vue";
import { useChatStore } from "@/stores/chat";
import { replyTimeline } from "./message-groups";
import type { ToolPart } from "./tool-part";

const read: ToolPart = { type: "tool", toolName: "readFile", toolCallId: "read", state: "ok", args: { path: "src/App.vue" }, output: "content" };
function reply(): ChatMessage {
  return { id: "a", role: "assistant", content: "", createdAt: 5 };
}
const ask = { askId: "q", toolCallId: "ask", question: "选择哪个目录？", options: [], allowFreeText: true };

describe("助手回复与过程摘要", () => {
  it("工具运行完成后显示网页结果，折叠历史、流式结束和旧版工具行回放均不丢失或重复", async () => {
    const message = reactive(reply());
    const call = { sessionId: "s", toolName: "browserOpen", toolCallId: "open" };
    const output = { ok: true, url: "http://localhost:5173/", title: "工作台" };
    applyStreamToMessage(message, { type: "tool_start", ...call, args: { url: output.url } });
    const w = mount(AssistantReply, { props: { message, streaming: true } });
    expect(w.find(".page-open").exists()).toBe(false);
    applyStreamToMessage(message, { type: "tool_end", ...call, ok: true, summary: "完成", output });
    await nextTick();
    expect(w.get(".page-open").text()).toContain("工作台");
    await w.setProps({ streaming: false });
    expect(w.get(".activity-toggle").attributes("aria-expanded")).toBe("false");
    expect(w.get(".page-open").text()).toContain("localhost:5173");
    await w.get(".activity-toggle").trigger("click");
    expect(w.findAll(".page-open")).toHaveLength(1);
    await w.setProps({ message: reply(), beforeTools: [{ type: "tool", ...call, state: "ok", output }] });
    expect(w.findAll(".page-open")).toHaveLength(1);
    w.unmount();
  });

  it("实时阶段手动收起后，流式进度变化不会重开详情", async () => {
    const message = reactive(reply());
    applyStreamToMessage(message, { type: "reasoning_delta", sessionId: "s", text: "progress" });
    const w = mount(AssistantReply, { props: { message, streaming: true } });
    await w.get("button.stage-toggle").trigger("click");
    await flushPromises();
    const toggle = w.get(".sub-stage-toggle");
    expect(toggle.attributes("aria-expanded")).toBe("true");
    await toggle.trigger("click");
    applyStreamToMessage(message, { type: "reasoning_delta", sessionId: "s", text: " update" });
    await nextTick();
    expect(toggle.attributes("aria-expanded")).toBe("false");
    w.unmount();
  });

  it("长任务从准备、执行、分析结果到正文持续更新，计时与原始记录不进入播报", async () => {
    const message = reactive(reply());
    message.parts = Array.from({ length: 94 }, (_, n) => ({ ...read, toolCallId: String(n) }));
    const call = { sessionId: "s", toolName: "runTerminal", toolCallId: "test" };
    applyStreamToMessage(message, { type: "tool_input_start", ...call });
    const w = mount(AssistantReply, { props: { message, streaming: true } });
    const status = () => w.get(".live-progress").text();
    expect(status()).toContain("准备执行终端命令");
    applyStreamToMessage(message, { type: "tool_start", ...call, args: { command: "pnpm test --filter private" } });
    await nextTick();
    expect(status()).toContain("正在运行测试");
    expect(w.findAll('[role="status"]')).toHaveLength(1);
    expect(w.text()).not.toContain("读取文件 App.vue");
    expect(w.text()).not.toContain("95 次调用");
    applyStreamToMessage(message, { type: "tool_end", ...call, ok: true, summary: "private" });
    await nextTick();
    expect(status()).toContain("刚完成 · 运行测试");
    applyStreamToMessage(message, { type: "reasoning_delta", sessionId: "s", text: "private" });
    await nextTick();
    expect(status()).toContain("正在分析结果");
    expect(status()).toContain("运行测试");
    expect(w.text()).not.toContain("private");
    expect(w.find(".live-progress .activity-meta").exists()).toBe(false);
    applyStreamToMessage(message, { type: "delta", sessionId: "s", text: "测试结果如下" });
    await nextTick();
    expect(status()).toContain("正在撰写回复");
    await w.setProps({ streaming: false });
    expect(w.find(".live-progress").exists()).toBe(false);
    expect(w.get(".activity-toggle").attributes("aria-expanded")).toBe("false");
    w.unmount();
  });

  it("新思考与计划更新覆盖同一行，已完成的任务可回看", async () => {
    const message = reactive(reply());
    const w = mount(AssistantReply, { props: { message, streaming: true } });
    const status = () => w.get(".live-progress").text();
    applyStreamToMessage(message, { type: "reasoning_delta", sessionId: "s", text: "detail" });
    await nextTick();
    expect(status()).toBe("正在梳理需求");
    for (const done of [false, true]) {
      const currentTaskId = done ? "b" : "a";
      const tasks = [{ id: "a", label: "核对接口", done }, { id: "b", label: "测试翻页", done: false }];
      const call = { sessionId: "s", toolName: "updateTasks", toolCallId: currentTaskId };
      applyStreamToMessage(message, { type: "tool_start", ...call, args: { tasks, currentTaskId } });
      applyStreamToMessage(message, { type: "tool_end", ...call, ok: true, summary: "ok" });
      applyStreamToMessage(message, { type: "reasoning_delta", sessionId: "s", text: "detail" });
      await nextTick();
      expect(w.findAll(".live-progress")).toHaveLength(1);
      expect(status()).toBe(done ? "当前：测试翻页" : "当前：核对接口");
      expect(w.text()).not.toContain("detail");
    }
    expect(w.text()).not.toContain("思考过程");
    applyStreamToMessage(message, { type: "delta", sessionId: "s", text: "已更新" });
    await nextTick();
    expect(w.text()).toContain("已完成：核对接口");
    w.unmount();
  });

  it("运行中分阶段展开，结束后保留正在查看的阶段", async () => {
    const message = reply();
    message.parts = [
      { type: "reasoning", text: "先看文件" }, read,
      { type: "text", text: "已定位" }, { type: "reasoning", text: "再验证" },
    ];
    const w = mount(AssistantReply, { props: { message, streaming: true } });
    await flushPromises();
    expect(w.findAll(".stage-toggle")).toHaveLength(2);
    expect(w.findAll(".live-progress")).toHaveLength(1);
    expect(w.text()).toContain("已定位");
    expect(w.text()).not.toContain("先看文件");
    expect(w.find(".tool-row").exists()).toBe(false);
    for (const row of w.findAll(".stage-toggle")) await row.trigger("click");
    await w.setProps({ message: { ...message, parts: [...message.parts, { ...read, toolCallId: "other" }, { type: "text", text: "已完成" }] }, streaming: false });
    await flushPromises();
    const content = w.findAll(".stage-details").map(row => row.text()).join("");
    expect(content.indexOf("先看文件")).toBeLessThan(content.indexOf("App.vue"));
    expect(content.indexOf("App.vue")).toBeLessThan(content.indexOf("再验证"));
    expect(w.get(".activity-toggle").attributes("aria-expanded")).toBe("true");
    expect(w.findAll(".tool-row")).toHaveLength(2);
    expect(w.findAll(".md-content").map(item => item.text())).toEqual(["已定位", "已完成"]);
    expect(w.findAll('[role="status"]')).toHaveLength(0);
    w.unmount();
  });

  it("结束后用时位于最终答复前，展开后按时间显示公开进度，阶段再展开才挂载工具和思考", async () => {
    const message = reactive(reply());
    applyStreamToMessage(message, { type: "step_start", step: 1, sessionId: "s" }, 500);
    message.parts = [
      { type: "text", text: "我会先核对 `App.vue` 的结构。" },
      { type: "reasoning", text: "记录的思考", done: true }, read,
      { type: "tool", toolName: "spawnAgent", toolCallId: "agent", state: "ok", output: { id: "a", status: "done" } },
      { type: "text", text: "已定位问题，接下来验证。" },
      { ...read, toolName: "runTerminal", toolCallId: "cmd", args: { command: "pnpm test", progressLabel: "验证筛选条件" } },
      { type: "text", text: "最终答复" },
    ];
    const w = mount(AssistantReply, { props: { message, streaming: true } });
    applyStreamToMessage(message, { type: "step_start", step: 2, sessionId: "s" }, 10000);
    applyStreamToMessage(message, { type: "done", sessionId: "s", reason: "stop" }, 1023500);
    await w.setProps({ streaming: false });
    await flushPromises();
    expect(w.get(".activity-toggle").text()).toBe("用时 17 分 3 秒");
    expect(w.text()).not.toContain("已定位");
    expect(w.text()).not.toContain("App.vue");
    expect(w.text()).toContain("最终答复");
    await w.get(".activity-toggle").trigger("click");
    await flushPromises();
    expect(w.text()).not.toContain("记录的思考");
    expect(w.text()).not.toContain("pnpm test");
    expect(w.findAll(".stage-toggle").map(el => el.text())).toEqual(["已完成：读取文件 App.vue", "已完成：验证筛选条件"]);
    const delegation = w.get(".delegation-trigger").text();
    expect(w.text().indexOf(delegation)).toBeGreaterThan(w.text().indexOf("已完成：读取文件"));
    expect(w.text().indexOf("已定位")).toBeGreaterThan(w.text().indexOf(delegation));
    expect(w.text().indexOf("已定位")).toBeLessThan(w.text().indexOf("已完成：验证筛选条件"));
    await w.get(".stage-toggle").trigger("click");
    await flushPromises();
    expect(w.text()).toContain("记录的思考");
    expect(w.findAll(".tool-row")).toHaveLength(1);
    expect(w.text().split("最终答复")).toHaveLength(2);
    expect(w.emitted("review")).toHaveLength(2);
    w.unmount();
  });

  it("纯文本不显示空折叠按钮，缺失或无效时间不会产生假用时", async () => {
    const message = { ...reply(), content: "单条回答", meta: { run: { startedAt: 1000, endedAt: 3000 } } };
    const w = mount(AssistantReply, { props: { message } });
    expect(w.text()).toContain("用时 2 秒");
    expect(w.find(".activity-toggle").exists()).toBe(false);
    for (const endedAt of [0, NaN, Infinity, undefined]) {
      await w.setProps({ message: { ...message, meta: { run: { startedAt: 1000, endedAt } } } });
      expect(w.text()).not.toContain("用时");
    }
    w.unmount();
  });

  it("历史消息按派发 ID 读取终态，展开成员可查看已保存的答复", async () => {
    const message = reply();
    message.parts = [
      { ...read, toolName: "spawnAgent", toolCallId: "a", output: { id: "a", status: "running" } },
      { ...read, toolName: "spawnAgent", toolCallId: "b", output: { id: "b", status: "queued" } },
      { ...read, toolName: "waitForAgents", toolCallId: "wait", output: [
        { id: "b", status: "done", result: "第二位答复" }, { id: "a", status: "done", result: "第一位答复" },
      ] },
      { ...read, toolName: "listAgents", toolCallId: "list", output: [{ id: "a", status: "done" }] },
    ];
    const w = mount(AssistantReply, { props: { message } });
    expect(w.get(".delegation-trigger").text()).toBe("2 个 Agent 已完成");
    expect(w.text()).not.toContain("第一位答复");
    await w.get(".delegation-trigger").trigger("click");
    await w.get(".delegation-item").trigger("click");
    expect(w.get(".delegation-detail").text()).toBe("第一位答复");
    w.unmount();
  });

  it("问答和派发在折叠区外，提问到答复更新同一张卡", async () => {
    const message = reply();
    message.parts = [
      { type: "tool", toolName: "spawnAgent", state: "ok", toolCallId: "spawn1" },
      { type: "tool", toolName: "spawnAgent", state: "ok", toolCallId: "spawn2" },
      { type: "tool", toolName: "askUser", state: "running", toolCallId: "ask", args: { question: ask.question } },
    ];
    applyStreamToMessage(message, { type: "ask_user", sessionId: "s", question: ask });
    const w = mount(AssistantReply, { props: { message, streaming: true }, global: { stubs: { DelegationGroup: true } } });
    expect(w.findAll("delegation-group-stub")).toHaveLength(1);
    expect(w.findAll(".reply-question")).toHaveLength(1);
    expect(w.get(".reply-question").text()).toContain(ask.question);
    applyStreamToMessage(message, { type: "ask_resolved", sessionId: "s", askId: "q", toolCallId: "ask", answer: "项目目录" });
    applyStreamToMessage(message, { type: "tool_end", sessionId: "s", toolCallId: "ask", toolName: "askUser", ok: true, summary: "已答复", output: { answer: "项目目录" } });
    await w.setProps({ message: { ...message }, streaming: false });
    expect(w.findAll(".reply-question")).toHaveLength(1);
    expect(w.text()).toContain(ask.question);
    expect(w.text()).toContain("项目目录");
    expect(w.find(".activity-toggle").exists()).toBe(false);
    w.unmount();
  });

  it("已完成动作概括到一行，展开保留过渡信息，错误与待审批状态在折叠时可见", async () => {
    const message = reply();
    message.meta = { run: { reason: "stop" } };
    message.parts = [
      { type: "text", text: "我先检查项目代码。" }, read, { ...read, toolCallId: "r2" },
      { ...read, toolName: "runTerminal", toolCallId: "cmd", output: { exitCode: 1 } },
      { ...read, toolName: "writeFile", toolCallId: "write", state: "awaiting-approval" },
      { type: "text", text: "检查结果如下。" },
    ];
    const w = mount(AssistantReply, { props: { message } });
    await flushPromises();
    expect(w.findAll(".activity-toggle")).toHaveLength(1);
    expect(w.get(".activity-toggle").text()).toContain("读取文件 2 次");
    expect(w.get(".activity-toggle").text()).toContain("待审批 1");
    expect(w.get(".activity-toggle").text()).toContain("失败 1");
    expect(w.text()).not.toContain("先检查");
    expect(w.text()).not.toContain("src/App.vue");
    expect(w.text()).toContain("检查结果");
    await w.get(".activity-toggle").trigger("click");
    await flushPromises();
    expect(w.text()).toContain("先检查");
    await w.setProps({ message: { ...message, meta: { run: { reason: "error" } } } });
    await flushPromises();
    expect(w.findAll(".md-content")[0]!.text()).toContain("先检查");
    w.unmount();
  });

  it("多问询一问一答，跳到对应题目并区分暂存与已送达", async () => {
    const message = reply();
    const other = { ...ask, askId: "q2", toolCallId: "sub", agentName: "测试", question: "部署到哪？" };
    const chat = useChatStore();
    chat.pendingAsks = [ask, other];
    chat.askAnswers = { q2: "测试环境" };
    for (const question of chat.pendingAsks) {
      applyStreamToMessage(message, { type: "ask_user", sessionId: "s", question });
    }
    const w = mount(AssistantReply, { props: { message, streaming: true } });
    const input = mount(AskUserCard, { attachTo: document.body });
    try {
      expect(w.findAll("ol.reply-questions")).toHaveLength(1);
      const cards = w.findAll("li.reply-question");
      expect(cards).toHaveLength(2);
      expect(cards[1]!.text()).toContain("测试 向你提问");
      expect(cards[1]!.text()).toContain("已暂存");
      expect(cards[1]!.text()).not.toContain("你的答复");
      await cards[1]!.get("button").trigger("click");
      await flushPromises();
      expect(input.text()).toContain(other.question);
      expect(input.get("input").element).toBe(document.activeElement);
      applyStreamToMessage(message, { type: "ask_resolved", sessionId: "s", askId: "q2", toolCallId: "sub", answer: "生产环境" });
      await w.setProps({ message: { ...message } });
      expect(cards[1]!.findAll("p").map(el => el.text())).toEqual(["部署到哪？", "生产环境"]);
      expect(cards[0]!.text()).not.toContain("生产环境");
    } finally {
      input.unmount();
      w.unmount();
      chat.pendingAsks = [];
      chat.askAnswers = {};
    }
  });

  it("历史记录缺少答复事件时只采信同一主工具的成功回执", () => {
    const message = reply();
    message.parts = [{ type: "tool", toolName: "askUser", toolCallId: "ask", state: "ok", output: { answer: "目录 B" } }];
    applyStreamToMessage(message, { type: "ask_user", sessionId: "s", question: ask });
    applyStreamToMessage(message, { type: "ask_user", sessionId: "s", question: { ...ask, askId: "other", agentName: "子任务" } });
    const w = mount(AssistantReply, { props: { message } });
    const cards = w.findAll(".reply-question");
    expect(cards).toHaveLength(2);
    expect(cards[0]!.text()).toContain("目录 B");
    expect(cards[1]!.text()).toContain("未答复");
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
