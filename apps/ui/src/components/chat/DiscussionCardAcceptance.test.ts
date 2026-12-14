// 独立验收（QA）：群聊讨论摘要卡插入聊天流。只读验收，不改生产代码。
// 用真实 ChatTimeline + 真实 discussion-cards.ts / DiscussionCard / DiscussionDetail / TaskForm，
// 仅对窗口桥（window.vela）与渲染层叶子（消息气泡/工具组/审批卡）打桩，避免依赖 Electron。
// 覆盖 A1–A7；A2 的「实时先到、历史后到」两个用例是刻意写成期望行为的红用例（缺陷证据）。
import { flushPromises, mount } from "@vue/test-utils";
import { ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { VueWrapper } from "@vue/test-utils";
import type {
  ChatMessage,
  Discussion,
  DiscussionConclusion,
  DiscussionStatus,
  DiscussionSummary,
} from "@vela/shared";

const SID = "s-acc";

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
    template: "<div class='stub-bubble'>{{ message.id }}</div>",
  },
}));
vi.mock("@/components/chat/ToolCallGroup.vue", () => ({
  default: { name: "ToolCallGroup", template: "<div class='stub-tools' />" },
}));
vi.mock("@/components/chat/ApprovalCard.vue", () => ({
  default: { name: "ApprovalCard", template: "<div class='stub-approval' />" },
}));

import ChatTimeline from "@/components/chat/ChatTimeline.vue";
import TaskForm from "@/components/tasks/TaskForm.vue";

/* ------------------------------- fixtures ------------------------------- */

function userMsg(id: string, createdAt: number, content = id): ChatMessage {
  return { id, role: "user", content, createdAt };
}

function toolMsg(id: string, createdAt: number): ChatMessage {
  return {
    id,
    role: "tool",
    content: "",
    createdAt,
    toolCallId: "tc-1",
    meta: { toolName: "read_file", ok: true, toolCallId: "tc-1" },
  };
}

function conclusion(patch: Partial<DiscussionConclusion> = {}): DiscussionConclusion {
  return {
    consensus: ["先补组件测试", "再改时间线"],
    disagreements: [],
    actions: ["补一个组件测试"],
    openQuestions: [],
    participation: { present: [], absent: [] },
    coveredRounds: 2,
    createdAt: 1_000,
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
    posts: [],
    conclusion: conclusion(),
    createdAt: 1_000,
    updatedAt: 1_000,
    finishedAt: 1_000,
    ...patch,
  };
}

interface BridgeOptions {
  list?: (sessionId: string) => Promise<DiscussionSummary[]>;
  details?: Record<string, Discussion | null>;
  getError?: string;
}

function stubBridge(options: BridgeOptions = {}) {
  const list = vi.fn(options.list ?? (async () => []));
  const get = vi.fn(async (id: string) => {
    if (options.getError) {
      throw new Error(options.getError);
    }
    return options.details?.[id] ?? null;
  });
  let handler: ((value: DiscussionSummary) => void) | null = null;
  const unsubscribe = vi.fn(() => {
    handler = null;
  });
  const onUpdated = vi.fn((cb: (value: DiscussionSummary) => void) => {
    handler = cb;
    return unsubscribe;
  });
  const tasks = {
    create: vi.fn(async () => ({ id: "t-created" })),
    runNow: vi.fn(async () => ({ ok: true })),
    update: vi.fn(async () => null),
  };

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
    tasks,
    workspace: { list: vi.fn(async () => []) },
  });

  return {
    list,
    get,
    tasks,
    onUpdated,
    unsubscribe,
    emit: (value: DiscussionSummary) => handler?.(value),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** TaskForm 的 Dialog/Select 是重组合件，用桩内联渲染，其余保持真实 */
const heavyStubs = {
  Loader: true,
  Dialog: { props: ["open"], template: '<div v-if="open"><slot /></div>' },
  DialogContent: true,
  DialogHeader: true,
  DialogTitle: true,
  DialogDescription: true,
  DialogFooter: true,
  Select: { template: "<div><slot /></div>" },
  SelectTrigger: { template: "<div><slot /></div>" },
  SelectValue: true,
  SelectContent: { template: "<div><slot /></div>" },
  SelectItem: true,
};

let wrapper: VueWrapper | null = null;

async function mountTimeline() {
  wrapper = mount(ChatTimeline, {
    global: { stubs: heavyStubs, renderStubDefaultSlot: true },
  });
  await flushPromises();
  return wrapper;
}

/** 渲染顺序：讨论卡（data-discussion-id）与时间线项（data-mid）按 DOM 顺序 */
function rowOrder(w: VueWrapper): string[] {
  return w
    .findAll('[data-discussion-id], .chat-item')
    .map((el) => el.attributes("data-discussion-id") ?? el.attributes("data-mid") ?? "");
}

function cardIds(w: VueWrapper): string[] {
  return w.findAll("[data-discussion-id]").map((el) => el.attributes("data-discussion-id") ?? "");
}

beforeEach(() => {
  sessionId.value = SID;
  chatState.messages.value = [];
  chatState.lastError.value = "";
  chatState.isRunning = false;
  chatState.isPreparing = false;
  chatState.pendingApproval = null;
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/* ---------------------------------- A1 ---------------------------------- */

describe("A1 出卡条件", () => {
  it("所有状态出卡，发起与失败也有可回看的入口", async () => {
    const statuses: DiscussionStatus[] = [
      "running",
      "summarizing",
      "summary_failed",
      "failed",
      "cancelled",
      "interrupted",
    ];
    const list: DiscussionSummary[] = statuses.map((status, index) =>
      summary({ id: `no-${status}`, status, finishedAt: 9_000 + index, updatedAt: 1 }),
    );
    list.push(
      summary({ id: "no-completed", status: "completed", finishedAt: undefined }),
      summary({ id: "yes-completed", status: "completed", finishedAt: 5_000 }),
      summary({ id: "yes-early", status: "summarized_early", finishedAt: 6_000 }),
    );
    stubBridge({ list: async () => list });

    const w = await mountTimeline();

    expect(cardIds(w)).toHaveLength(9);
    expect(cardIds(w)).toEqual(expect.arrayContaining(["no-running", "no-cancelled", "no-completed", "yes-completed", "yes-early"]));
  });

  it("实时发起立即出现；完成后仍只有同一张卡，取消状态也保留", async () => {
    const bridge = stubBridge();
    const w = await mountTimeline();

    bridge.emit(summary({ id: "d-live", status: "running", finishedAt: undefined }));
    bridge.emit(summary({ id: "d-live2", status: "cancelled", finishedAt: 9_000 }));
    await flushPromises();
    expect(cardIds(w)).toEqual(["d-live", "d-live2"]);

    bridge.emit(summary({ id: "d-live", status: "completed", finishedAt: 5_000 }));
    await flushPromises();
    expect(cardIds(w)).toEqual(["d-live", "d-live2"]);
    expect(w.findAll('[data-discussion-id="d-live"]')).toHaveLength(1);
  });
});

/* ---------------------------------- A2 ---------------------------------- */

describe("A2 同 id 去重与更新方向", () => {
  it("历史列表内同 id 重复：只留 updatedAt 最新的一条，卡片数 1", async () => {
    stubBridge({
      list: async () => [
        summary({ topic: "旧议题", updatedAt: 100 }),
        summary({ topic: "新议题", updatedAt: 300 }),
        summary({ topic: "中间议题", updatedAt: 200 }),
      ],
    });
    const w = await mountTimeline();

    expect(cardIds(w)).toEqual(["d1"]);
    expect(w.find('[data-testid="discussion-card"]').text()).toContain("新议题");
  });

  it("历史先到、实时后到：1 张卡，旧 updatedAt 事件被丢弃", async () => {
    const bridge = stubBridge({ list: async () => [summary({ topic: "历史", updatedAt: 200 })] });
    const w = await mountTimeline();
    expect(cardIds(w)).toEqual(["d1"]);

    bridge.emit(summary({ topic: "迟到旧事件", updatedAt: 100 }));
    await flushPromises();
    expect(cardIds(w)).toEqual(["d1"]);
    expect(w.find('[data-testid="discussion-card"]').text()).toContain("历史");

    bridge.emit(summary({ topic: "新事件", updatedAt: 300 }));
    await flushPromises();
    expect(cardIds(w)).toEqual(["d1"]);
    expect(w.find('[data-testid="discussion-card"]').text()).toContain("新事件");
  });

  it("实时先到、历史后到：同 id 旧 updatedAt 不得回滚卡片内容", async () => {
    const gate = deferred<DiscussionSummary[]>();
    const bridge = stubBridge({ list: () => gate.promise });
    const w = await mountTimeline();

    bridge.emit(summary({ topic: "实时新", updatedAt: 300 }));
    await flushPromises();
    expect(cardIds(w)).toEqual(["d1"]);

    gate.resolve([summary({ topic: "历史旧", updatedAt: 200 })]);
    await flushPromises();

    expect(cardIds(w)).toHaveLength(1);
    expect(w.find('[data-testid="discussion-card"]').text()).toContain("实时新");
  });

  it("实时事件已出的卡不被（快照更早的）历史列表整表覆盖掉", async () => {
    const gate = deferred<DiscussionSummary[]>();
    const bridge = stubBridge({ list: () => gate.promise });
    const w = await mountTimeline();

    bridge.emit(summary({ id: "d-late", topic: "刚完成的讨论", updatedAt: 500 }));
    await flushPromises();
    expect(cardIds(w)).toEqual(["d-late"]);

    gate.resolve([]);
    await flushPromises();

    expect(cardIds(w)).toEqual(["d-late"]);
  });

  it("列表请求期间发起的讨论不会错过首次状态事件", async () => {
    const bridge = stubBridge({
      list: async () => {
        bridge.emit(summary({ id: "d-start", status: "running", conclusion: null, finishedAt: undefined }));
        return [];
      },
    });

    const w = await mountTimeline();

    expect(cardIds(w)).toEqual(["d-start"]);
    expect(w.find('[data-testid="team-live-card"]').exists()).toBe(true);
  });
});

/* ---------------------------------- A3 ---------------------------------- */

describe("A3 与消息归并排序", () => {
  it("按 createdAt 升序归并，同毫秒卡片排在该消息之后", async () => {
    chatState.messages.value = [userMsg("u-1000", 1_000), userMsg("u-2000", 2_000), userMsg("u-4000", 4_000)];
    stubBridge({
      list: async () => [
        summary({ id: "d-1000", createdAt: 1_000, finishedAt: 5_000 }),
        summary({ id: "d-3000", createdAt: 3_000, finishedAt: 6_000 }),
      ],
    });

    const w = await mountTimeline();

    expect(rowOrder(w)).toEqual(["u-1000", "d-1000", "u-2000", "d-3000", "u-4000"]);
  });

  it("插入卡片不改变原有消息与工具组的相对顺序", async () => {
    chatState.messages.value = [
      userMsg("u-1000", 1_000),
      toolMsg("tool-1500", 1_500),
      userMsg("u-2500", 2_500),
    ];
    stubBridge({ list: async () => [summary({ id: "d-2000", createdAt: 2_000, finishedAt: 4_000 })] });

    const w = await mountTimeline();

    expect(rowOrder(w)).toEqual(["u-1000", "tool-1500", "d-2000", "u-2500"]);
    expect(w.get(".activity-toggle").attributes("aria-expanded")).toBe("false");
    const roles = w.findAll(".chat-item").map((el) => el.attributes("data-role"));
    expect(roles).toEqual(["user", "tools", "user"]);
  });

  it("早于首条可见消息的卡片排在最前（不参与更早消息分页）", async () => {
    chatState.messages.value = [userMsg("u-5000", 5_000)];
    stubBridge({ list: async () => [summary({ id: "d-100", createdAt: 100, finishedAt: 6_000 })] });

    const w = await mountTimeline();

    expect(rowOrder(w)).toEqual(["d-100", "u-5000"]);
  });
});

/* ---------------------------------- A4 ---------------------------------- */

describe("A4 会话隔离", () => {
  it("其它会话的实时事件被丢弃", async () => {
    const bridge = stubBridge();
    const w = await mountTimeline();

    bridge.emit(summary({ id: "d-other", sessionId: "s-other" }));
    await flushPromises();

    expect(cardIds(w)).toEqual([]);
  });

  it("切会话立即清空旧卡，且旧会话迟到的列表 / 事件不串台", async () => {
    const oldGate = deferred<DiscussionSummary[]>();
    const newGate = deferred<DiscussionSummary[]>();
    const bridge = stubBridge({
      list: (sid) => (sid === SID ? oldGate.promise : newGate.promise),
    });
    const w = await mountTimeline();

    oldGate.resolve([summary({ id: "d-old", updatedAt: 100 })]);
    await flushPromises();
    expect(cardIds(w)).toEqual(["d-old"]);

    chatState.sessionId = "s-new";
    await flushPromises();
    expect(cardIds(w)).toEqual([]);

    bridge.emit(summary({ id: "d-old-live", sessionId: SID }));
    await flushPromises();
    expect(cardIds(w)).toEqual([]);

    newGate.resolve([summary({ id: "d-new", sessionId: "s-new", updatedAt: 300 })]);
    await flushPromises();
    expect(cardIds(w)).toEqual(["d-new"]);
  });
});

/* ---------------------------------- A5 ---------------------------------- */

describe("A5 转任务只预填表单", () => {
  it("展开后点转任务：打开真实表单并预填标题/目标/来源会话，不创建不启动", async () => {
    const bridge = stubBridge({
      list: async () => [summary()],
      details: { d1: discussion() },
    });
    const w = await mountTimeline();

    await w.find('[data-testid="discussion-card-toggle"]').trigger("click");
    await flushPromises();
    await w.find('[data-testid="discussion-to-task"]').trigger("click");
    await flushPromises();

    const form = w.find('[data-testid="task-form"]');
    expect(form.exists()).toBe(true);
    expect((w.find('[data-testid="task-form-group-goal"] input').element as HTMLInputElement).value).toBe(
      "登录重构方案",
    );
    expect((w.find('[data-testid="task-form-group-goal"] textarea').element as HTMLTextAreaElement).value).toContain(
      "先补组件测试",
    );
    // 来源会话已预填时不再出现「未选来源」提示
    expect(w.find('[data-testid="task-form-origin-hint"]').exists()).toBe(false);

    expect(bridge.tasks.create).not.toHaveBeenCalled();
    expect(bridge.tasks.runNow).not.toHaveBeenCalled();
    expect(bridge.tasks.update).not.toHaveBeenCalled();
  });

  it("对照：无 prefill 的表单会显示「未选来源」提示，证明上一条断言有效", async () => {
    vi.stubGlobal("vela", { workspace: { list: vi.fn(async () => []) }, tasks: {} });
    const w = mount(TaskForm, {
      props: { open: true, prefill: null },
      global: { stubs: heavyStubs, renderStubDefaultSlot: true },
    });
    await flushPromises();

    expect(w.find('[data-testid="task-form-origin-hint"]').exists()).toBe(true);
    w.unmount();
  });
});

/* ---------------------------------- A6 ---------------------------------- */

describe("A6 不破坏现有时间线", () => {
  it("卡片无 data-mid / data-role，审批卡仍在消息之前，工具留在运行轨迹", async () => {
    chatState.pendingApproval = { id: "a1" };
    chatState.messages.value = [
      userMsg("u-1000", 1_000),
      toolMsg("tool-2000", 2_000),
      { id: "a-3000", role: "assistant", content: "done", createdAt: 3_000 } as ChatMessage,
    ];
    stubBridge({ list: async () => [summary({ id: "d-1500", createdAt: 1_500, finishedAt: 6_000 })] });

    const w = await mountTimeline();

    const card = w.find('[data-testid="discussion-card"]');
    expect(card.attributes("data-mid")).toBeUndefined();
    expect(card.attributes("data-role")).toBeUndefined();

    const order = w
      .findAll(".stub-approval, .chat-item, [data-testid='discussion-card']")
      .map(
        (el) =>
          el.attributes("data-discussion-id") ??
          el.attributes("data-mid") ??
          (el.classes().includes("stub-approval") ? "approval" : ""),
      );
    expect(order).toEqual(["approval", "u-1000", "d-1500", "a-3000"]);
  });
});

/* ---------------------------------- A7 ---------------------------------- */

describe("A7 展开才拉详情", () => {
  it("未展开不调用 get；展开调用一次并渲染详情；重复展开不再请求", async () => {
    const bridge = stubBridge({ list: async () => [summary()], details: { d1: discussion() } });
    const w = await mountTimeline();

    expect(bridge.get).not.toHaveBeenCalled();
    expect(w.find('[data-testid="discussion-detail"]').exists()).toBe(false);

    await w.find('[data-testid="discussion-card-toggle"]').trigger("click");
    await flushPromises();
    expect(bridge.get).toHaveBeenCalledTimes(1);
    expect(bridge.get).toHaveBeenCalledWith("d1");
    expect(w.find('[data-testid="discussion-detail"]').exists()).toBe(true);

    await w.find('[data-testid="discussion-card-toggle"]').trigger("click");
    await w.find('[data-testid="discussion-card-toggle"]').trigger("click");
    await flushPromises();
    expect(bridge.get).toHaveBeenCalledTimes(1);
  });

  it("get 返回空：保留卡片、隐藏详情与转任务按钮", async () => {
    const bridge = stubBridge({ list: async () => [summary()], details: { d1: null } });
    const w = await mountTimeline();

    await w.find('[data-testid="discussion-card-toggle"]').trigger("click");
    await flushPromises();

    expect(bridge.get).toHaveBeenCalledWith("d1");
    expect(w.find('[data-testid="discussion-card"]').exists()).toBe(true);
    expect(w.find('[data-testid="discussion-detail"]').exists()).toBe(false);
    expect(w.find('[data-testid="discussion-to-task"]').exists()).toBe(false);
  });

  it("get 失败：保留卡片并显示错误，不出现详情", async () => {
    stubBridge({ list: async () => [summary()], getError: "读库失败" });
    const w = await mountTimeline();

    await w.find('[data-testid="discussion-card-toggle"]').trigger("click");
    await flushPromises();

    expect(w.find('[data-testid="discussion-card"]').exists()).toBe(true);
    expect(w.find('[data-testid="discussion-detail"]').exists()).toBe(false);
    expect(w.text()).toContain("读库失败");
  });
});
