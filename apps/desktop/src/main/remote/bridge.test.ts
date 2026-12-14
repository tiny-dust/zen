import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  AgentStreamEvent,
  RemoteWorkAutoAdvance,
  RemoteWorkMemoryList,
  RemoteWorkMemorySaveInput,
  RemoteWorkMemorySaveResult,
  Task,
  TaskListResult,
  TaskPlanState,
  WorkItem,
  WorkItemKind,
  WorkspaceGroup,
} from "@vela/shared";
import {
  REMOTE_ACTION_TIERS,
  RemoteBridge,
  type RemoteCatalog,
  type RemoteDeps,
  type WorkSessionRunState,
} from "./bridge";

const task: Task = {
  id: "t1", title: "整理日志", goal: "把日志按天切片",
  trigger: { kind: "manual" }, executor: { kind: "agent", tools: ["read"], model: null },
  grant: { level: 1, paths: ["/Users/reynold/secret-dir"], grantedAt: 1 },
  budget: { maxRetries: 5 }, acceptance: "user", dependsOn: ["t0"],
  status: "idle", enabled: true, gen: 0, retryCount: 0, consecutiveFailures: 0, createdAt: 1, updatedAt: 2,
};
const planState: TaskPlanState = {
  needPlan: true, status: "pending", attemptId: "a1", markdown: "1. 读取昨天日志",
  contractFingerprint: "fp1", blockedReason: "plan_not_approved",
};

const session = {
  id: "s1", title: "聊天", workspaceId: "common", archived: false,
  draft: "private draft", pinned: false, createdAt: 1, updatedAt: 2,
};
const group: WorkspaceGroup = {
  id: "common", name: "公共区", path: null, kind: "common",
  pinned: false, archived: false, createdAt: 1, sessions: [session],
};

/** 飞书收集任务：workspacePath 与来源 url 都在，用来验证投影确实被剔除 */
function workItem(patch: Partial<WorkItem> = {}): WorkItem {
  return {
    id: "w1", title: "补齐登录单测", goal: "为登录模块补单测", status: "todo",
    ownerName: "张三", dueAt: 100, projectHint: "zen", workspacePath: "/Users/reynold/secret-dir",
    sessionId: null, blockedReason: null, kind: "code", confirmReason: null,
    firstSeenAt: 1, lastSeenAt: 2,
    sources: [{ id: "src1", kind: "chat", sourceId: "om_1", sourceName: "项目群", authorName: "李四",
      sentAt: 3, excerpt: "看 /Users/reynold/secret-dir/a.ts 补一下", url: "https://example.test/x?token=t" }],
    ...patch,
  };
}

class FakeSocket extends EventTarget {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  send(value: string) { this.sent.push(JSON.parse(value)); }
  message(value: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
}

describe("RemoteBridge", () => {
  let dir: string;
  let bridge: RemoteBridge;
  let sockets: FakeSocket[];
  let connect: ReturnType<typeof vi.fn<(url: string) => WebSocket>>;
  let busy: boolean;
  let groups: WorkspaceGroup[];
  let lookup: RemoteDeps["getSession"];
  let sendEvent: (event: AgentStreamEvent) => void;
  let finish: () => void;
  let resolveAskResult: boolean;
  let resolveAsk: Mock<(id: string, askId: string, answer: string) => boolean>;
  let catalog: RemoteCatalog;
  let listCatalog: Mock<() => Promise<RemoteCatalog>>;
  let setSessionModel: Mock<(sessionId: string, providerId: string, modelId: string) => void>;
  let createSessionCalls: string[];
  let taskDetail: { task: Task } | null;
  let taskPlanState: TaskPlanState | null;
  let startResult: { ok: boolean; error?: string };
  let acceptResult: Task | null;
  let listTasks: Mock<() => TaskListResult>;
  let getTaskDetail: Mock<(id: string) => { task: Task } | null>;
  let getTaskPlanState: Mock<(id: string) => TaskPlanState | null>;
  let runTaskNow: Mock<(id: string) => { ok: boolean; error?: string }>;
  let acceptTask: Mock<(id: string) => Task | null>;
  let archiveSession: Mock<(id: string) => void>;
  let contextWindowTokens: Mock<() => Promise<number | null>>;
  let workItems: WorkItem[];
  let workOwner: string | null;
  let workRuns: Record<string, WorkSessionRunState | null>;
  let workAuto: RemoteWorkAutoAdvance;
  let listWorkItemPage: Mock<RemoteDeps["listWorkItemPage"]>;
  let completeWorkItem: Mock<RemoteDeps["completeWorkItem"]>;
  let setWorkItemKind: Mock<RemoteDeps["setWorkItemKind"]>;
  let deleteWorkItem: Mock<RemoteDeps["deleteWorkItem"]>;
  let listWorkMemory: Mock<RemoteDeps["listWorkMemory"]>;
  let saveWorkMemory: Mock<RemoteDeps["saveWorkMemory"]>;
  let removeWorkMemory: Mock<RemoteDeps["removeWorkMemory"]>;
  let workMemory: RemoteWorkMemoryList;
  let workMemorySaveResult: RemoteWorkMemorySaveResult;
  const continueChat = vi.fn((_id: string, _text: string, send: (event: AgentStreamEvent) => void, onFinished: () => void) => {
    sendEvent = send;
    finish = onFinished;
    return { ok: true, sessionId: "s1" };
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "zen-remote-test-"));
    sockets = [];
    createSessionCalls = [];
    busy = false;
    groups = [group];
    lookup = (id) => id === "s1" ? {
      session, messages: [{ id: "m1", role: "assistant", content: "hello", createdAt: 2,
        meta: { token: "NEVER_SEND" }, reasoning: "NEVER_SEND" }], taskLists: [],
    } : undefined;
    continueChat.mockClear();
    resolveAskResult = true;
    resolveAsk = vi.fn(() => resolveAskResult);
    catalog = {
      models: [{ providerId: "p", modelId: "m", label: "模型 M", providerName: "供应商 P" }],
      skills: [{ name: "coder", description: "写代码" }],
      tools: [{ server: "fs", name: "read", description: "读文件" }],
    };
    listCatalog = vi.fn(async () => catalog);
    setSessionModel = vi.fn();
    taskDetail = { task };
    taskPlanState = planState;
    startResult = { ok: true };
    acceptResult = task;
    listTasks = vi.fn(() => ({ tasks: [task], queue: {} }));
    getTaskDetail = vi.fn((id: string) => (id === "t1" ? taskDetail : null));
    getTaskPlanState = vi.fn((id: string) => (id === "t1" ? taskPlanState : null));
    runTaskNow = vi.fn(() => startResult);
    acceptTask = vi.fn(() => acceptResult);
    archiveSession = vi.fn();
    contextWindowTokens = vi.fn(async () => null);
    workItems = [workItem()];
    workOwner = "ou_self";
    workRuns = { s1: null };
    workAuto = { autoAdvance: true, hasWorkspace: true, collecting: false,
      lastRun: { at: 5, ok: true, itemsNew: 2, error: null }, dayPolicyNote: null };
    // 游标透传：非法游标（"invalid"）由 deps 回 ok:false，其余按当前 data 返回一页
    listWorkItemPage = vi.fn((_owner: string, input: { cursor?: string; limit?: number }) =>
      input.cursor === "invalid"
        ? { ok: false as const, reason: "invalid_cursor" as const }
        : { ok: true as const, items: workItems, nextCursor: null },
    ) as Mock<RemoteDeps["listWorkItemPage"]>;
    // 写操作桩：只认 w1 / m1，其余按「他人或不存在的 id」处理
    workMemory = {
      entries: [{ id: "m1", projectName: "zen", aliases: ["Vela"], currentVersion: "dev/0.6.2",
        enabled: true, dirToken: "0123456789abcdef", dirLabel: "zen" }],
      roots: [{ token: "fedcba9876543210", label: "",
        children: [{ token: "0123456789abcdef", label: "zen" }] }],
    };
    workMemorySaveResult = { ok: true, entry: workMemory.entries[0]! };
    completeWorkItem = vi.fn((_owner: string, id: string) => id === "w1");
    setWorkItemKind = vi.fn((_owner: string, id: string, _kind: WorkItemKind) => id === "w1");
    deleteWorkItem = vi.fn((_owner: string, id: string) => id === "w1");
    listWorkMemory = vi.fn((_owner: string) => workMemory);
    saveWorkMemory = vi.fn((_owner: string, _input: RemoteWorkMemorySaveInput) => workMemorySaveResult);
    removeWorkMemory = vi.fn((_owner: string, id: string) => id === "m1");
    connect = vi.fn((_url: string): WebSocket => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
    bridge = new RemoteBridge({
      file: join(dir, "remote-device.json"), broadcast: vi.fn(),
      connect, listGroups: () => groups,
      getSession: (id) => lookup(id),
      createSession: (workspaceId) => {
        createSessionCalls.push(workspaceId);
        return { ...session, workspaceId };
      },
      isBusy: () => busy, resolveAsk, continueChat, listCatalog, setSessionModel,
      listTasks, getTaskDetail, getTaskPlanState, runTaskNow, acceptTask, archiveSession,
      contextWindowTokens,
      readWorkOwner: async () => workOwner,
      listWorkItemPage,
      getWorkItem: (owner, id) =>
        owner === workOwner ? (workItems.find((item) => item.id === id) ?? null) : null,
      workAutoAdvance: () => workAuto,
      workSessionRunState: (id) => workRuns[id] ?? null,
      completeWorkItem,
      setWorkItemKind,
      deleteWorkItem,
      listWorkMemory,
      saveWorkMemory,
      removeWorkMemory,
    });
  });
  afterEach(async () => {
    bridge.shutdown();
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  async function ready(access: "view" | "operate" = "view") {
    await bridge.start();
    await bridge.setConfig({ enabled: true, relayUrl: "wss://example.test", deviceName: "My Mac" });
    if (access !== "view") await bridge.setAccess(access);
    const socket = sockets.at(-1)!;
    socket.open();
    socket.message({ type: "ready" });
    return socket;
  }

  /** sessions.get 现在要读真实模型窗口（异步），等回包到达后再断言。 */
  async function requestSnapshot<T = { ok: boolean; data: Record<string, unknown> }>(
    socket: FakeSocket,
    frame: Record<string, unknown>,
  ): Promise<T> {
    socket.message(frame);
    await vi.waitFor(() => {
      expect(socket.sent.at(-1)).toMatchObject({ id: frame.id });
    });
    return socket.sent.at(-1) as T;
  }

  it("默认离线，密钥只落本地 0600 文件，禁用时不建连接", async () => {
    const config = await bridge.start();
    expect(config).toMatchObject({ enabled: false, relayUrl: "", status: "disabled" });
    expect(JSON.stringify(config)).not.toContain("secret");
    expect(connect).not.toHaveBeenCalled();
    const saved = JSON.parse(await readFile(join(dir, "remote-device.json"), "utf8"));
    expect(saved.secret).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== "win32") expect((await stat(join(dir, "remote-device.json"))).mode & 0o777).toBe(0o600);
    await expect(bridge.setConfig({ enabled: true, relayUrl: "ws://example.test" })).rejects.toThrow("wss://");
    await expect(bridge.setConfig({ relayUrl: "wss://user:pass@example.test" })).rejects.toThrow("wss://");
  });

  it("迁移旧配置时只清理废弃账号，不改动设备身份和中继配置", async () => {
    const file = join(dir, "remote-device.json");
    const identity = { enabled: true, relayUrl: "wss://example.test", deviceId: "registered", secret: "a".repeat(64), deviceName: "My Mac" };
    await writeFile(file, JSON.stringify({ ...identity, username: "legacy-user", password: "legacy-test-password" }), { mode: 0o600 });
    const config = await bridge.start();
    expect(config).toEqual({ enabled: true, relayUrl: identity.relayUrl, deviceId: identity.deviceId, deviceName: identity.deviceName, access: "view", status: "connecting" });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(identity);
    expect(await readdir(dir)).toEqual(["remote-device.json"]);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    sockets[0]!.open();
    expect(sockets[0]!.sent[0]).toEqual({ type: "hello", deviceId: identity.deviceId, secret: identity.secret, name: identity.deviceName });
    await expect(bridge.setConfig({ password: "legacy-test-password" })).rejects.toThrow("无效的远程设置");
  });

  it("ready 前拒绝 RPC，hello 仅带设备凭据，之后接受八位配对码", async () => {
    await bridge.start();
    await bridge.setConfig({ enabled: true, relayUrl: "wss://example.test", deviceName: "My Mac" });
    expect(connect).toHaveBeenCalledWith("wss://example.test/ws/device");
    const socket = sockets[0]!;
    socket.open();
    expect(socket.sent[0]).toEqual({ type: "hello", deviceId: bridge.getConfig().deviceId, name: "My Mac", secret: expect.stringMatching(/^[0-9a-f]{64}$/) });
    socket.message({ type: "request", id: "early", action: "sessions.list" });
    expect(socket.sent).toHaveLength(1);
    await expect(bridge.requestPairCode()).rejects.toThrow();
    socket.message({ type: "ready" });
    const pending = bridge.requestPairCode();
    expect(socket.sent.at(-1)).toEqual({ type: "pair.request" });
    await expect(bridge.requestPairCode()).rejects.toThrow("进行中");
    await expect(bridge.revoke()).rejects.toThrow("进行中");
    const expiresAt = Date.now() + 60_000;
    socket.message({ type: "pair.code", code: "123456", expiresAt });
    socket.message({ type: "pair.code", code: "01234567", expiresAt: Date.now() - 1 });
    socket.message({ type: "pair.code", code: "00123456", expiresAt });
    await expect(pending).resolves.toEqual({ code: "00123456", expiresAt });
  });

  it("配对超时后重新连接，旧连接的回包不会满足新请求", async () => {
    vi.useFakeTimers();
    const socket = await ready();
    const timeout = expect(bridge.requestPairCode()).rejects.toThrow("配对请求超时");
    await vi.advanceTimersByTimeAsync(15_000);
    await timeout;
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    await vi.advanceTimersByTimeAsync(1_000);
    const fresh = sockets[1]!;
    fresh.open();
    fresh.message({ type: "ready" });
    const pending = bridge.requestPairCode();
    const expiresAt = Date.now() + 60_000;
    socket.message({ type: "pair.code", code: "11112222", expiresAt });
    fresh.message({ type: "pair.code", code: "00001111", expiresAt });
    await expect(pending).resolves.toEqual({ code: "00001111", expiresAt });
  });

  it("只处理明确的会话 RPC，快照去敏感字段且限制消息长度", async () => {
    const socket = await ready();
    socket.message({ type: "request", id: "list", action: "sessions.list" });
    expect(socket.sent.at(-1)).toMatchObject({ type: "response", id: "list", ok: true });
    expect(JSON.stringify(socket.sent.at(-1))).not.toContain("private draft");
    const snapshot = await requestSnapshot(socket, {
      type: "request", id: "get", action: "sessions.get", sessionId: "s1",
    });
    expect(snapshot).toMatchObject({ id: "get", ok: true, data: { messages: [{ content: "hello" }] } });
    expect(JSON.stringify(snapshot)).not.toContain("NEVER_SEND");
    socket.message({ type: "request", id: "bad", action: "agent.approve", sessionId: "s1" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "bad", ok: false });
    socket.message({ type: "request", id: "missing", action: "sessions.get", sessionId: "unknown" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "missing", ok: false });
    socket.message({ type: "request", id: "oversize", action: "message.send", sessionId: "s1", text: "a".repeat(8_001) });
    expect(socket.sent.at(-1)).toMatchObject({ id: "oversize", ok: false });
    expect(continueChat).not.toHaveBeenCalled();
  });

  it("忙态/连续发送拒绝并发，只转发白名单事件", async () => {
    const socket = await ready("operate");
    socket.message({ type: "watch", sessionIds: ["s1"] });
    busy = true;
    socket.message({ type: "request", id: "busy", action: "message.send", sessionId: "s1", text: "hello" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "busy", ok: false, error: "session busy" });
    busy = false;
    socket.message({ type: "request", id: "first", action: "message.send", sessionId: "s1", text: "hello" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "first", ok: true });
    socket.message({ type: "request", id: "second", action: "message.send", sessionId: "s1", text: "hello" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "second", ok: false, error: "session busy" });
    sendEvent({ type: "tool_progress", sessionId: "s1", event: { toolName: "runTerminal", outputTail: "SECRET" } } as AgentStreamEvent);
    sendEvent({ type: "delta", sessionId: "s1", text: "a".repeat(3_000) });
    sendEvent({ type: "status", sessionId: "s1", status: "answering" });
    sendEvent({ type: "done", sessionId: "s1", reason: "stop" });
    expect(JSON.stringify(socket.sent)).not.toContain("SECRET");
    const events = socket.sent.filter((frame) => frame.type === "event");
    expect(events.filter((frame) => (frame.event as { type: string }).type === "delta")
      .map((frame) => (frame.event as { text: string }).text).join("")).toBe("a".repeat(3_000));
    sendEvent({ type: "delta", sessionId: "s1", text: `${"a".repeat(2_047)}😀尾` });
    const unicodeParts = socket.sent.filter((frame) => frame.type === "event" && (frame.event as { type: string }).type === "delta")
      .slice(-2).map((frame) => (frame.event as { text: string }).text);
    expect(unicodeParts.join("")).toBe(`${"a".repeat(2_047)}😀尾`);
    expect(events.at(-2)).toMatchObject({ event: { type: "status", status: "answering" } });
    expect(events.at(-1)).toMatchObject({ event: { type: "done" } });
    finish();
    socket.message({ type: "request", id: "third", action: "message.send", sessionId: "s1", text: "again" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "third", ok: true });
  });

  it("配对频率限制立即失败，不等待超时也不断开设备", async () => {
    const socket = await ready();
    const pending = bridge.requestPairCode();
    socket.message({ type: "error", error: "pairing rate limited" });
    await expect(pending).rejects.toThrow("频繁");
    expect(bridge.getConfig().status).toBe("connected");
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it("响应保留最近消息且不超过 relay 的单帧限制", async () => {
    const socket = await ready();
    lookup = () => ({ session, taskLists: [], messages: Array.from({ length: 100 }, (_, i) => ({
      id: `m${i}`, role: "assistant" as const, content: "聊".repeat(8_000), createdAt: i,
    })) });
    groups = [{ ...group, sessions: Array.from({ length: 100 }, (_, i) => ({ ...session, id: `s${i}`, title: "聊".repeat(200) })) }];
    socket.message({ type: "request", id: "list", action: "sessions.list" });
    const list = socket.sent.at(-1)!;
    expect(list.ok).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(list))).toBeLessThan(32_768);
    const detail = await requestSnapshot<{ ok: boolean; data: { messages: Array<{ id: string }> } }>(socket, {
      type: "request", id: "get", action: "sessions.get", sessionId: "s1",
    });
    expect(detail.ok).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(detail))).toBeLessThan(32_768);
    expect((detail.data as { messages: Array<{ id: string }> }).messages.at(-1)?.id).toBe("m99");
  });

  it("无损分页长消息、Unicode 和归档历史，保留旧数字游标", async () => {
    const socket = await ready();
    const long = `${"中\\\"".repeat(15_000)}😀尾`;
    lookup = () => ({ session: { ...session, archived: true }, taskLists: [], messages: [
      { id: "old", role: "user", content: "早期提问", createdAt: 1 },
      { id: "private", role: "tool", content: "NEVER_SEND", createdAt: 2 },
      { id: "large", role: "assistant", content: long, reasoning: "NEVER_SEND", createdAt: 3 },
    ] });
    let cursor: string | undefined;
    let reconstructed = "";
    let previousOffset = long.length;
    let sawOld = false;
    const seen = new Set<string>();
    for (let page = 0; page < 100; page++) {
      const frame = await requestSnapshot(socket, { type: "request", id: `page${page}`,
        action: "sessions.get", sessionId: "s1", ...(cursor ? { cursor } : {}) });
      expect(frame.ok).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(32_768);
      expect(JSON.stringify(frame)).not.toContain("NEVER_SEND");
      const detail = frame.data as { messages: Array<{ id: string; content: string; offset: number; totalLength: number }>; nextCursor: string | null };
      const chunk = detail.messages.find((item) => item.id === "large");
      if (chunk) {
        expect(chunk.totalLength).toBe(long.length);
        expect(chunk.offset + chunk.content.length).toBe(previousOffset);
        expect(chunk.content).not.toMatch(/^[\uDC00-\uDFFF]/);
        reconstructed = chunk.content + reconstructed;
        previousOffset = chunk.offset;
      }
      if (detail.messages.some((item) => item.id === "old")) sawOld = true;
      if (!detail.nextCursor) break;
      expect(seen.has(detail.nextCursor)).toBe(false);
      seen.add(detail.nextCursor);
      cursor = detail.nextCursor;
    }
    expect(reconstructed).toBe(long);
    expect(previousOffset).toBe(0);
    expect(sawOld).toBe(true);
    const legacy = await requestSnapshot(socket, { type: "request", id: "legacy", action: "sessions.get",
      sessionId: "s1", cursor: "1" });
    expect(legacy).toMatchObject({ ok: true, data: { messages: [{ id: "old", content: "早期提问" }] } });
    socket.message({ type: "request", id: "invalid", action: "sessions.get", sessionId: "s1", cursor: "2:999999" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "invalid", ok: false, error: "invalid cursor" });
  });

  it("只把已 watch 会话的问询透传给 App，并同步回答/过期/结束", async () => {
    const socket = await ready("operate");
    // 先发一条消息拿到该连接的 send 回调，再立刻释放会话锁。
    socket.message({ type: "request", id: "seed", action: "message.send", sessionId: "s1", text: "seed" });
    finish();
    sendEvent({ type: "ask_user", sessionId: "s1", question: { askId: "a1", toolCallId: "t1",
      question: "选哪个？", options: [{ label: "A", priority: "recommended" }, "B"], multiSelect: true, allowFreeText: false } });
    // 未 watch 也要转发问询：手机靠自己订阅不到别的会话，但通知栏必须收到。
    expect(socket.sent.some((frame) => frame.type === "ask")).toBe(true);
    socket.sent.length = 0;
    socket.message({ type: "watch", sessionIds: ["s1"] });
    sendEvent({ type: "ask_user", sessionId: "s1", question: { askId: "a1", toolCallId: "t1",
      question: "选哪个？", options: [{ label: "A", priority: "recommended" }, "B"], multiSelect: true, allowFreeText: false } });
    expect(socket.sent.at(-1)).toEqual({ type: "ask", sessionId: "s1", ask: {
      askId: "a1", question: "选哪个？", options: ["A", "B"], allowFreeText: false, multiple: true, createdAt: expect.any(Number) } });

    socket.message({ type: "request", id: "answer", action: "ask.answer", sessionId: "s1", askId: "a1", answer: "A" });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toEqual({ type: "response", id: "answer", ok: true }));
    expect(resolveAsk).toHaveBeenCalledWith("s1", "a1", "A");
    sendEvent({ type: "ask_resolved", sessionId: "s1", askId: "a1", toolCallId: "t1", answer: "A" });
    expect(socket.sent.at(-1)).toEqual({ type: "ask.resolved", sessionId: "s1", askId: "a1", reason: "answered" });

    // 已回答的 askId 再次提交：明确报错，且不再喂给 Agent。
    resolveAsk.mockClear();
    socket.message({ type: "request", id: "again", action: "ask.answer", sessionId: "s1", askId: "a1", answer: "B" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "again", ok: false, error: "ask expired" });
    expect(resolveAsk).not.toHaveBeenCalled();

    // 桌面已回答但 Agent 侧已不在待答集合：回过期并让手机同步收起。
    sendEvent({ type: "ask_user", sessionId: "s1", question: { askId: "a2", toolCallId: "t2",
      question: "继续？", options: [], allowFreeText: true } });
    resolveAskResult = false;
    socket.message({ type: "request", id: "stale", action: "ask.answer", sessionId: "s1", askId: "a2", answer: "继续" });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ id: "stale", ok: false }));
    expect(socket.sent.at(-2)).toEqual({ type: "ask.resolved", sessionId: "s1", askId: "a2", reason: "expired" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "stale", ok: false, error: "ask expired" });

    // 会话结束仍在待答：按 cancelled 通知，再发 done。
    resolveAskResult = true;
    sendEvent({ type: "ask_user", sessionId: "s1", question: { askId: "a3", toolCallId: "t3",
      question: "结束前最后一个问题", options: ["是"], allowFreeText: true } });
    sendEvent({ type: "done", sessionId: "s1", reason: "cancelled" });
    expect(socket.sent.at(-2)).toEqual({ type: "ask.resolved", sessionId: "s1", askId: "a3", reason: "cancelled" });
    expect(socket.sent.at(-1)).toMatchObject({ type: "event", event: { type: "done" } });
  });

  it("目录 RPC 只回白名单字段并短时缓存", async () => {
    const socket = await ready();
    catalog = {
      models: [{ providerId: "p", modelId: "m", label: "M", providerName: "P", apiKey: "NEVER_SEND" } as never],
      skills: [{ name: "coder", description: "写法", body: "NEVER_SEND" } as never],
      tools: [{ server: "fs", name: "read", description: "读", inputSchema: { secret: "NEVER_SEND" } } as never],
    };
    socket.message({ type: "request", id: "c1", action: "catalog.list" });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ id: "c1", ok: true }));
    expect(socket.sent.at(-1)!.data).toEqual({
      models: [{ providerId: "p", modelId: "m", label: "M", providerName: "P" }],
      skills: [{ name: "coder", description: "写法" }],
      tools: [{ server: "fs", name: "read", description: "读" }],
    });
    expect(JSON.stringify(socket.sent)).not.toContain("NEVER_SEND");
    socket.message({ type: "request", id: "c2", action: "catalog.list" });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ id: "c2", ok: true }));
    expect(listCatalog).toHaveBeenCalledTimes(1);
    socket.message({ type: "request", id: "c3", action: "catalog.list", sessionId: "s1" });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ id: "c3", ok: false, error: "invalid request" }));
  });

  it("目录超出单帧预算时按列表收缩而不是整帧失败", async () => {
    const socket = await ready();
    catalog = {
      models: Array.from({ length: 400 }, (_, i) => ({ providerId: "p".repeat(120), modelId: `m${i}`.padEnd(200, "m"),
        label: "模".repeat(200), providerName: "供".repeat(100) })),
      skills: Array.from({ length: 400 }, (_, i) => ({ name: `s${i}`, description: "技".repeat(200) })),
      tools: Array.from({ length: 400 }, (_, i) => ({ server: `v${i}`, name: `t${i}`, description: "具".repeat(200) })),
    };
    socket.message({ type: "request", id: "big", action: "catalog.list" });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ id: "big" }));
    const frame = socket.sent.at(-1)!;
    expect(frame.ok).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(32_768);
  });

  it("session.model 只接受目录内模型，非法参数与未知会话明确失败", async () => {
    const socket = await ready("operate");
    socket.message({ type: "request", id: "ok", action: "session.model", sessionId: "s1", providerId: "p", modelId: "m" });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ id: "ok", ok: true }));
    expect(setSessionModel).toHaveBeenCalledWith("s1", "p", "m");

    for (const frame of [
      { type: "request", id: "nomodel", action: "session.model", sessionId: "s1" },
      { type: "request", id: "longmodel", action: "session.model", sessionId: "s1", providerId: "p", modelId: "x".repeat(201) },
      { type: "request", id: "extra", action: "session.model", sessionId: "s1", providerId: "p", modelId: "m", text: "hi" },
    ]) {
      socket.message(frame);
      await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ id: frame.id, ok: false, error: "invalid request" }));
    }
    socket.message({ type: "request", id: "missing", action: "session.model", sessionId: "nope", providerId: "p", modelId: "m" });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ id: "missing", ok: false, error: "session unavailable" }));
    socket.message({ type: "request", id: "unknown", action: "session.model", sessionId: "s1", providerId: "p", modelId: "zzz" });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ id: "unknown", ok: false, error: "model unavailable" }));
    expect(setSessionModel).toHaveBeenCalledTimes(1);
  });

  it("ask.list 返回桌面仍待答的问询，回答后清空", async () => {
    const socket = await ready("operate");
    socket.message({ type: "request", id: "seed", action: "message.send", sessionId: "s1", text: "seed" });
    finish();
    sendEvent({ type: "ask_user", sessionId: "s1", question: { askId: "a1", toolCallId: "t1",
      question: "选？", options: ["A"], allowFreeText: true } });
    socket.message({ type: "request", id: "asks", action: "ask.list" });
    expect(socket.sent.at(-1)).toEqual({ type: "response", id: "asks", ok: true, data: { asks: [{
      sessionId: "s1", ask: { askId: "a1", question: "选？", options: ["A"], allowFreeText: true, createdAt: expect.any(Number) },
    }] } });
    socket.message({ type: "request", id: "bad", action: "ask.list", sessionId: "s1" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "bad", ok: false, error: "invalid request" });
    socket.message({ type: "request", id: "answer", action: "ask.answer", sessionId: "s1", askId: "a1", answer: "A" });
    // 回答后要等 Agent 的 ask_resolved 才从待答集合移除（与卡片收起同一时刻）
    sendEvent({ type: "ask_resolved", sessionId: "s1", askId: "a1", toolCallId: "t1", answer: "A" });
    socket.message({ type: "request", id: "empty", action: "ask.list" });
    expect(socket.sent.at(-1)).toEqual({ type: "response", id: "empty", ok: true, data: { asks: [] } });
  });

  it("断线重连并在撤销后停止、轮换 secret", async () => {
    vi.useFakeTimers();
    const socket = await ready();
    const oldSecret = socket.sent[0]?.secret;
    socket.close();
    expect(bridge.getConfig().status).toBe("disconnected");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    expect(sockets[1]!.sent[0]?.secret).toBe(oldSecret);
    await expect(bridge.revoke()).rejects.toThrow("中继未连接");
    sockets[1]!.message({ type: "ready" });
    const revoking = bridge.revoke();
    const rotation = sockets[1]!.sent.at(-1)!;
    expect(rotation).toMatchObject({ type: "device.rotate" });
    expect(rotation.secret).not.toBe(oldSecret);
    sockets[1]!.message({ type: "device.rotated" });
    const revoked = await revoking;
    expect(revoked).toMatchObject({ enabled: false, status: "disabled" });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sockets).toHaveLength(2);
    const rotated = JSON.parse(await readFile(join(dir, "remote-device.json"), "utf8")).secret;
    expect(rotated).not.toBe(oldSecret);
    await bridge.setConfig({ enabled: true });
    expect(sockets).toHaveLength(3);
    sockets[2]!.open();
    expect(sockets[2]!.sent[0]?.secret).toBe(rotated);
    sockets[2]!.message({ type: "ready" });
    expect(bridge.getConfig().status).toBe("connected");
  });

  it("上线即声明档位，切换后再次声明，供 App 渲染只读态", async () => {
    const socket = await ready();
    expect(socket.sent).toContainEqual({ type: "device.access", access: "view" });
    await bridge.setAccess("operate");
    expect(socket.sent.at(-1)).toEqual({ type: "device.access", access: "operate" });
    bridge.shutdown();
  });

  it("默认只读：view 设备的写动作全部拒绝且无副作用", async () => {
    const socket = await ready();
    expect(bridge.getConfig().access).toBe("view");
    for (const frame of [
      { id: "send", action: "message.send", sessionId: "s1", text: "hello" },
      { id: "answer", action: "ask.answer", sessionId: "s1", askId: "a1", answer: "A" },
      { id: "model", action: "session.model", sessionId: "s1", providerId: "p", modelId: "m" },
      { id: "create", action: "sessions.create", workspaceId: "common" },
    ]) {
      socket.message({ type: "request", ...frame });
      expect(socket.sent.at(-1)).toMatchObject({ id: frame.id, ok: false, error: "read-only" });
    }
    expect(continueChat).not.toHaveBeenCalled();
    expect(resolveAsk).not.toHaveBeenCalled();
    expect(setSessionModel).not.toHaveBeenCalled();
    expect(createSessionCalls).toEqual([]);
    // 只读设备仍可读：档位表里 view 的动作照常放行。
    socket.message({ type: "request", id: "list", action: "sessions.list" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "list", ok: true });
  });

  it("operate 档位放行写动作，表外动作一律拒绝，撤销回到只读", async () => {
    const socket = await ready();
    expect((await bridge.setAccess("operate")).access).toBe("operate");
    socket.message({ type: "request", id: "send", action: "message.send", sessionId: "s1", text: "hello" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "send", ok: true });
    expect(continueChat).toHaveBeenCalledTimes(1);
    finish();
    socket.message({ type: "request", id: "unknown", action: "agent.approve", sessionId: "s1" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "unknown", ok: false, error: "unsupported action" });
    await expect(bridge.setAccess("admin")).rejects.toThrow("无效的设备权限");
    const revoking = bridge.revoke();
    socket.message({ type: "device.rotated" });
    expect((await revoking).access).toBe("view");
  });

  it("旧配对记录没有档位字段时按只读处理，且不写回默认档位", async () => {
    const file = join(dir, "remote-device.json");
    const identity = { enabled: true, relayUrl: "wss://example.test", deviceId: "registered", secret: "a".repeat(64), deviceName: "My Mac" };
    await writeFile(file, JSON.stringify(identity), { mode: 0o600 });
    expect((await bridge.start()).access).toBe("view");
    const socket = sockets[0]!;
    socket.open();
    socket.message({ type: "ready" });
    socket.message({ type: "request", id: "send", action: "message.send", sessionId: "s1", text: "hello" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "send", ok: false, error: "read-only" });
    expect(continueChat).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(identity);
  });

  it("降级立即断开手机连接，迟到请求被拒且重连不恢复旧权限", async () => {
    vi.useFakeTimers();
    const socket = await ready();
    await bridge.setAccess("operate");
    socket.sent.length = 0;
    expect((await bridge.setAccess("view")).access).toBe("view");
    expect(socket.sent).toContainEqual({ type: "device.access", access: "view" });
    socket.message({ type: "request", id: "late", action: "message.send", sessionId: "s1", text: "late" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "late", ok: false, error: "read-only" });
    expect(continueChat).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(join(dir, "remote-device.json"), "utf8")).access).toBe("view");
    // 断线重连：hello 照常，但档位仍按磁盘的只读判定，不会恢复旧权限。
    socket.close();
    await vi.advanceTimersByTimeAsync(1_000);
    const fresh = sockets[1]!;
    fresh.open();
    fresh.message({ type: "ready" });
    fresh.message({ type: "request", id: "again", action: "message.send", sessionId: "s1", text: "again" });
    expect(fresh.sent.at(-1)).toMatchObject({ id: "again", ok: false, error: "read-only" });
    expect(continueChat).not.toHaveBeenCalled();
  });

  it("tasks.list / tasks.get 两档都可读，且只下发白名单字段", async () => {
    const socket = await ready();
    socket.message({ type: "request", id: "tl", action: "tasks.list" });
    expect(socket.sent.at(-1)).toEqual({ type: "response", id: "tl", ok: true,
      data: { tasks: [{ id: "t1", title: "整理日志", status: "idle", updatedAt: 2 }] } });

    socket.message({ type: "request", id: "tg", action: "tasks.get", taskId: "t1" });
    const detail = socket.sent.at(-1)!;
    expect(detail).toMatchObject({ id: "tg", ok: true, data: {
      task: { id: "t1", title: "整理日志", status: "idle", acceptance: "user", dependsOn: ["t0"] },
      planState: { status: "pending", blockedReason: "plan_not_approved" },
    } });
    // grant（含本机绝对路径）、attempts、锚会话都不下发
    const json = JSON.stringify(detail);
    expect(json).not.toContain("/Users/reynold");
    expect(json).not.toContain("grant");
    expect(json).not.toContain("attempts");
    expect(json).not.toContain("anchorSessionId");

    // operate 档位读同一批动作仍可用（读取不随写权限收紧）
    await bridge.setAccess("operate");
    socket.message({ type: "request", id: "tl2", action: "tasks.list" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "tl2", ok: true });
    expect(listTasks).toHaveBeenCalledTimes(2);
  });

  it("view 设备对归档与任务写动作一律 read-only，且不调用对应服务", async () => {
    const socket = await ready();
    for (const frame of [
      { id: "a1", action: "sessions.archive", sessionId: "s1" },
      { id: "a2", action: "tasks.start", taskId: "t1" },
      { id: "a3", action: "tasks.accept", taskId: "t1" },
    ]) {
      socket.message({ type: "request", ...frame });
      expect(socket.sent.at(-1)).toEqual({ type: "response", id: frame.id, ok: false, error: "read-only" });
    }
    expect(archiveSession).not.toHaveBeenCalled();
    expect(runTaskNow).not.toHaveBeenCalled();
    expect(acceptTask).not.toHaveBeenCalled();
  });

  it("operate 放行归档与任务写动作各一次，失败原因原样回传", async () => {
    const socket = await ready("operate");
    socket.message({ type: "request", id: "arc", action: "sessions.archive", sessionId: "s1" });
    await vi.waitFor(()=>expect(socket.sent.at(-1)).toEqual({ type: "response", id: "arc", ok: true,
      data: { sessionId: "s1", archived: true } }));
    expect(archiveSession).toHaveBeenCalledTimes(1);
    expect(archiveSession).toHaveBeenCalledWith("s1");

    socket.message({ type: "request", id: "start", action: "tasks.start", taskId: "t1" });
    expect(socket.sent.at(-1)).toEqual({ type: "response", id: "start", ok: true, data: { taskId: "t1" } });
    expect(runTaskNow).toHaveBeenCalledTimes(1);
    expect(runTaskNow).toHaveBeenCalledWith("t1");

    // 计划未批准 / 依赖未完成：由 task runtime 拒绝，bridge 原样回传，不自行放行
    startResult = { ok: false, error: "plan_not_approved" };
    socket.message({ type: "request", id: "blocked", action: "tasks.start", taskId: "t1" });
    expect(socket.sent.at(-1)).toEqual({ type: "response", id: "blocked", ok: false, error: "plan_not_approved" });
    expect(runTaskNow).toHaveBeenCalledTimes(2);

    socket.message({ type: "request", id: "acc", action: "tasks.accept", taskId: "t1" });
    expect(socket.sent.at(-1)).toEqual({ type: "response", id: "acc", ok: true, data: { taskId: "t1" } });
    expect(acceptTask).toHaveBeenCalledTimes(1);

    // 后端拒绝验收（计划未批准）：按计划状态给出可读原因
    acceptResult = null;
    socket.message({ type: "request", id: "acc-blocked", action: "tasks.accept", taskId: "t1" });
    expect(socket.sent.at(-1)).toEqual({ type: "response", id: "acc-blocked", ok: false, error: "plan_not_approved" });
    expect(acceptTask).toHaveBeenCalledTimes(2);
  });

  it("未知 id、非法参数与不可见会话返回可读错误且不触发副作用", async () => {
    const socket = await ready("operate");
    for (const [frame, error] of [
      [{ id: "x1", action: "sessions.archive", sessionId: "ghost" }, "session unavailable"],
      [{ id: "x2", action: "sessions.archive" }, "invalid session"],
      [{ id: "x3", action: "sessions.archive", sessionId: "s1", text: "hi" }, "invalid session"],
      [{ id: "x4", action: "sessions.archive", sessionId: "s1", taskId: "t1" }, "invalid session"],
      [{ id: "x5", action: "tasks.get" }, "invalid task"],
      [{ id: "x6", action: "tasks.get", taskId: "x".repeat(129) }, "invalid task"],
      [{ id: "x7", action: "tasks.get", taskId: 1 }, "invalid task"],
      [{ id: "x8", action: "tasks.list", taskId: "t1" }, "invalid request"],
      [{ id: "x9", action: "tasks.list", sessionId: "s1" }, "invalid request"],
      [{ id: "x10", action: "tasks.start", taskId: "ghost" }, "task not found"],
      [{ id: "x11", action: "tasks.accept", taskId: "ghost" }, "task unavailable"],
    ] as const) {
      if (frame.id === "x10") startResult = { ok: false, error: "task not found" };
      if (frame.id === "x11") acceptResult = null;
      socket.message({ type: "request", ...frame });
      expect(socket.sent.at(-1)).toEqual({ type: "response", id: frame.id, ok: false, error });
    }
    expect(archiveSession).not.toHaveBeenCalled();
    expect(acceptTask).toHaveBeenCalledTimes(1);
    expect(acceptTask).toHaveBeenCalledWith("ghost");
    expect(runTaskNow).toHaveBeenCalledTimes(1);
  });

  it("降级后迟到的归档与任务写请求按新档位拒绝", async () => {
    const socket = await ready("operate");
    await bridge.setAccess("view");
    for (const frame of [
      { id: "late1", action: "sessions.archive", sessionId: "s1" },
      { id: "late2", action: "tasks.start", taskId: "t1" },
      { id: "late3", action: "tasks.accept", taskId: "t1" },
    ]) {
      socket.message({ type: "request", ...frame });
      expect(socket.sent.at(-1)).toMatchObject({ id: frame.id, ok: false, error: "read-only" });
    }
    expect(archiveSession).not.toHaveBeenCalled();
    expect(runTaskNow).not.toHaveBeenCalled();
    expect(acceptTask).not.toHaveBeenCalled();
  });

  /** 会话快照扩字段：parts（委派/工具摘要）与 usage（上下文占比）都来自落库真实数据 */
  function withPartsMismatch() {
    lookup = () => ({
      session,
      messages: [
        { id: "u1", role: "user", content: "请派活", createdAt: 1 },
        {
          id: "m1", role: "assistant", content: "已派发", createdAt: 2,
          meta: { run: { usage: { inputTokens: 12_000, outputTokens: 300 } } },
          parts: [
            { type: "text", text: "已派发" },
            { type: "reasoning", text: "NEVER_SEND_REASONING" },
            {
              type: "tool", toolCallId: "c1", toolName: "spawnAgent", state: "ok",
              args: { name: "helper", task: "汇总日志\n第二行含绝对路径 /Users/reynold/secret", expert: "e1" },
              output: { id: "a1", name: "helper", status: "running", expert: { id: "e1", name: "后端专家" } },
              summary: "子任务已派发",
            },
            {
              type: "tool", toolCallId: "c2", toolName: "readFile", state: "ok",
              args: { path: "/Users/reynold/private.txt" }, output: { content: "NEVER_SEND_OUTPUT" },
              summary: "读取 1 个文件",
            },
          ],
        },
      ],
      taskLists: [],
    });
  }

  it("sessions.get 透传工具段与委派摘要，但不带工具入参/输出与推理正文", async () => {
    withPartsMismatch();
    const socket = await ready();
    const frame = await requestSnapshot<{ ok: boolean; data: { messages: Array<Record<string, unknown>> } }>(
      socket, { type: "request", id: "get", action: "sessions.get", sessionId: "s1" },
    );
    expect(frame.ok).toBe(true);
    expect(frame.data.messages[0]).toEqual({ id: "u1", role: "user", content: "请派活", createdAt: 1,
      offset: 0, totalLength: 3 });
    const parts = frame.data.messages[1]!.parts as Array<Record<string, unknown>>;
    expect(parts).toEqual([
      expect.objectContaining({ type: "tool", toolCallId: "c1", toolName: "spawnAgent", state: "ok",
        summary: "子任务已派发",
        delegate: { name: "helper", task: "汇总日志", status: "running", expert: "后端专家" } }),
      expect.objectContaining({ type: "tool", toolCallId: "c2", toolName: "readFile", state: "ok",
        summary: "读取 1 个文件" }),
    ]);
    const wire = JSON.stringify(frame);
    for (const leaked of ["NEVER_SEND_OUTPUT", "NEVER_SEND_REASONING", "/Users/reynold", "private.txt",
      "\"args\"", "\"output\"", "reasoning"]) {
      expect(wire).not.toContain(leaked);
    }
    // 老客户端只认 content/offset/totalLength：这些字段语义未变
    expect(frame.data.messages[1]).toMatchObject({ id: "m1", role: "assistant", content: "已派发", offset: 0 });
  });

  it("usage 只下发真实 token 与真实窗口，任一缺失就是 null", async () => {
    withPartsMismatch();
    contextWindowTokens.mockResolvedValue(128_000);
    const socket = await ready();
    const read = (id: string) => requestSnapshot<{ data: { usage: unknown } }>(socket,
      { type: "request", id, action: "sessions.get", sessionId: "s1" });
    expect((await read("get")).data.usage).toEqual({ inputTokens: 12_000, contextWindow: 128_000 });
    expect(contextWindowTokens).toHaveBeenCalledWith(expect.objectContaining({ id: "s1" }));

    contextWindowTokens.mockResolvedValue(null);
    expect((await read("no-window")).data.usage).toBeNull();

    contextWindowTokens.mockRejectedValue(new Error("model db down"));
    expect((await read("broken")).data.usage).toBeNull();
  });

  it("没有 run usage 时不下发 usage，也没有 parts 的老消息不带 parts 字段", async () => {
    contextWindowTokens.mockResolvedValue(128_000);
    const socket = await ready();
    const data = (await requestSnapshot<{ data: { usage: unknown; messages: Array<Record<string, unknown>> } }>(
      socket, { type: "request", id: "get", action: "sessions.get", sessionId: "s1" },
    )).data;
    expect(data.usage).toBeNull();
    expect(data.messages[0]).not.toHaveProperty("parts");
  });

  it("只读设备仍能读快照字段，写动作依旧被拒", async () => {
    withPartsMismatch();
    const socket = await ready("view");
    expect((await requestSnapshot(socket, { type: "request", id: "get", action: "sessions.get", sessionId: "s1" })).ok)
      .toBe(true);
    socket.message({ type: "request", id: "send", action: "message.send", sessionId: "s1", text: "hi" });
    expect(socket.sent.at(-1)).toMatchObject({ id: "send", ok: false, error: "read-only" });
    expect(continueChat).not.toHaveBeenCalled();
  });

  /** 飞书任务 RPC 是异步的（要先读登录身份），统一等回包 */
  async function workRequest(socket: FakeSocket, frame: Record<string, unknown>) {
    socket.message(frame);
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ id: frame.id }));
    return socket.sent.at(-1)!;
  }

  it("work.items.list / get：两档都可读，投影不含目录、路径与认证信息", async () => {
    const socket = await ready();
    const list = await workRequest(socket, { type: "request", id: "wl", action: "work.items.list" });
    expect(list).toMatchObject({ ok: true, data: {
      items: [{ id: "w1", title: "补齐登录单测", status: "todo", ownerName: "张三", dueAt: 100,
        projectHint: "zen", updatedAt: 2, hasSession: false }],
      nextCursor: null,
      auto: { autoAdvance: true, hasWorkspace: true, collecting: false,
        lastRun: { at: 5, ok: true, itemsNew: 2, error: null } },
    } });
    const wire = JSON.stringify(list);
    for (const leaked of ["ou_self", "/Users/reynold", "workspacePath", "secret-dir"]) {
      expect(wire).not.toContain(leaked);
    }
    // accountScope 只用于换号清空缓存：稳定 8 位十六进制，不含 open_id
    const scope = (list.data as { accountScope: string }).accountScope;
    expect(scope).toMatch(/^[0-9a-f]{8}$/);

    const detail = await workRequest(socket, { type: "request", id: "wg", action: "work.items.get", itemId: "w1" });
    expect(detail).toMatchObject({ ok: true, data: {
      item: { id: "w1", goal: "为登录模块补单测", blockedReason: null,
        sources: [{ kind: "chat", name: "项目群", authorName: "李四", sentAt: 3 }] },
      session: null,
    } });
    const detailWire = JSON.stringify(detail);
    for (const leaked of ["/Users/reynold", "workspacePath", "secret-dir", "token=t", "\"url\""]) {
      expect(detailWire).not.toContain(leaked);
    }
    // 摘录里的绝对路径被替换，正文仍保留
    expect((detail.data as { item: { sources: Array<{ excerpt: string }> } }).item.sources[0]!.excerpt)
      .toContain("[路径]");

    // operate 档位读同一批动作仍可用
    await bridge.setAccess("operate");
    expect((await workRequest(socket, { type: "request", id: "wl2", action: "work.items.list" })).ok).toBe(true);
  });

  it("work.items：未登录明确报错，不伪造空列表；越权详情与不存在同码", async () => {
    const socket = await ready();
    workOwner = null;
    for (const frame of [
      { type: "request", id: "nl1", action: "work.items.list" },
      { type: "request", id: "nl2", action: "work.items.get", itemId: "w1" },
    ]) {
      expect(await workRequest(socket, frame)).toEqual({ type: "response", id: frame.id, ok: false, error: "lark_not_logged_in" });
    }
    expect(listWorkItemPage).not.toHaveBeenCalled();

    workOwner = "ou_self";
    const others = await workRequest(socket, { type: "request", id: "other", action: "work.items.get", itemId: "w-other" });
    const ghost = await workRequest(socket, { type: "request", id: "ghost", action: "work.items.get", itemId: "w-ghost" });
    expect(others).toEqual({ type: "response", id: "other", ok: false, error: "work_item_unavailable" });
    expect(ghost).toEqual({ type: "response", id: "ghost", ok: false, error: "work_item_unavailable" });
  });

  it("work.items.list：游标原样下传，非法游标与越界 limit 明确失败", async () => {
    const socket = await ready();
    await workRequest(socket, { type: "request", id: "c1", action: "work.items.list", cursor: "abcDEF_-123", limit: 5 });
    expect(listWorkItemPage).toHaveBeenCalledWith("ou_self", { cursor: "abcDEF_-123", limit: 5 });

    const invalid = await workRequest(socket, { type: "request", id: "c2", action: "work.items.list", cursor: "invalid" });
    expect(invalid).toEqual({ type: "response", id: "c2", ok: false, error: "invalid cursor" });

    for (const frame of [
      { type: "request", id: "b1", action: "work.items.list", limit: 51 },
      { type: "request", id: "b2", action: "work.items.list", limit: 0 },
      { type: "request", id: "b3", action: "work.items.list", itemId: "w1" },
      { type: "request", id: "b4", action: "work.items.get" },
      { type: "request", id: "b5", action: "work.items.get", itemId: "w1", limit: 5 },
    ]) {
      expect(await workRequest(socket, frame))
        .toEqual({ type: "response", id: frame.id, ok: false, error: "invalid request" });
    }
  });

  it("work.items.list：分组筛选只认 shared 枚举，todo 原样下传", async () => {
    const socket = await ready();
    await workRequest(socket, { type: "request", id: "f1", action: "work.items.list", status: "todo" });
    expect(listWorkItemPage).toHaveBeenLastCalledWith("ou_self", { status: "todo" });

    // 新增的 unhandled 分组同样原样下传（白名单 = shared 枚举）
    await workRequest(socket, {
      type: "request",
      id: "f5",
      action: "work.items.list",
      status: "unhandled",
    });
    expect(listWorkItemPage).toHaveBeenLastCalledWith("ou_self", { status: "unhandled" });

    // 未知分组 / 具体状态冒充分组 / 非字符串 → 一律非法请求，不静默当「全部」
    for (const frame of [
      { type: "request", id: "f2", action: "work.items.list", status: "pending" },
      { type: "request", id: "f3", action: "work.items.list", status: 1 },
      { type: "request", id: "f4", action: "work.items.get", itemId: "w1", status: "todo" },
    ]) {
      expect(await workRequest(socket, frame))
        .toEqual({ type: "response", id: frame.id, ok: false, error: "invalid request" });
    }
  });

  it("关联会话状态只用可核验证据：无证据 unknown，会话结束不等于完成", async () => {
    const socket = await ready();
    const idle: WorkSessionRunState = { runActive: false, paused: false, waitingApproval: false, waitingAskCount: 0, inserting: false };
    const working: WorkSessionRunState = { ...idle, runActive: true };
    const approving: WorkSessionRunState = { ...idle, waitingApproval: true };
    const asking: WorkSessionRunState = { ...idle, waitingAskCount: 2 };
    const cases: Array<{ status: WorkItem["status"]; run: WorkSessionRunState | null; state: string; note?: string | null }> = [
      { status: "advancing", run: null, state: "unknown" },
      { status: "advancing", run: working, state: "running" },
      { status: "advancing", run: approving, state: "waiting_approval" },
      { status: "advancing", run: asking, state: "waiting_user" },
      // 会话对象在但没在跑：本轮结束，任务仍未完成（done 只来自 item.status）
      { status: "advancing", run: idle, state: "ended" },
      { status: "waiting_user", run: null, state: "waiting_user" },
      { status: "failed", run: working, state: "failed" },
      { status: "done", run: idle, state: "ended" },
    ];
    for (const [index, entry] of cases.entries()) {
      workItems = [workItem({ status: entry.status, sessionId: "s1" })];
      workRuns = { s1: entry.run };
      const frame = await workRequest(socket, { type: "request", id: `st${index}`, action: "work.items.get", itemId: "w1" });
      expect(frame).toMatchObject({ ok: true, data: {
        item: { status: entry.status },
        session: { sessionId: "s1", state: entry.state, title: "聊天", lastActivityAt: 2 },
      } });
      const session = (frame.data as { session: { note: string | null } }).session;
      if (entry.state === "unknown") expect(session.note).toBe("状态未同步");
      if (entry.state === "ended" && entry.status === "advancing") expect(session.note).toBe("会话已结束，待确认完成");
    }

    // 会话记录不可见（桌面查不到）：整体 null，不猜状态
    workItems = [workItem({ status: "advancing", sessionId: "s2" })];
    const hidden = await workRequest(socket, { type: "request", id: "hidden", action: "work.items.get", itemId: "w1" });
    expect(hidden).toMatchObject({ ok: true, data: { session: null } });
  });

  it("blockedReason 只下发原因码，自由文本（可能含路径）归一为 run_failed", async () => {
    const socket = await ready();
    workItems = [workItem({ blockedReason: "EACCES: /Users/reynold/secret-dir" })];
    const detail = await workRequest(socket, { type: "request", id: "b1", action: "work.items.get", itemId: "w1" });
    expect(detail).toMatchObject({ ok: true, data: { item: { blockedReason: "run_failed" } } });
    expect(JSON.stringify(detail)).not.toContain("/Users/reynold");

    workItems = [workItem({ blockedReason: "dir_missing" })];
    const known = await workRequest(socket, { type: "request", id: "b2", action: "work.items.get", itemId: "w1" });
    expect(known).toMatchObject({ ok: true, data: { item: { blockedReason: "dir_missing" } } });
  });

  it("上游状态随摘要与详情下发：停推原因归一为 upstream_inactive，状态名单独带出", async () => {
    const socket = await ready();
    workItems = [workItem({ status: "advancing", upstreamStatus: "进行中", upstreamActive: true })];
    const list = await workRequest(socket, { type: "request", id: "up1", action: "work.items.list" });
    expect(list).toMatchObject({ ok: true, data: { items: [{ upstreamStatus: "进行中", upstreamActive: true }] } });
    const detail = await workRequest(socket, { type: "request", id: "up2", action: "work.items.get", itemId: "w1" });
    expect(detail).toMatchObject({ ok: true, data: {
      item: { status: "advancing", upstreamStatus: "进行中", upstreamActive: true, blockedReason: null },
    } });

    // 上游已结束：原因码只到 upstream_inactive，状态名走 upstreamStatus；本地状态不变（结束 != 完成）
    workItems = [workItem({ status: "advancing", blockedReason: "upstream_inactive:已结束",
      upstreamStatus: "已结束", upstreamActive: false })];
    const stopped = await workRequest(socket, { type: "request", id: "up3", action: "work.items.get", itemId: "w1" });
    expect(stopped).toMatchObject({ ok: true, data: { item: {
      blockedReason: "upstream_inactive", upstreamStatus: "已结束", upstreamActive: false, status: "advancing",
    } } });
    expect(JSON.stringify(stopped)).not.toContain("upstream_inactive:已结束");

    // 未核对：两个字段都是明确 null，手机端据此不渲染上游徽标
    workItems = [workItem()];
    const unknown = await workRequest(socket, { type: "request", id: "up4", action: "work.items.get", itemId: "w1" });
    expect(unknown).toMatchObject({ ok: true, data: { item: { upstreamStatus: null, upstreamActive: null } } });
  });

  it("上游字段白名单：ID 形态置 null、状态名截断 40、非布尔置 null，未知原因仍 run_failed", async () => {
    const socket = await ready();
    // open_id / chat_id 形态不是状态名：一律不下发
    workItems = [workItem({ upstreamStatus: "ou_8f3d2a1c9b", upstreamActive: true })];
    const leaked = await workRequest(socket, { type: "request", id: "uw1", action: "work.items.get", itemId: "w1" });
    expect(leaked).toMatchObject({ ok: true, data: { item: { upstreamStatus: null, upstreamActive: true } } });
    expect(JSON.stringify(leaked)).not.toContain("ou_8f3d2a1c9b");

    // 超长状态名截断到 40；非布尔的 active 按未核对处理
    workItems = [workItem({ upstreamStatus: "进".repeat(60), upstreamActive: "false" as unknown as boolean })];
    const clipped = await workRequest(socket, { type: "request", id: "uw2", action: "work.items.get", itemId: "w1" });
    expect(clipped).toMatchObject({ ok: true, data: { item: { upstreamStatus: "进".repeat(40), upstreamActive: null } } });

    // 只有 upstream_inactive 前缀才归一；其它未知原因（可能含路径）仍是 run_failed
    workItems = [workItem({ blockedReason: "upstream_paused:/Users/reynold/secret-dir" })];
    const other = await workRequest(socket, { type: "request", id: "uw3", action: "work.items.get", itemId: "w1" });
    expect(other).toMatchObject({ ok: true, data: { item: { blockedReason: "run_failed" } } });
    expect(JSON.stringify(other)).not.toContain("/Users/reynold");
  });
  it("work 写动作：view 档位一律 read-only 且无副作用，记忆列表仍可读", async () => {
    const socket = await ready();
    const writes = [
      { id: "wc1", action: "work.items.complete", itemId: "w1" },
      { id: "wc2", action: "work.items.set-kind", itemId: "w1", kind: "daily" },
      { id: "wc3", action: "work.items.delete", itemId: "w1" },
      { id: "wc4", action: "work.memory.save", projectName: "zen", dirToken: "0123456789abcdef" },
      { id: "wc5", action: "work.memory.remove", memoryId: "m1" },
    ];
    for (const frame of writes) {
      expect(await workRequest(socket, { type: "request", ...frame }))
        .toEqual({ type: "response", id: frame.id, ok: false, error: "read-only" });
    }
    expect(completeWorkItem).not.toHaveBeenCalled();
    expect(setWorkItemKind).not.toHaveBeenCalled();
    expect(deleteWorkItem).not.toHaveBeenCalled();
    expect(saveWorkMemory).not.toHaveBeenCalled();
    expect(removeWorkMemory).not.toHaveBeenCalled();

    const list = await workRequest(socket, { type: "request", id: "mc", action: "work.memory.list" });
    expect(list).toEqual({ type: "response", id: "mc", ok: true, data: workMemory });
    expect(JSON.stringify(list)).not.toContain("/Users/");
  });

  it("work 写动作：operate 放行，owner 只取桌面身份，越权与非法参数码稳定", async () => {
    const socket = await ready("operate");

    // owner 只来自桌面登录态：手机传 ownerOpenId 一律忽略。
    const done = await workRequest(socket, { type: "request", id: "d1", action: "work.items.complete",
      itemId: "w1", ownerOpenId: "ou_evil" });
    expect(done).toEqual({ type: "response", id: "d1", ok: true, data: { ok: true, status: "done" } });
    expect(completeWorkItem).toHaveBeenCalledWith("ou_self", "w1");

    const kind = await workRequest(socket, { type: "request", id: "k1", action: "work.items.set-kind",
      itemId: "w1", kind: "daily" });
    expect(kind).toEqual({ type: "response", id: "k1", ok: true, data: { ok: true } });
    expect(setWorkItemKind).toHaveBeenCalledWith("ou_self", "w1", "daily");

    const removed = await workRequest(socket, { type: "request", id: "x1", action: "work.items.delete",
      itemId: "w1" });
    expect(removed).toEqual({ type: "response", id: "x1", ok: true, data: { ok: true } });
    expect(deleteWorkItem).toHaveBeenCalledWith("ou_self", "w1");

    // 越权任务与不存在同码；非法分类在进入依赖之前就被拒绝。
    for (const frame of [
      { id: "d2", action: "work.items.complete", itemId: "w-other" },
      { id: "x2", action: "work.items.delete", itemId: "w-ghost" },
      { id: "k2", action: "work.items.set-kind", itemId: "w-other", kind: "code" },
    ]) {
      expect(await workRequest(socket, { type: "request", ...frame }))
        .toEqual({ type: "response", id: frame.id, ok: false, error: "work_item_unavailable" });
    }
    for (const bad of ["other", "", null, 1, ["code"]]) {
      expect(await workRequest(socket, { type: "request", id: "k3", action: "work.items.set-kind",
        itemId: "w1", kind: bad }))
        .toEqual({ type: "response", id: "k3", ok: false, error: "invalid request" });
    }
    // 只有上面两次「合法 kind」进入依赖；5 次非法枚举都没有落到应用层
    expect(setWorkItemKind).toHaveBeenCalledTimes(2);
    // 参数白名单：会话类字段混入一律按非法请求拒绝
    expect(await workRequest(socket, { type: "request", id: "d3", action: "work.items.complete",
      itemId: "w1", sessionId: "s1" }))
      .toEqual({ type: "response", id: "d3", ok: false, error: "invalid request" });
    expect(await workRequest(socket, { type: "request", id: "d4", action: "work.items.complete",
      itemId: "w1", limit: 5 }))
      .toEqual({ type: "response", id: "d4", ok: false, error: "invalid request" });
  });

  it("work 写动作：未登录一律 lark_not_logged_in，不触达依赖", async () => {
    const socket = await ready("operate");
    workOwner = null;
    for (const frame of [
      { id: "n1", action: "work.items.complete", itemId: "w1" },
      { id: "n2", action: "work.items.set-kind", itemId: "w1", kind: "code" },
      { id: "n3", action: "work.items.delete", itemId: "w1" },
      { id: "n4", action: "work.memory.list" },
      { id: "n5", action: "work.memory.save", projectName: "zen", dirToken: "0123456789abcdef" },
      { id: "n6", action: "work.memory.remove", memoryId: "m1" },
    ]) {
      expect(await workRequest(socket, { type: "request", ...frame }))
        .toEqual({ type: "response", id: frame.id, ok: false, error: "lark_not_logged_in" });
    }
    expect(completeWorkItem).not.toHaveBeenCalled();
    expect(setWorkItemKind).not.toHaveBeenCalled();
    expect(deleteWorkItem).not.toHaveBeenCalled();
    expect(listWorkMemory).not.toHaveBeenCalled();
    expect(saveWorkMemory).not.toHaveBeenCalled();
    expect(removeWorkMemory).not.toHaveBeenCalled();
  });

  it("work.memory.save：目录只收 token，绝对路径按非法请求拒绝，token 失效回 dir_not_allowed", async () => {
    const socket = await ready("operate");
    // 绝对路径 / 盘符 / 非法形态：在进入应用层之前就被拒，不写库
    for (const dirToken of ["/Users/reynold/secret-dir", "C:\\Users\\reynold\\proj", "~/proj", "", "0123", "0123456789ABCDEF"]) {
      expect(await workRequest(socket, { type: "request", id: "bad", action: "work.memory.save",
        projectName: "zen", dirToken }))
        .toEqual({ type: "response", id: "bad", ok: false, error: "invalid request" });
    }
    expect(saveWorkMemory).not.toHaveBeenCalled();

    // 形态合法但未登记 / 越界的 token：由桌面解析后回 dir_not_allowed（业务结果在 data 里）
    workMemorySaveResult = { ok: false, error: "dir_not_allowed" };
    const denied = await workRequest(socket, { type: "request", id: "tok", action: "work.memory.save",
      projectName: "zen", dirToken: "ffffffffffffffff" });
    expect(denied).toEqual({ type: "response", id: "tok", ok: true, data: { ok: false, error: "dir_not_allowed" } });
    expect(saveWorkMemory).toHaveBeenCalledWith("ou_self", { projectName: "zen", currentVersion: null, dirToken: "ffffffffffffffff" });

    // 成功：别名 / 版本 / 启用状态原样下传
    workMemorySaveResult = { ok: true, entry: workMemory.entries[0]! };
    const saved = await workRequest(socket, { type: "request", id: "ok", action: "work.memory.save",
      memoryId: "m1", projectName: " zen ", aliases: ["Vela"], currentVersion: "dev/0.6.2", enabled: false,
      dirToken: "0123456789abcdef" });
    expect(saved).toEqual({ type: "response", id: "ok", ok: true, data: workMemorySaveResult });
    expect(saveWorkMemory).toHaveBeenLastCalledWith("ou_self", {
      id: "m1", projectName: "zen", aliases: ["Vela"], currentVersion: "dev/0.6.2", enabled: false,
      dirToken: "0123456789abcdef",
    });
    expect(JSON.stringify(socket.sent)).not.toContain("/Users/");

    // 参数白名单：项目名缺失/超长、别名非法都拒绝
    for (const frame of [
      { projectName: "", dirToken: "0123456789abcdef" },
      { projectName: "x".repeat(81), dirToken: "0123456789abcdef" },
      { projectName: "zen", dirToken: "0123456789abcdef", aliases: "Vela" },
      { projectName: "zen", dirToken: "0123456789abcdef", aliases: Array.from({ length: 21 }, (_, i) => `a${i}`) },
      { projectName: "zen", dirToken: "0123456789abcdef", currentVersion: "v".repeat(81) },
      { projectName: "zen", dirToken: "0123456789abcdef", enabled: "yes" },
    ]) {
      expect(await workRequest(socket, { type: "request", id: "bad2", action: "work.memory.save", ...frame }))
        .toEqual({ type: "response", id: "bad2", ok: false, error: "invalid request" });
    }
    expect(saveWorkMemory).toHaveBeenCalledTimes(2);
  });

  it("work.memory.remove：幂等语义由桌面侧决定，未知 id 回 ok:false", async () => {
    const socket = await ready("operate");
    expect(await workRequest(socket, { type: "request", id: "r1", action: "work.memory.remove", memoryId: "m1" }))
      .toEqual({ type: "response", id: "r1", ok: true, data: { ok: true } });
    expect(removeWorkMemory).toHaveBeenCalledWith("ou_self", "m1");
    expect(await workRequest(socket, { type: "request", id: "r2", action: "work.memory.remove", memoryId: "ghost" }))
      .toEqual({ type: "response", id: "r2", ok: true, data: { ok: false } });
    // id 缺失或混入目录字段一律非法
    for (const frame of [
      {},
      { memoryId: "m1", dirToken: "0123456789abcdef" },
      { memoryId: "m1", projectName: "zen" },
    ]) {
      expect(await workRequest(socket, { type: "request", id: "r3", action: "work.memory.remove", ...frame }))
        .toEqual({ type: "response", id: "r3", ok: false, error: "invalid request" });
    }
    expect(await workRequest(socket, { type: "request", id: "r4", action: "work.memory.list", memoryId: "m1" }))
      .toEqual({ type: "response", id: "r4", ok: false, error: "invalid request" });
  });
});

describe("手机档位表：飞书收集任务不提供推进动作", () => {
  it("work.items.* 只有只读 + 完成 / 分类 / 删除，没有 advance", () => {
    const workActions = Object.keys(REMOTE_ACTION_TIERS)
      .filter((action) => action.startsWith("work.items."))
      .sort();
    expect(workActions).toEqual([
      "work.items.complete",
      "work.items.delete",
      "work.items.get",
      "work.items.list",
      "work.items.set-kind",
    ]);
    // 本机手动推进放宽了「负责人不明」门禁，但这个能力不能顺着手机端跑出去
    expect(REMOTE_ACTION_TIERS["work.items.advance"]).toBeUndefined();
  });
});
