// 群聊讨论摘要卡接入聊天流：发起即出卡、按创建时间归并、按 id 去重、
// 会话隔离、展开拉详情与转任务只预填表单。
import { flushPromises, mount } from "@vue/test-utils";
import { ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { VueWrapper } from "@vue/test-utils";
import type {
  ChatMessage,
  Discussion,
  DiscussionConclusion,
  DiscussionPost,
  DiscussionStatus,
  DiscussionSummary,
} from "@vela/shared";

const SID = "s1";

const sessionId = ref(SID);
const chatState = {
  messages: ref<ChatMessage[]>([]),
  lastError: ref(""),
  isRunning: false,
  isPreparing: false,
  pendingApproval: null as unknown,
  get sessionId() {
    return sessionId.value;
  },
  set sessionId(value: string) {
    sessionId.value = value;
  },
};

vi.mock("@/stores/chat", () => ({
  useChatStore: () => chatState,
}));

vi.mock("@/components/MessageBubble.vue", () => ({
  default: {
    name: "MessageBubble",
    props: ["message", "streaming", "exportable"],
    emits: ["exportTurn"],
    template: "<div class='stub-bubble' />",
  },
}));
vi.mock("@/components/chat/ToolCallGroup.vue", () => ({
  default: { name: "ToolCallGroup", template: "<div class='stub-tools' />" },
}));
vi.mock("@/components/chat/ApprovalCard.vue", () => ({
  default: { name: "ApprovalCard", template: "<div class='stub-approval' />" },
}));
vi.mock("@/components/tasks/TaskForm.vue", () => ({
  default: {
    name: "TaskForm",
    props: ["open", "prefill"],
    emits: ["update:open"],
    template: "<div class='stub-task-form' />",
  },
}));

import ChatTimeline from "@/components/chat/ChatTimeline.vue";
import { useComputerUseStore } from "@/stores/computer-use";
import { useRightPanelStore } from "@/stores/right-panel";

function userMsg(id: string, createdAt: number): ChatMessage {
  return { id, role: "user", content: id, createdAt };
}

function conclusion(patch: Partial<DiscussionConclusion> = {}): DiscussionConclusion {
  return {
    consensus: ["先补组件测试", "再改时间线", "最后目视检查"],
    disagreements: [],
    actions: ["补一个组件测试"],
    openQuestions: [],
    participation: { present: [], absent: [] },
    coveredRounds: 2,
    createdAt: 1_700_000_000_000,
    ...patch,
  };
}

function summary(patch: Partial<DiscussionSummary> = {}): DiscussionSummary {
  return {
    id: "d1",
    sessionId: SID,
    topic: "登录重构方案",
    status: "completed",
    hostId: "e1",
    hostName: "前端专家",
    members: [
      { id: "e1", name: "前端专家" },
      { id: "e2", name: "后端专家" },
    ],
    rounds: 2,
    completedRounds: 2,
    postCount: 2,
    failedPostCount: 0,
    conclusion: conclusion(),
    createdAt: 1_000,
    updatedAt: 1_000,
    finishedAt: 1_000,
    ...patch,
  };
}

function post(patch: Partial<DiscussionPost> = {}): DiscussionPost {
  return {
    id: "p1",
    round: 1,
    memberId: "e1",
    memberName: "前端专家",
    status: "ok",
    text: "建议抽出 composable",
    createdAt: 1_000,
    ...patch,
  };
}

function discussion(patch: Partial<Discussion> = {}): Discussion {
  return {
    id: "d1",
    sessionId: SID,
    topic: "登录重构方案",
    status: "completed",
    hostId: "e1",
    members: [
      { id: "e1", name: "前端专家" },
      { id: "e2", name: "后端专家" },
    ],
    rounds: 2,
    completedRounds: 2,
    generation: 1,
    posts: [post()],
    conclusion: conclusion(),
    createdAt: 1_000,
    updatedAt: 1_000,
    finishedAt: 1_000,
    ...patch,
  };
}

interface StubOptions {
  list?: (sessionId: string) => Promise<DiscussionSummary[]>;
  details?: Record<string, Discussion | null>;
}

function stubZen(options: StubOptions = {}) {
  const list = vi.fn(options.list ?? (async () => []));
  const get = vi.fn(async (id: string) => options.details?.[id] ?? null);
  const tasksCreate = vi.fn(async () => ({ id: "t1" }));
  let handler: ((value: DiscussionSummary) => void) | null = null;
  const unsubscribe = vi.fn(() => {
    handler = null;
  });
  const onUpdated = vi.fn((cb: (value: DiscussionSummary) => void) => {
    handler = cb;
    return unsubscribe;
  });

  vi.stubGlobal("vela", {
    discussions: {
      create: vi.fn(),
      list,
      get,
      cancel: vi.fn(),
      finish: vi.fn(),
      retrySummary: vi.fn(),
      onUpdated,
    },
    tasks: { create: tasksCreate },
  });

  return { list, get, tasksCreate, onUpdated, unsubscribe, emit: (value: DiscussionSummary) => handler?.(value) };
}

let wrapper: VueWrapper | null = null;

async function mountTimeline() {
  wrapper = mount(ChatTimeline, { global: { stubs: { Loader: true } } });
  await flushPromises();
  return wrapper;
}

function rowOrder(w: VueWrapper): string[] {
  return w
    .findAll("[data-discussion-id], .chat-item")
    .map((el) => el.attributes("data-discussion-id") ?? el.attributes("data-mid") ?? "");
}

beforeEach(() => {
  sessionId.value = SID;
  chatState.messages.value = [];
  chatState.lastError.value = "";
  chatState.isRunning = false;
  chatState.isPreparing = false;
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.unstubAllGlobals();
});

describe("ChatTimeline 讨论摘要卡出卡条件", () => {
  it("所有状态从发起到结束都保留卡片，完成时间缺失也不影响", async () => {
    const statuses: DiscussionStatus[] = [
      "running",
      "summarizing",
      "summary_failed",
      "failed",
      "cancelled",
      "interrupted",
    ];
    const list: DiscussionSummary[] = statuses.map((status, index) =>
      summary({ id: `d-${status}`, status, createdAt: index + 1, updatedAt: index + 1 }),
    );
    list.push(
      summary({ id: "d-completed-no-time", finishedAt: undefined }),
      summary({ id: "d-completed", finishedAt: 5_000 }),
      summary({ id: "d-early", status: "summarized_early", finishedAt: 6_000 }),
    );
    stubZen({ list: async () => list });

    const w = await mountTimeline();

    const ids = w.findAll("[data-discussion-id]").map((card) => card.attributes("data-discussion-id"));
    expect(ids).toHaveLength(9);
    expect(ids).toEqual(expect.arrayContaining(["d-running", "d-cancelled", "d-completed-no-time", "d-completed", "d-early"]));
  });

  it("卡片不带 data-mid / data-role，不参与时间线刻度与定位", async () => {
    stubZen({ list: async () => [summary()] });
    const w = await mountTimeline();

    const card = w.find('[data-testid="discussion-card"]');
    expect(card.exists()).toBe(true);
    expect(card.attributes("data-mid")).toBeUndefined();
    expect(card.attributes("data-role")).toBeUndefined();
  });
});

describe("ChatTimeline 讨论卡与消息归并", () => {
  it("按 createdAt 升序归并，同毫秒时卡片排在消息之后", async () => {
    chatState.messages.value = [userMsg("u-1000", 1_000), userMsg("u-3000", 3_000)];
    stubZen({
      list: async () => [
        summary({ id: "d-500", createdAt: 500, finishedAt: 5_000 }),
        summary({ id: "d-2000", createdAt: 2_000, finishedAt: 6_000 }),
        summary({ id: "d-same", createdAt: 3_000, finishedAt: 7_000 }),
      ],
    });

    const w = await mountTimeline();

    expect(rowOrder(w)).toEqual(["d-500", "u-1000", "d-2000", "u-3000", "d-same"]);
  });
});

describe("ChatTimeline 讨论卡去重与会话隔离", () => {
  it("历史列表与实时事件同含一场讨论时只出一张，按 updatedAt 覆盖内容", async () => {
    const zen = stubZen({ list: async () => [summary({ topic: "旧议题", updatedAt: 200 })] });
    const w = await mountTimeline();

    zen.emit(summary({ topic: "更旧的推送", updatedAt: 100 }));
    await flushPromises();
    expect(w.findAll("[data-discussion-id]")).toHaveLength(1);
    expect(w.find('[data-testid="discussion-card"]').text()).toContain("旧议题");

    zen.emit(summary({ topic: "新议题", updatedAt: 300 }));
    await flushPromises();
    const cards = w.findAll("[data-discussion-id]");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.text()).toContain("新议题");
  });

  it("发起事件立即出卡，完成事件更新同一张卡", async () => {
    const zen = stubZen({ list: async () => [] });
    const w = await mountTimeline();

    zen.emit(summary({ id: "d-live", status: "running", finishedAt: undefined }));
    await flushPromises();
    expect(w.findAll("[data-discussion-id]")).toHaveLength(1);
    expect(w.find('[data-testid="team-live-card"]').exists()).toBe(true);

    zen.emit(summary({ id: "d-live", finishedAt: 5_000 }));
    await flushPromises();
    const ids = w.findAll("[data-discussion-id]").map((card) => card.attributes("data-discussion-id"));
    expect(ids).toEqual(["d-live"]);
    expect(w.find('[data-testid="team-live-card"]').exists()).toBe(false);
    expect(w.find('[data-testid="discussion-card"]').exists()).toBe(true);
  });

  it("卸载时退订讨论状态事件", async () => {
    const zen = stubZen({ list: async () => [] });
    const w = await mountTimeline();
    expect(zen.onUpdated).toHaveBeenCalledTimes(1);

    w.unmount();
    wrapper = null;
    expect(zen.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("历史列表同一 id 重复返回时只保留 updatedAt 最新的一条", async () => {
    stubZen({
      list: async () => [
        summary({ topic: "旧", updatedAt: 100 }),
        summary({ topic: "新", updatedAt: 200 }),
      ],
    });
    const w = await mountTimeline();

    const cards = w.findAll("[data-discussion-id]");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.text()).toContain("新");
  });

  it("其它会话的实时事件丢弃；切会话后旧会话迟到列表不落到新会话", async () => {
    let resolveS1: (rows: DiscussionSummary[]) => void = () => undefined;
    const s1List = new Promise<DiscussionSummary[]>((resolve) => {
      resolveS1 = resolve;
    });
    const zen = stubZen({
      list: async (sid) => (sid === "s1" ? s1List : [summary({ id: "d-s2", sessionId: "s2" })]),
    });
    const w = await mountTimeline();

    zen.emit(summary({ id: "d-other", sessionId: "s2" }));
    await flushPromises();
    expect(w.findAll("[data-discussion-id]")).toHaveLength(0);

    chatState.sessionId = "s2";
    await flushPromises();
    expect(w.findAll("[data-discussion-id]")).toHaveLength(1);

    resolveS1([summary({ id: "d-s1" })]);
    await flushPromises();
    const ids = w.findAll("[data-discussion-id]").map((card) => card.attributes("data-discussion-id"));
    expect(ids).toEqual(["d-s2"]);
  });
});

describe("ChatTimeline 讨论卡详情与转任务", () => {
  it("历史总结失败可从原卡重试，等待期间防重复，完成推送替换错误", async () => {
    const failure = { status: "summary_failed" as const, error: "总结内容为空", conclusion: null };
    const details = { d1: discussion(failure) };
    const zen = stubZen({ list: async () => [summary(failure)], details });
    const retry = vi.mocked(window.vela!.discussions.retrySummary);
    let finish!: (result: Discussion) => void;
    retry.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const w = await mountTimeline();
    await w.get('[data-testid="discussion-card-toggle"]').trigger("click");
    await flushPromises();
    const button = w.get('[data-testid="discussion-retry"]');
    await button.trigger("click");
    await button.trigger("click");
    expect(retry).toHaveBeenCalledExactlyOnceWith("d1");
    expect(button.attributes("disabled")).toBeDefined();
    finish(discussion({ status: "summarizing", generation: 2, conclusion: null }));
    details.d1 = discussion({ generation: 2, updatedAt: 2000 });
    zen.emit(summary({ updatedAt: 2000 }));
    await flushPromises();
    expect(w.find('[data-testid="discussion-retry"]').exists()).toBe(false);
    expect(w.text()).toContain("先补组件测试");
    expect(w.text()).not.toContain("总结内容为空");
    expect(window.vela!.discussions.create).not.toHaveBeenCalled();
  });

  it("展开时才拉详情，重复展开不再请求", async () => {
    const zen = stubZen({ list: async () => [summary()], details: { d1: discussion() } });
    const w = await mountTimeline();

    expect(zen.get).not.toHaveBeenCalled();
    await w.find('[data-testid="discussion-card-toggle"]').trigger("click");
    await flushPromises();
    expect(zen.get).toHaveBeenCalledTimes(1);
    expect(zen.get).toHaveBeenCalledWith("d1");
    expect(w.find('[data-testid="discussion-detail"]').exists()).toBe(true);
    expect(w.find('[data-testid="discussion-card-toggle"]').attributes("aria-expanded")).toBe("true");

    await w.find('[data-testid="discussion-card-toggle"]').trigger("click");
    await w.find('[data-testid="discussion-card-toggle"]').trigger("click");
    await flushPromises();
    expect(zen.get).toHaveBeenCalledTimes(1);
  });

  it("转任务只打开预填表单：标题取议题、目标含结论、来源为当前会话，不创建不启动", async () => {
    const zen = stubZen({ list: async () => [summary()], details: { d1: discussion() } });
    const w = await mountTimeline();

    await w.find('[data-testid="discussion-card-toggle"]').trigger("click");
    await flushPromises();
    await w.find('[data-testid="discussion-to-task"]').trigger("click");
    await flushPromises();

    const form = w.findComponent({ name: "TaskForm" });
    const prefill = form.props("prefill") as { title: string; goal: string; originSessionId: string };
    expect(form.props("open")).toBe(true);
    expect(prefill.title).toBe("登录重构方案");
    expect(prefill.goal).toContain("先补组件测试");
    expect(prefill.originSessionId).toBe(SID);
    expect(zen.tasksCreate).not.toHaveBeenCalled();
  });

  it("详情为空时保留卡片，隐藏展开内容与转任务", async () => {
    stubZen({ list: async () => [summary()], details: { d1: null } });
    const w = await mountTimeline();

    await w.find('[data-testid="discussion-card-toggle"]').trigger("click");
    await flushPromises();

    expect(w.find('[data-testid="discussion-card"]').exists()).toBe(true);
    expect(w.find('[data-testid="discussion-detail"]').exists()).toBe(false);
    expect(w.find('[data-testid="discussion-to-task"]').exists()).toBe(false);
  });
});

describe("ChatTimeline 讨论卡折叠态摘要", () => {
  it("共识前 3 条 + 超出计数；无共识退化为建议动作；都空显示无共识条目", async () => {
    stubZen({
      list: async () => [
        summary({
          id: "d-many",
          topic: "多共识",
          conclusion: conclusion({ consensus: ["一", "二", "三", "四"], actions: [] }),
          finishedAt: 100,
        }),
        summary({
          id: "d-actions",
          topic: "只有动作",
          conclusion: conclusion({ consensus: [], actions: ["动作一", "动作二", "动作三"] }),
          finishedAt: 200,
        }),
        summary({
          id: "d-empty",
          topic: "都没有",
          conclusion: conclusion({ consensus: [], actions: [] }),
          finishedAt: 300,
        }),
      ],
    });
    const w = await mountTimeline();

    const many = w.find('[data-discussion-id="d-many"]');
    expect(many.text()).toContain("一");
    expect(many.text()).toContain("三");
    expect(many.text()).not.toContain("四");
    expect(many.text()).toContain("+1 条");

    const actions = w.find('[data-discussion-id="d-actions"]');
    expect(actions.text()).toContain("建议动作");
    expect(actions.text()).toContain("动作二");
    expect(actions.text()).not.toContain("动作三");

    const empty = w.find('[data-discussion-id="d-empty"]');
    expect(empty.text()).toContain("无共识条目");
  });
});

describe("实时专家画板与本会话桌面控制", () => {
  it("运行中的讨论显示专家和轮次；点击专家或轮次在右侧打开稳定目标", async () => {
    stubZen({ list: async () => [summary({ status: "running", finishedAt: undefined, completedRounds: 1, rounds: 3 })] });
    const w = await mountTimeline();
    expect(w.find('[data-testid="discussion-card"]').exists()).toBe(false);
    expect(w.find('[data-testid="team-live-card"]').exists()).toBe(true);
    expect(w.findAll(".team-expert")).toHaveLength(2);
    const panel = useRightPanelStore();
    await w.find(".team-expert").trigger("click");
    expect(panel.discussionTarget).toMatchObject({ sessionId: SID, discussionId: "d1", memberId: "e1" });
    await w.get(".team-board-hub").trigger("click");
    expect(panel.discussionTarget).toMatchObject({ sessionId: SID, discussionId: "d1", round: 2 });
  });

  it("桌面控制仅展示当前会话 lease，并按精确 id 停止", async () => {
    stubZen();
    const w = await mountTimeline();
    const control = useComputerUseStore();
    control.state = {
      enabled: true,
      sessions: [
        { id: "own-lease", sessionId: SID, runId: "run-a", title: "Vela", app: { id: "app-a", name: "Vela" }, phase: "acting", action: "点击按钮", startedAt: 1, updatedAt: 1 },
        { id: "other-lease", sessionId: "other", runId: "run-b", title: "Other", phase: "waiting", startedAt: 1, updatedAt: 1 },
      ],
    };
    await flushPromises();
    expect(w.find('[data-computer-use-id="own-lease"]').text()).toContain("点击按钮");
    expect(w.find('[data-computer-use-id="other-lease"]').exists()).toBe(false);
    const stop = vi.spyOn(control, "stop").mockImplementation(async () => { control.error = "停止失败"; });
    await w.find('[data-control-stop="own-lease"]').trigger("click");
    expect(stop).toHaveBeenCalledExactlyOnceWith("own-lease");
    await flushPromises();
    expect(w.find('[data-testid="chat-computer-use-banner"] [role="alert"]').text()).toContain("停止失败");
    sessionId.value = "other";
    await flushPromises();
    expect(w.find('[data-computer-use-id="own-lease"]').exists()).toBe(false);
    expect(w.find('[data-computer-use-id="other-lease"]').exists()).toBe(true);
  });
});
