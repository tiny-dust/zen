import { flushPromises, mount } from "@vue/test-utils";
import { nextTick, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import DiscussionCard from "@/components/chat/DiscussionCard.vue";
import TeamDiscussionBoard from "@/components/chat/TeamDiscussionBoard.vue";
import { discussionRoundCount, mergeTimelineRows } from "@/components/chat/discussion-cards";
import TeamDiscussionPanel from "@/components/right/TeamDiscussionPanel.vue";
import { useRightPanelStore } from "@/stores/right-panel";

import type { Discussion, DiscussionSummary } from "@vela/shared";

const sessionId = ref("s1");
vi.mock("@/stores/chat", () => ({
  useChatStore: () => ({ get sessionId() { return sessionId.value; } }),
}));

function summary(patch: Partial<DiscussionSummary> = {}): DiscussionSummary {
  return {
    id: "d1", sessionId: "s1", hostId: "a", hostName: "设计", topic: "服务启动反馈",
    status: "running", rounds: 5, completedRounds: 1, postCount: 2, failedPostCount: 0,
    members: [{ id: "a", name: "设计" }, { id: "b", name: "工程" }],
    memberStates: [
      { memberId: "b", round: 2, status: "failed", error: "超时" },
      { memberId: "a", round: 2, status: "thinking" },
    ],
    roundSummaries: [{ round: 1, createdAt: 76_000, summary: "显示运行状态" }],
    conclusion: null, createdAt: 1_000, updatedAt: 80_000, ...patch,
  };
}

function detail(patch: Partial<Discussion> = {}): Discussion {
  return {
    ...summary(),
    generation: 1,
    posts: [
      { id: "1", round: 1, memberId: "a", memberName: "设计", status: "ok", text: "立即反馈", createdAt: 25_000 },
      { id: "2", round: 1, memberId: "b", memberName: "工程", status: "ok", text: "处理失败分支", createdAt: 26_000 },
    ],
    ...patch,
  };
}

afterEach(() => {
  sessionId.value = "s1";
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("团队讨论圆桌", () => {
  it("只显示发生过的轮次，保留整轮失败和提前达成共识的记录", () => {
    expect(discussionRoundCount(summary())).toBe(2);
    expect(discussionRoundCount(summary({ status: "summarizing" }))).toBe(1);
    expect(discussionRoundCount(summary({ status: "summarized_early" }))).toBe(1);
    expect(discussionRoundCount(summary({ status: "failed", postCount: 4, failedPostCount: 2 }))).toBe(2);
    expect(discussionRoundCount(summary({ status: "cancelled", completedRounds: 0, postCount: 0 }))).toBe(0);
    expect(discussionRoundCount(summary({
      roundSummaries: [{ round: 1, createdAt: 76_000, summary: "已收敛", consensusReached: true }],
    }))).toBe(1);
  });

  it("按成员 id 绑定状态与连线，轮次显示真实摘要和用时，选中态跟随面板", async () => {
    const view = mount(TeamDiscussionBoard, { props: { summary: summary() } });
    expect(view.findAll(".team-board-links line").map(el => el.attributes("data-state"))).toEqual(["thinking", "failed"]);
    expect(view.findAll(".team-expert")[1]!.attributes("title")).toContain("超时");
    const panel = useRightPanelStore();
    await view.get(".team-expert").trigger("click");
    expect(panel.discussionTarget?.memberId).toBe("a");
    expect(view.get(".team-expert").attributes("aria-current")).toBe("true");
    expect(view.findAll(".team-round")).toHaveLength(1);
    await view.get(".team-board-hub").trigger("click");
    expect(panel.discussionTarget?.round).toBe(2);
    expect(view.get(".team-board-hub").attributes("aria-current")).toBe("true");
    const first = view.get(".team-round");
    expect(first.text()).toContain("显示运行状态");
    expect(first.text()).toContain("1m 15s");
    await first.trigger("click");
    expect(view.get(".team-expert").attributes("aria-current")).toBeUndefined();
    expect(first.attributes("aria-current")).toBe("true");
    panel.ensureTab("trace");
    await nextTick();
    expect(first.attributes("aria-current")).toBeUndefined();
    view.unmount();
  });

  it("历史轮次按最新在前展示，时长按上一轮结束时间计算", () => {
    const view = mount(TeamDiscussionBoard, { props: { summary: summary({
      completedRounds: 2,
      roundSummaries: [
        { round: 1, createdAt: 76_000, summary: "第一轮记录" },
        { round: 2, createdAt: 87_000, summary: "第二轮记录" },
      ],
    }) } });
    const rounds = view.findAll(".team-round");
    expect(rounds).toHaveLength(2);
    expect(rounds[0]!.text()).toContain("第二轮记录");
    expect(rounds[0]!.text()).toContain("11s");
    expect(rounds[1]!.text()).toContain("第一轮记录");
    view.unmount();
  });

  it("无摘要时显示轮次状态，不逐行重复议题，仍能打开对应轮次", async () => {
    const view = mount(TeamDiscussionBoard, { props: { summary: summary({
      status: "failed", postCount: 4, failedPostCount: 2, roundSummaries: [], error: "无人完成发言",
    }) } });
    const rounds = view.findAll(".team-round");
    expect(rounds[0]!.text()).toContain("无人完成发言");
    expect(rounds[1]!.text()).toContain("本轮讨论结束");
    expect(view.get(".team-board-rounds").text()).not.toContain("服务启动反馈");
    await rounds[0]!.trigger("click");
    expect(useRightPanelStore().discussionTarget?.round).toBe(2);
    view.unmount();
  });

  it("首轮进行中只在桌心显示该轮，详情失败后能原位重试", async () => {
    const view = mount(TeamDiscussionBoard, { props: { summary: summary({
      completedRounds: 0, roundSummaries: [], postCount: 0,
    }) } });
    expect(view.find(".team-board-rounds").exists()).toBe(false);
    await view.get(".team-board-hub").trigger("click");
    expect(useRightPanelStore().discussionTarget?.round).toBe(1);
    const get = vi.fn().mockRejectedValueOnce(new Error("读取超时")).mockResolvedValueOnce(detail());
    vi.stubGlobal("vela", { discussions: { get } });
    const panel = mount(TeamDiscussionPanel);
    await flushPromises();
    expect(panel.get('[role="alert"]').text()).toContain("读取超时");
    await panel.get('[role="alert"] button').trigger("click");
    await flushPromises();
    expect(panel.find('[role="alert"]').exists()).toBe(false);
    expect(panel.text()).toContain("立即反馈");
    panel.unmount();
    view.unmount();
  });

  it("结束即冻结时钟，历史看板不显示会话的新提问", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(81_000);
    const view = mount(TeamDiscussionBoard, { props: { summary: summary(), pendingAsks: 2 } });
    expect(view.get(".team-board-asks").text()).toContain("2");
    await vi.advanceTimersByTimeAsync(1000);
    expect(view.get(".team-board-meta").text()).toContain("1m 21s");
    await view.setProps({ summary: summary({ status: "summarized_early", finishedAt: 80_000 }) });
    await vi.advanceTimersByTimeAsync(2000);
    expect(view.get(".team-board-meta").text()).toContain("1m 19s");
    expect(view.find(".team-board-asks").exists()).toBe(false);
    expect(view.findAll(".team-round")).toHaveLength(1);
    view.unmount();
  });

  it("展开状态接收后续结果，旧请求不覆盖最新记录，时间线不显示无效控制", async () => {
    let resolve!: (data: Discussion) => void;
    const first = new Promise<Discussion>(done => { resolve = done; });
    const get = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(detail({ status: "summarized_early" }));
    vi.stubGlobal("vela", { discussions: { get } });
    const view = mount(DiscussionCard, { props: { summary: summary(), live: true } });
    await view.get('[data-testid="discussion-card-toggle"]').trigger("click");
    await view.setProps({ summary: summary({ status: "summarized_early" }), live: false });
    await flushPromises();
    resolve(detail());
    await flushPromises();
    expect(view.get('[data-testid="discussion-detail"]').text()).toContain("提前结束");
    expect(view.find('[data-testid="discussion-cancel"]').exists()).toBe(false);
    view.unmount();
  });

  it("同场切换轮次和成员复用详情，切会话后清空旧内容", async () => {
    const get = vi.fn(async () => detail());
    vi.stubGlobal("vela", { discussions: { get } });
    const panel = useRightPanelStore();
    const target = { discussionId: "d1", sessionId: "s1" };
    panel.openDiscussion({ ...target, memberId: "a" });
    const view = mount(TeamDiscussionPanel);
    await flushPromises();
    expect(view.text()).toContain("立即反馈");
    expect(view.text()).not.toContain("处理失败分支");
    panel.openDiscussion({ ...target, round: 1 });
    await flushPromises();
    expect(view.text()).toContain("处理失败分支");
    expect(view.text()).toContain("显示运行状态");
    await view.findAll(".round-nav button")[1]!.trigger("click");
    expect(panel.discussionTarget?.round).toBe(2);
    expect(view.text()).not.toContain("显示运行状态");
    expect(view.text()).toContain("等待本轮发言");
    await view.get('[aria-label="返回完整讨论"]').trigger("click");
    expect(view.find('[data-testid="discussion-detail"]').exists()).toBe(true);
    expect(view.find('[data-testid="discussion-cancel"]').exists()).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);
    sessionId.value = "other";
    await nextTick();
    expect(view.text()).not.toContain("立即反馈");
    expect(view.text()).toContain("暂时无法读取");
    view.unmount();
  });
});

it("讨论卡位于对应回复的动态提示之前，其他议题仍按时间归并", () => {
  const message = {
    id: "m", createdAt: 10, role: "assistant" as const, content: "",
    parts: [{ type: "tool" as const, toolCallId: "d", toolName: "discuss", state: "running" as const, args: { topic: "服务启动反馈" } }],
  };
  const rows = mergeTimelineRows([{ type: "message", key: "m", message }], [
    summary(), summary({ id: "other", createdAt: 2000, topic: "其它主题" }),
  ]);
  expect(rows.map(row => row.key)).toEqual(["discussion-d1", "item-m", "discussion-other"]);
});

it("整轮失败不计为有效意见，错误只显示一次，取消的成员不显示失败", async () => {
  const failed = summary({ status: "failed", completedRounds: 0, failedPostCount: 2, roundSummaries: [], error: "第 1 轮全部成员发言失败，讨论终止" });
  const view = mount(DiscussionCard, { props: { summary: failed, live: false } });
  expect(view.get(".team-board-meta").text()).toContain("0 条意见");
  expect(view.text().split("全部成员发言失败")).toHaveLength(2);
  await view.setProps({ summary: { ...failed, status: "cancelled", error: undefined, memberStates: [] } });
  expect(view.findAll(".team-expert-state").map(node => node.text())).toEqual(["已取消", "已取消"]);
  view.unmount();
});
