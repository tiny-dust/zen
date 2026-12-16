// 复现/回归：发送时 agent:run 失败（IPC 抛错或 {ok:false}）不得卡死运行态。
// 此前 status 停在 thinking、侧栏 sessionStatus 停在 running：后续发送全被
// isRunning 守卫静默拦进队列（表现为「发送没有任何反应」），侧栏一直转圈。
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionRecord } from "@vela/shared";

import { useChatStore } from "@/stores/chat";
import { useModelsStore } from "@/stores/models";
import { useSessionStatusStore } from "@/stores/session-status";

const agentRun = vi.fn();
const agentInsert = vi.fn();
const agentPause = vi.fn();
const agentResume = vi.fn();
const agentCancel = vi.fn();

function stubZen() {
  vi.stubGlobal("vela", {
    app: { info: vi.fn().mockResolvedValue({}) },
    agent: {
      onEvent: vi.fn(() => () => undefined),
      run: agentRun,
      insert: agentInsert,
      pause: agentPause,
      resume: agentResume,
      cancel: agentCancel,
    },
    session: {
      create: vi.fn(async (_workspaceId: string | null, id?: string) => ({
        id: id ?? "created",
        title: "新会话",
        workspaceId: null,
        draft: "",
        pinned: false,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      })),
      open: vi.fn(),
      setDraft: vi.fn(),
      rename: vi.fn(),
      setWorkspace: vi.fn(),
      setModel: vi.fn(),
      setPairMode: vi.fn(),
      setRuntimeCli: vi.fn(),
      setPhaseModel: vi.fn(),
    },
    workspace: {
      list: vi.fn().mockResolvedValue([
        {
          id: "common",
          name: "公共区",
          kind: "common",
          path: null,
          archived: false,
          pinned: false,
          sessions: [],
        },
      ]),
    },
    git: {
      info: vi.fn().mockResolvedValue({ repo: "", branch: "" }),
      status: vi.fn().mockResolvedValue(null),
    },
  });
}

let pinia: ReturnType<typeof createPinia>;

function requiredZen() {
  const zen = window.vela;
  if (!zen) throw new Error("zen API is unavailable in the test");
  return zen;
}

beforeEach(() => {
  localStorage.clear();
  pinia = createPinia();
  setActivePinia(pinia);
  stubZen();
  // 发送路径前置：模型已选中，跳过 modelsStore.refresh
  const models = useModelsStore();
  models.selection = { providerId: "p1", modelId: "m1" };
});

afterEach(() => {
  disposePinia(pinia);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("取消失联会话", () => {
  it("停止 IPC 断开也收敛为可见错误，不能保留运行锁", async () => {
    agentCancel.mockRejectedValueOnce(new Error("Agent 进程清理未确认"));
    const chat = useChatStore();
    chat.status = "thinking";
    await expect(chat.cancel()).resolves.toBeUndefined();
    expect(chat.isRunning).toBe(false);
    expect(chat.lastError).toContain("清理未确认");
  });
  it("停止失败保留清理原因，不伪装成已安全停止", async () => {
    agentCancel.mockResolvedValueOnce({ ok: false, error: "命令进程仍存活，清理未确认" });
    const chat = useChatStore();
    chat.status = "thinking";
    await chat.cancel();
    expect(chat.isRunning).toBe(false);
    expect(chat.lastError).toContain("进程仍存活");
    expect(chat.status).toBe("error");
  });
});

describe("会话模型继承与恢复", () => {
  it("禁用供应商后自动路由与会话、阶段覆盖都不再使用其模型", async () => {
    const models = useModelsStore();
    const provider = {
      id: "p1", name: "启用", protocol: "openai-chat" as const, baseUrl: "", enabled: true,
      hasApiKey: false, apiKeyMask: "", createdAt: 1, updatedAt: 1,
      models: [{ id: "m1", name: "M1", enabled: true }, { id: "off", name: "不可用", enabled: false }],
    };
    models.providers = [provider, { ...provider, id: "p2", enabled: false }];
    const chat = useChatStore();
    await chat.setSessionModel("p2", "m1");
    await chat.setPhaseModel("act", "p2", "m1");
    expect(models.routingCandidates.map((item) => [item.providerId, item.modelId])).toEqual([["p1", "m1"]]);
    expect(models.findEnabledModel("p2", "m1")).toBeNull();
    expect(chat.activeModelSelection).toEqual({ providerId: "p1", modelId: "m1" });
  });

  it("新会话继承当前会话选中的模型，并写入自身的会话记录", async () => {
    const chat = useChatStore();
    await chat.setSessionModel("p2", "m2");

    await chat.newTask();

    expect(chat.effectiveSelection).toMatchObject({ providerId: "p2", modelId: "m2" });
    expect(requiredZen().session.setModel).toHaveBeenCalledWith(chat.sessionId, "p2", "m2");
  });

  it("重启后新会话沿用上次选中的模型，而不是全局默认", async () => {
    const chat = useChatStore();
    await chat.setSessionModel("p2", "m2");
    disposePinia(pinia);
    pinia = createPinia();
    setActivePinia(pinia);
    useModelsStore().selection = { providerId: "p1", modelId: "m1" };

    expect(useChatStore().effectiveSelection).toMatchObject({ providerId: "p2", modelId: "m2" });
  });

  it("打开已有会话时恢复该会话自己的模型，不沿用上一会话", async () => {
    const chat = useChatStore();
    await chat.setSessionModel("p2", "m2");
    const previous: SessionRecord = {
      id: "older-session",
      title: "旧会话",
      workspaceId: null,
      draft: "",
      pinned: false,
      archived: false,
      modelProviderId: "p3",
      modelId: "m3",
      createdAt: 1,
      updatedAt: 1,
    };
    vi.mocked(requiredZen().session.open).mockResolvedValueOnce({ session: previous, messages: [] });

    await chat.loadSession(previous);

    expect(chat.effectiveSelection).toMatchObject({ providerId: "p3", modelId: "m3" });
  });
});

describe("send 运行启动失败复位", () => {
  it("agent.run 抛错：运行态复位、错误可见，且可再次发送（不被拦进队列）", async () => {
    const chat = useChatStore();
    const sessionStatus = useSessionStatusStore();

    agentRun.mockRejectedValueOnce(new Error("database is locked"));
    chat.input = "第一条消息";
    await chat.send();

    expect(chat.isRunning).toBe(false);
    expect(chat.status).toBe("error");
    expect(chat.lastError).toContain("database is locked");
    expect(sessionStatus.get(chat.sessionId)).toBe("error");

    // 第二次发送必须真正触发 agent.run，而不是静默进队列
    agentRun.mockResolvedValueOnce({ ok: true });
    chat.input = "第二条消息";
    await chat.send();
    expect(agentRun).toHaveBeenCalledTimes(2);
    expect(chat.queuedMessages).toHaveLength(0);
  });

  it("agent.run 返回 {ok:false}：侧栏运行态落 error，不再停在 running", async () => {
    const chat = useChatStore();
    const sessionStatus = useSessionStatusStore();

    agentRun.mockResolvedValueOnce({ ok: false, error: "session not found" });
    chat.input = "失败的发送";
    await chat.send();

    expect(chat.isRunning).toBe(false);
    expect(sessionStatus.get(chat.sessionId)).toBe("error");
    expect(chat.lastError).toBe("session not found");
  });
});

describe("发送准备态按会话隔离", () => {
  it("首发补建会话尚未完成时立即反馈，切到 B 后不把 A 的准备态或结果写给 B", async () => {
    const chat = useChatStore();
    const oldId = chat.sessionId;
    let completeCreate: ((record: SessionRecord) => void) | undefined;
    await chat.setPhaseModel("plan", "p1", "a-plan");
    await chat.setSessionRuntimeCli("codex");
    vi.mocked(requiredZen().session.create).mockImplementationOnce(
      () => new Promise((resolve) => { completeCreate = resolve; }),
    );

    chat.input = "A 的消息";
    const firstSend = chat.send();
    expect(chat.persistedSessionId).toBe("");
    expect(chat.isPreparing).toBe(true);
    expect(chat.canSend).toBe(false);
    expect(chat.messages).toHaveLength(0);

    const secondSend = chat.send();
    const other: SessionRecord = {
      id: "session-b",
      title: "B",
      workspaceId: null,
      draft: "",
      pinned: false,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    vi.mocked(requiredZen().session.open).mockResolvedValueOnce({ session: other, messages: [] });
    await chat.loadSession(other);
    expect(chat.isPreparing).toBe(false);

    chat.input = "B 的消息";
    agentRun.mockResolvedValueOnce({ ok: true });
    await chat.send();
    expect(agentRun).toHaveBeenCalledTimes(1);
    expect(agentRun.mock.calls[0]?.[0]).toMatchObject({ sessionId: other.id, userMessage: "B 的消息" });

    expect(chat.persistedSessionId).toBe(other.id);
    completeCreate?.({ ...other, id: oldId });
    await Promise.all([firstSend, secondSend]);
    expect(chat.persistedSessionId).toBe(other.id);
    expect(requiredZen().session.setPhaseModel).toHaveBeenCalledWith(oldId, "plan", "p1", "a-plan");
    expect(requiredZen().session.setRuntimeCli).toHaveBeenCalledWith(oldId, "codex");
    expect(requiredZen().session.setPairMode).not.toHaveBeenCalled();
    expect(agentRun).toHaveBeenCalledTimes(1);
    expect(chat.sessionId).toBe(other.id);
    expect(chat.isPreparing).toBe(false);
  });

  it("A 的 run 在后台启动失败时，只更新 A 的侧栏状态", async () => {
    const chat = useChatStore();
    const sessionStatus = useSessionStatusStore();
    let failRun: ((result: { ok: false; error: string }) => void) | undefined;
    agentRun.mockImplementationOnce(
      () => new Promise((resolve) => { failRun = resolve; }),
    );
    chat.input = "A 的消息";
    const firstSend = chat.send();
    await vi.waitFor(() => expect(agentRun).toHaveBeenCalledTimes(1));
    const oldId = chat.sessionId;

    const other: SessionRecord = {
      id: "session-b",
      title: "B",
      workspaceId: null,
      draft: "",
      pinned: false,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    vi.mocked(requiredZen().session.open).mockResolvedValueOnce({ session: other, messages: [] });
    await chat.loadSession(other);
    failRun?.({ ok: false, error: "A failed" });
    await firstSend;

    expect(sessionStatus.get(oldId)).toBe("error");
    expect(chat.sessionId).toBe(other.id);
    expect(chat.status).toBe("idle");
    expect(chat.lastError).toBe("");
  });
});

describe("insertQueued 启动失败复位", () => {
  it("agent.insert 抛错：insertActive 复位、消息退回队首", async () => {
    const chat = useChatStore();

    // 先造一个运行中的会话（isRunning=true 才允许插入执行）
    agentRun.mockResolvedValue({ ok: true });
    chat.input = "长任务";
    await chat.send();
    expect(chat.isRunning).toBe(true);

    chat.input = "插入的消息";
    await chat.send();
    expect(chat.queuedMessages).toHaveLength(1);
    const queued = chat.queuedMessages[0];
    expect(queued?.text).toBe("插入的消息");
    if (!queued) {
      throw new Error("队列应有一条插入消息");
    }

    agentInsert.mockRejectedValueOnce(new Error("bridge 挂了"));
    await chat.insertQueued(queued.id);

    expect(chat.insertActive).toBe(false);
    expect(chat.queuedMessages).toHaveLength(1);
    expect(chat.queuedMessages[0]?.text).toBe("插入的消息");
    expect(chat.lastError).toContain("bridge 挂了");
  });
});

describe("专家模式开关", () => {
  it("默认关闭，切换后按会话记忆并随本轮任务发送", async () => {
    const chat = useChatStore();
    expect(chat.expertMode).toBe(false);

    chat.setExpertMode(true);
    expect(chat.expertMode).toBe(true);
    expect(JSON.parse(localStorage.getItem("zen.expertMode") ?? "{}")).toEqual({
      [chat.sessionId]: true,
    });

    agentRun.mockResolvedValue({ ok: true });
    await chat.send("把页面和接口一起改了");
    expect(agentRun.mock.calls[0]?.[0]).toMatchObject({ expertMode: true });
  });

  it("关闭后本轮不再带专家模式，其它会话互不影响", async () => {
    const chat = useChatStore();
    chat.setExpertMode(true);
    const first = chat.sessionId;

    await chat.newTask();
    expect(chat.sessionId).not.toBe(first);
    expect(chat.expertMode).toBe(false);

    agentRun.mockResolvedValue({ ok: true });
    await chat.send("只改一个函数");
    expect(agentRun.mock.calls.at(-1)?.[0]).toMatchObject({ expertMode: false });

    chat.setExpertMode(false);
    expect(JSON.parse(localStorage.getItem("zen.expertMode") ?? "{}")).toEqual({
      [first]: true,
    });
  });
});

describe("终态兜底：作废挂起问询", () => {
  it("会话进入 done 后清空问询与暂存回答", async () => {
    const chat = useChatStore();
    chat.pendingAsks = [
      { askId: "a1", question: "怎么插入？", options: [] },
    ] as never;
    chat.askAnswers = { a1: "草稿回答" } as never;
    expect(chat.pendingAsk).not.toBeNull();

    useSessionStatusStore().set(chat.sessionId, "done");
    await Promise.resolve();
    await Promise.resolve();

    expect(chat.pendingAsks).toHaveLength(0);
    expect(chat.pendingAsk).toBeNull();
    expect(chat.askAnswers).toEqual({});
  });
});

describe("暂停反馈", () => {
  it("主进程接受请求但未发暂停事件时，超时后可以重试", async () => {
    vi.useFakeTimers();
    const chat = useChatStore();
    chat.status = "thinking";
    agentPause.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: true });
    await chat.pause();
    expect(chat.statusText).toContain("正在暂停");
    await vi.advanceTimersByTimeAsync(6000);
    expect(chat.statusText).toContain("暂停未确认");
    await chat.pause();
    expect(agentPause).toHaveBeenCalledTimes(2);
    chat.handleStreamEvent({ type: "status", sessionId: chat.sessionId, status: "paused" });
    const confirmed = chat.statusText;
    await vi.advanceTimersByTimeAsync(6000);
    expect(chat.isPaused).toBe(true);
    expect(chat.statusText).toBe(confirmed);
  });

  it("暂停请求失败时显示错误，保留真实运行状态并允许重新暂停", async () => {
    const chat = useChatStore();
    chat.status = "thinking";
    agentPause.mockRejectedValueOnce(new Error("无法暂停")).mockResolvedValueOnce({ ok: true });
    await expect(chat.pause()).resolves.toBeUndefined();
    expect(chat.statusText).toContain("无法暂停");
    expect(chat.isRunning).toBe(true);
    await chat.pause();
    expect(agentPause).toHaveBeenCalledTimes(2);
  });

  it("切换会话后，旧暂停错误不会停止新会话，也不会占用新会话的暂停请求", async () => {
    const chat = useChatStore();
    chat.status = "thinking";
    let release!: () => void;
    agentPause.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ ok: false, error: "session not running" });
    })).mockResolvedValueOnce({ ok: true });
    const first = chat.pause();
    await chat.newTask();
    chat.status = "thinking";
    await chat.pause();
    release();
    await first;
    expect(agentPause).toHaveBeenCalledTimes(2);
    expect(chat.status).toBe("thinking");
    expect(useSessionStatusStore().get(chat.sessionId)).toBe("running");
  });

  it("恢复失败给出反馈，主进程已无任务时退出暂停", async () => {
    const chat = useChatStore();
    chat.isPaused = true;
    chat.status = "paused";
    agentResume.mockRejectedValueOnce(new Error("恢复失败")).mockResolvedValueOnce({ ok: false, error: "session not running" });
    await expect(chat.resume()).resolves.toBeUndefined();
    expect(chat.statusText).toContain("恢复失败");
    expect(chat.isPaused).toBe(true);
    await chat.resume();
    expect(chat.isPaused).toBe(false);
    expect(chat.status).toBe("idle");
    expect(useSessionStatusStore().get(chat.sessionId)).toBe("done");
  });

  it("点一次即有反馈，重复点击不重复发请求", async () => {
    const chat = useChatStore();
    agentRun.mockResolvedValueOnce({ ok: true });
    // 造出运行态：send 后 status 进入 thinking（run mock 立即返回，这里手动置位）
    chat.input = "长任务";
    await chat.send();
    chat.isPaused = false;
    expect(agentPause).not.toHaveBeenCalled();

    let release: (value: { ok: boolean }) => void = () => undefined;
    agentPause.mockImplementationOnce(
      () => new Promise((resolve) => {
        release = resolve;
      }),
    );
    // 运行中才允许暂停：用 pause 直接验证在途去重
    const first = chat.pause();
    const second = chat.pause();
    expect(agentPause).toHaveBeenCalledTimes(1);
    release({ ok: true });
    await Promise.all([first, second]);
  });
});
