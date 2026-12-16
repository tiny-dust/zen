import { describe, expect, it } from "vitest";
import { replyProgress } from "./reply-progress";
import type { ToolPart } from "./tool-part";

const live = { paused: false, approving: false, answering: false, writing: false };
const run: ToolPart = {
  type: "tool", toolCallId: "a", state: "running", toolName: "runTerminal",
  args: { command: "pnpm test --filter private", progressLabel: "检查登录测试以定位超时原因" },
};
const read: ToolPart = {
  type: "tool", toolCallId: "b", state: "ok", toolName: "readFile",
  args: { path: "C:\\Work\\private\\Session.vue" }, output: "private",
};

describe("replyProgress", () => {
  it("圆桌进入总结后替换底部动态提示", () => {
    const discussion = { ...run, toolName: "discuss", args: undefined };
    expect(replyProgress([discussion], live).headline).toBe("正在进行圆桌讨论");
    expect(replyProgress([{ ...discussion, message: "团队讨论进行中（summarizing），可随时停止" }], live).headline).toBe("正在汇总圆桌意见");
  });

  it("keeps running work visible through concurrent completions and queued calls", () => {
    const waiting = { ...run, toolCallId: "c", waitingLock: "terminal" as const };
    const result = replyProgress([{ ...run, percent: 42 }, read, waiting], live);
    expect(result.headline).toBe("正在检查登录测试以定位超时原因 · 42% · 另有 1 项进行中");
    expect(result.headline).not.toContain("Session.vue");
    expect(replyProgress([waiting], live).headline).toContain("等待终端空闲");
    expect(replyProgress([{ ...run, state: "input-streaming", args: undefined }], live).headline).toBe("准备执行终端命令");
  });

  it("prioritizes pauses, approval and questions over model labels", () => {
    expect(replyProgress([run], { ...live, paused: true }).headline).toBe("已暂停");
    expect(replyProgress([run], { ...live, approving: true }).headline).toBe("等待你审批");
    expect(replyProgress([{ ...run, state: "awaiting-approval" }], live).headline).toBe("等待你审批");
    expect(replyProgress([run], { ...live, answering: true }).headline).toBe("等待你回答");
  });

  it("does not turn legacy nonzero exits into successes or repeat stale percent", () => {
    const result = replyProgress([{ ...run, state: "ok", percent: 100, output: { exitCode: 2 } }], live);
    expect(result.headline).toContain("失败 · 退出码 2");
    expect(result.headline).not.toContain("100%");
    expect(replyProgress([{ ...run, state: "denied" }], live).headline).toContain("拒绝");
  });

  it("reports only a confirmed checklist in this reply without treating a pending item as active", () => {
    const plan: ToolPart = { ...run, toolName: "updateTasks", state: "ok",
      args: { tasks: [{ label: "需求梳理", done: true }, { label: "核对接口字段", done: false }] } };
    const failed: ToolPart = { ...plan, toolCallId: "c", state: "error", args: { tasks: [] } };
    const result = replyProgress([plan, failed, read], live);
    expect(replyProgress([plan], live).headline).toBe("清单 1/2 项已完成 · 待办「核对接口字段」");
    expect(result.headline).not.toContain("核对接口字段");
    expect(replyProgress([read], live).headline).toContain("Session.vue");
    expect(replyProgress([plan, { ...failed, state: "ok" }], live).headline).not.toContain("核对接口");
  });

  it("uses only an explicitly active unfinished task, and reacts when focus changes", () => {
    const tasks = [{ id: "a", label: "核对字段", done: false }, { id: "b", label: "校验翻页", done: false }];
    const status = (currentTaskId: string) => replyProgress([
      { ...run, toolName: "updateTasks", state: "ok", args: { tasks, currentTaskId } },
    ], live).headline;
    expect(status("b")).toBe("当前：校验翻页");
    expect(status("a")).toBe("当前：核对字段");
    tasks[0]!.done = true;
    expect(status("a")).not.toContain("当前");
    expect(status("missing")).not.toContain("当前");
  });

  it.each(["pnpm test", "echo $TOKEN", "token=private", "https://private", "foo\nbar", "x".repeat(100), "<b>done</b>", "已通过全部测试", "正在pnpm test", undefined])(
    "falls back to intent for absent or unsafe display text %s", progressLabel => {
      const tool = { ...run, args: { command: "pnpm test --filter private", progressLabel }, message: "private" };
      expect(replyProgress([tool], live).headline).toBe("正在运行测试");
    },
  );

  it("hides paths, search queries, browser expressions, outputs and raw command text", () => {
    for (const [toolName, args] of Object.entries({
      readFile: { path: "/private/Session.vue" }, webSearch: { query: "private" },
      browserEvaluate: { expression: "private" }, runTerminal: { command: "echo private" },
    })) {
      const result = replyProgress([{ ...read, toolName, args, summary: "private" }], live);
      expect(JSON.stringify(result)).not.toContain("private");
    }
  });
});
