import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

import type { AgentNodeState, ChatMessage, ChatMessagePart, DiscussionSummary } from "@vela/shared";

import { useAgentsStore } from "@/stores/agents";
import { useRightPanelStore } from "@/stores/right-panel";

import TraceWorkbench from "./TraceWorkbench.vue";

/** mock 的 chat store：messages 必须是 ref，storeToRefs 才能取到 */
const state = vi.hoisted(() => ({
  messages: null as unknown as { value: ChatMessage[] },
  sessionId: "",
}));

vi.mock("@/stores/chat", async () => {
  const { ref } = await import("vue");
  state.messages = ref<ChatMessage[]>([]);
  return { useChatStore: () => ({ messages: state.messages, get sessionId() { return state.sessionId; } }) };
});

function setMessages(messages: ChatMessage[]) {
  state.messages.value = messages;
}

function tool(id: string, toolName: string, args: unknown): ChatMessagePart {
  return { type: "tool", toolCallId: id, toolName, state: "ok", args };
}

function fixture(): ChatMessage[] {
  return [
    { id: "u1", role: "user", content: "帮我看看 a.ts", createdAt: 1_000 },
    {
      id: "a1",
      role: "assistant",
      content: "看完了",
      createdAt: 1_000,
      parts: [
        { type: "reasoning", text: "先读三个文件。", ms: 1_200 },
        tool("c1", "readFile", { path: "src/a.ts" }),
        tool("c2", "readFile", { path: "src/b.ts" }),
        tool("c3", "readFile", { path: "src/c.ts" }),
      ],
      meta: {
        run: {
          startedAt: 1_000,
          endedAt: 20_000,
          status: "idle",
          usage: { inputTokens: 1_200, outputTokens: 200 },
        },
      },
    },
  ];
}

describe("TraceWorkbench", () => {
  it("渲染 KPI、7 个视图与轨迹图（默认智能紧凑把连续工具折成聚簇）", () => {
    setMessages(fixture());
    const wrapper = mount(TraceWorkbench);

    const kpi = wrapper.get(".kpi-strip").text();
    expect(kpi).toContain("会话轨迹");
    expect(kpi).toContain("轮次");
    expect(kpi).toContain("工具调用");
    expect(kpi).toContain("Token");

    const tabs = wrapper.findAll('[role="tab"]').map((tab) => tab.text());
    expect(tabs).toEqual([
      "轨迹图",
      "时间线",
      "思考脉络",
      "模型分析",
      "网关请求",
      "子进程收发",
      "原始事件",
    ]);

    // user + thinking + reply 三张卡，3 个 readFile 折成 1 张聚簇卡
    expect(wrapper.findAll(".node-card")).toHaveLength(3);
    expect(wrapper.findAll(".cluster-card")).toHaveLength(1);
    // 默认展示右侧检查器
    expect(wrapper.find(".inspector").exists()).toBe(true);
    wrapper.unmount();
  });

  it("时间线方向键跟随当前焦点，逐行浏览并联动详情", async () => {
    setMessages(fixture());
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private notify: (entries: unknown[]) => void) {}
      observe(target: Element) {
        queueMicrotask(() => this.notify([{ target, isIntersecting: true }]));
      }
      unobserve() {}
      disconnect() {}
    });
    const wrapper = mount(TraceWorkbench, { attachTo: document.body });
    try {
      const tab = wrapper.findAll('[role="tab"]').find(item => item.text() === "时间线")!;
      await tab.trigger("mousedown");
      await tab.trigger("click");
      await flushPromises();
      const rows = wrapper.findAll<HTMLButtonElement>(".timeline-list button[data-node-id]");
      expect(rows.length).toBeGreaterThan(2);
      rows[1]!.element.focus();
      await rows[1]!.trigger("keydown", { key: "ArrowDown" });
      await flushPromises();
      expect(document.activeElement).toBe(rows[2]!.element);
      expect(rows[2]!.attributes("aria-pressed")).toBe("true");
      await rows[2]!.trigger("keydown", { key: "ArrowUp" });
      await flushPromises();
      expect(document.activeElement).toBe(rows[1]!.element);
    } finally {
      wrapper.unmount();
      vi.unstubAllGlobals();
    }
  });

  it("无数据的三类视图给出空态文案，原始事件给出 JSON", async () => {
    setMessages(fixture());
    const wrapper = mount(TraceWorkbench);

    const triggers = wrapper.findAll('[role="tab"]');
    // reka-ui 的 TabsTrigger 在 mousedown 时激活
    const byLabel = async (label: string) => {
      const tab = triggers.find((item) => item.text() === label)!;
      await tab.trigger("mousedown");
      await tab.trigger("click");
    };

    await byLabel("网关请求");
    expect(wrapper.get(".empty-view").text()).toContain("这一轮没有经过网关的模型请求");

    await byLabel("子进程收发");
    expect(wrapper.get(".empty-view").text()).toContain("这一范围没有子进程收发记录");

    await byLabel("模型分析");
    expect(wrapper.get(".empty-view").text()).toContain("没有模型指纹数据");

    await byLabel("原始事件");
    expect(wrapper.get(".raw-pane").text()).toContain("readFile");
    wrapper.unmount();
  });

  it("搜索输入防抖 150ms 后才过滤，清空立刻生效", async () => {
    setMessages(fixture());
    const wrapper = mount(TraceWorkbench);
    vi.useFakeTimers();
    try {
      const search = wrapper.get(".search-box input");
      await search.setValue("src/b.ts");
      // 防抖窗口内仍用上一轮（空查询 = 全部 6 个节点）的结果，不会每个键都全量重算
      expect(wrapper.get(".match-count").text()).toContain("匹配 1/6");

      vi.advanceTimersByTime(160);
      await wrapper.vm.$nextTick();
      expect(wrapper.get(".match-count").text()).toContain("匹配 1/1");

      await search.setValue("");
      await wrapper.vm.$nextTick();
      expect(wrapper.find(".match-count").exists()).toBe(false);
    } finally {
      vi.useRealTimers();
      wrapper.unmount();
    }
  });

  it("搜索切到时间线后仍按词过滤，过滤 chip 只在有数据时出现", async () => {
    setMessages(fixture());
    const wrapper = mount(TraceWorkbench);

    const search = wrapper.get(".search-box input");
    await search.setValue("src/b.ts");
    // 输入防抖 150ms 后才真正过滤
    await new Promise((resolve) => setTimeout(resolve, 220));
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".match-count").text()).toContain("匹配 1/1");

    // 没有失败 / 慢步骤数据
    const chips = wrapper.findAll(".filter-chip").map((chip) => chip.text());
    expect(chips.some((text) => text.includes("仅看失败"))).toBe(false);
    expect(chips.some((text) => text.includes("慢步骤"))).toBe(false);
    wrapper.unmount();
  });

  it("没有子 Agent 时分组只有「全部」和「主 Agent」", () => {
    setMessages(fixture());
    const wrapper = mount(TraceWorkbench);

    const names = wrapper.findAll(".group-chip .group-name").map((item) => item.text());
    expect(names).toEqual(["全部", "主 Agent"]);
    wrapper.unmount();
  });
});

describe("TraceWorkbench 专家讨论定位", () => {
  it("从轨迹中选择轮次时，以 discussionId 和 round 打开右侧详情", async () => {
    state.sessionId = "trace-chat";
    const discussion: DiscussionSummary = {
      id: "discussion-1", sessionId: "trace-chat", topic: "协作方案", status: "completed",
      hostId: "expert-1", hostName: "前端专家", members: [{ id: "expert-1", name: "前端专家" }],
      rounds: 3, completedRounds: 3, postCount: 3, failedPostCount: 0,
      roundSummaries: [{ round: 2, summary: "第二轮一致同意分层实现", createdAt: 2 }], memberStates: [],
      conclusion: null, createdAt: 1, updatedAt: 3, finishedAt: 3,
    };
    vi.stubGlobal("vela", { discussions: { list: vi.fn(async () => [discussion]), onUpdated: vi.fn(() => () => undefined) } });
    const wrapper = mount(TraceWorkbench);
    try {
      await flushPromises();
      const tab = wrapper.findAll('[role="tab"]').find(item => item.text() === "专家讨论");
      expect(tab).toBeTruthy();
      await tab!.trigger("mousedown");
      await tab!.trigger("click");
      expect(wrapper.get('[data-testid="trace-discussion-view"]').text()).toContain("第二轮一致同意分层实现");
      await wrapper.get('[data-discussion-id="discussion-1"] [data-round="2"]').trigger("click");
      expect(useRightPanelStore().discussionTarget).toMatchObject({ sessionId: "trace-chat", discussionId: "discussion-1", round: 2 });
    } finally {
      wrapper.unmount();
      state.sessionId = "";
      vi.unstubAllGlobals();
    }
  });
});

/** 子 Agent 场景：主轨迹里两条 spawnAgent + Agents 面板里的真实节点与 transcript */
function spawnPart(id: string, args: Record<string, unknown>, output: Record<string, unknown>): ChatMessagePart {
  return { type: "tool", toolCallId: id, toolName: "spawnAgent", state: "ok", args, output };
}

function delegateMessages(): ChatMessage[] {
  return [
    { id: "u1", role: "user", content: "并行改两个文件", createdAt: 1_000 },
    {
      id: "a1",
      role: "assistant",
      content: "派发完成",
      createdAt: 1_000,
      parts: [
        { type: "reasoning", text: "分成两个子任务", ms: 600 },
        spawnPart(
          "c1",
          { name: "前端", task: "改 a.vue" },
          { id: "sub-1", name: "前端", status: "done", expert: { id: "expert-fe", name: "前端专家" } },
        ),
        spawnPart("c2", { name: "后端", task: "改 b.ts" }, { id: "sub-2", name: "后端", status: "error" }),
      ],
      meta: { run: { startedAt: 1_000, endedAt: 20_000, status: "idle" } },
    },
  ];
}

function agentNode(overrides: Partial<AgentNodeState> & { id: string }): AgentNodeState {
  return {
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

function setAgents(nodes: AgentNodeState[]) {
  const store = useAgentsStore();
  store.ensureSession("s1");
  store.applySnapshot({ sessionId: "s1", agents: nodes, concurrency: { limit: 2, running: 0 } });
}

describe("TraceWorkbench Agent 分组", () => {
  it("分组列出全部 / 主 Agent / 每个执行实例，状态与计数来自真实数据", async () => {
    setMessages(delegateMessages());
    setAgents([
      agentNode({
        id: "sub-1",
        name: "前端",
        task: "改 a.vue",
        expert: { id: "expert-fe", name: "前端专家" },
        startedAt: 2_000,
        endedAt: 12_000,
        result: "样式改完",
        transcript: [
          { id: "e1", t: 3_000, kind: "reasoning", text: "先看现有样式" },
          { id: "e2", t: 4_000, kind: "tool", text: "readFile", toolName: "readFile", args: { path: "src/a.vue" }, state: "ok" },
        ],
      }),
      agentNode({
        id: "sub-2",
        name: "后端",
        status: "error",
        error: "编译失败",
        transcript: [
          { id: "e3", t: 5_000, kind: "tool", text: "editFile", toolName: "editFile", args: { path: "src/b.ts" }, state: "ok" },
        ],
      }),
    ]);

    const wrapper = mount(TraceWorkbench);
    await wrapper.vm.$nextTick();

    const names = wrapper.findAll(".group-chip .group-name").map((item) => item.text());
    expect(names).toEqual(["全部", "主 Agent", "前端专家", "后端"]);

    const chips = wrapper.findAll(".group-chip");
    expect(chips[0]?.attributes("aria-pressed")).toBe("true");
    // 状态点：前端完成、后端失败
    expect(chips[2]?.attributes("data-status")).toBe("done");
    expect(chips[3]?.attributes("data-status")).toBe("error");
    // 全部 = 主 Agent 的 2 个 spawn + 两个实例各自的 1 个工具
    expect(wrapper.get(".kpi-strip").text()).toMatch(/工具调用\s*4/);
    wrapper.unmount();
  });

  it("切换分组后只显示该实例的条目，KPI 与摘要跟着变", async () => {
    setMessages(delegateMessages());
    setAgents([
      agentNode({
        id: "sub-1",
        name: "前端",
        task: "改 a.vue",
        expert: { id: "expert-fe", name: "前端专家" },
        startedAt: 2_000,
        endedAt: 12_000,
        result: "样式改完",
        transcript: [
          { id: "e1", t: 3_000, kind: "tool", text: "readFile", toolName: "readFile", args: { path: "src/a.vue" }, state: "ok" },
        ],
      }),
      agentNode({
        id: "sub-2",
        name: "后端",
        status: "error",
        error: "编译失败",
        transcript: [
          { id: "e3", t: 5_000, kind: "tool", text: "editFile", toolName: "editFile", args: { path: "src/b.ts" }, state: "ok" },
        ],
      }),
    ]);

    const wrapper = mount(TraceWorkbench);
    await wrapper.vm.$nextTick();

    const chip = (label: string) =>
      wrapper.findAll(".group-chip").find((item) => item.text().includes(label))!;

    // 主 Agent：只有主轨迹的两个 spawnAgent
    await chip("主 Agent").trigger("click");
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".kpi-strip").text()).toMatch(/工具调用\s*2/);
    const mainTitles = wrapper.findAll(".node-title").map((item) => item.text()).join(" ");
    expect(mainTitles).toContain("派发子任务");
    expect(mainTitles).not.toContain("src/a.vue");
    expect(mainTitles).not.toContain("src/b.ts");

    // 前端实例：只含自己的 readFile
    await chip("前端专家").trigger("click");
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".kpi-strip").text()).toMatch(/工具调用\s*1/);
    const feTitles = wrapper.findAll(".node-title").map((item) => item.text()).join(" ");
    expect(feTitles).toContain("src/a.vue");
    expect(feTitles).not.toContain("src/b.ts");
    // 摘要：任务 + 状态 + 结果
    const summary = wrapper.get(".group-summary").text();
    expect(summary).toContain("改 a.vue");
    expect(summary).toContain("完成");
    expect(summary).toContain("样式改完");

    // 后端实例：失败状态与错误文案
    await chip("后端").trigger("click");
    await wrapper.vm.$nextTick();
    const failedSummary = wrapper.get(".group-summary").text();
    expect(failedSummary).toContain("失败");
    expect(failedSummary).toContain("编译失败");
    const beTitles = wrapper.findAll(".node-title").map((item) => item.text()).join(" ");
    expect(beTitles).toContain("src/b.ts");
    expect(beTitles).not.toContain("src/a.vue");

    // 切回全部：两个实例的条目都在
    await chip("全部").trigger("click");
    await wrapper.vm.$nextTick();
    const allTitles = wrapper.findAll(".node-title").map((item) => item.text()).join(" ");
    expect(allTitles).toContain("src/a.vue");
    expect(allTitles).toContain("src/b.ts");
    wrapper.unmount();
  });

  it("取消的实例显示「已取消」，缺 agent id 的派发不建组", async () => {
    setMessages([
      { id: "u1", role: "user", content: "跑一下", createdAt: 1_000 },
      {
        id: "a1",
        role: "assistant",
        content: "",
        createdAt: 1_000,
        parts: [
          spawnPart("c1", { name: "取消", task: "x" }, { id: "sub-9", name: "取消", status: "cancelled" }),
          // 旧轨迹：没有 output.id，不能猜是谁执行的
          spawnPart("c2", { name: "无归属", task: "y" }, {}),
        ],
        meta: { run: { startedAt: 1_000, endedAt: 20_000, status: "idle" } },
      },
    ]);
    setAgents([agentNode({ id: "sub-9", name: "取消", status: "cancelled", error: "主会话已取消" })]);

    const wrapper = mount(TraceWorkbench);
    await wrapper.vm.$nextTick();

    const names = wrapper.findAll(".group-chip .group-name").map((item) => item.text());
    expect(names).toEqual(["全部", "主 Agent", "取消"]);

    const cancelled = wrapper.findAll(".group-chip").find((item) => item.text().includes("取消"))!;
    await cancelled.trigger("click");
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".group-summary").text()).toContain("已取消");
    expect(wrapper.get(".group-summary").text()).toContain("主会话已取消");
    // 空实例：明确提示没有可回放的条目，而不是假装有执行过程
    expect(wrapper.get(".group-summary").text()).toContain("没有可回放的执行条目");
    wrapper.unmount();
  });
});
