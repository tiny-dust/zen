/**
 * 独立验收：移动设备两档权限（view / operate）。
 * 只依赖真实 RemoteBridge 与真实文件系统（临时目录），仅打桩网络连接与 Agent 副作用回调。
 * 覆盖 M1（绕过界面写操作被拒且无副作用）、M2（未知动作默认拒绝）、
 * M3（旧记录按只读且不回写）、M4（降级/撤销后连接与迟到请求）、M7（桌面档位切换）。
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentStreamEvent, WorkspaceGroup } from "@vela/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RemoteBridge, type RemoteCatalog, type RemoteDeps } from "./bridge";

const SECRET = "a".repeat(64);
const session = {
  id: "s1", title: "聊天", workspaceId: "common", archived: false,
  draft: "private draft", pinned: false, createdAt: 1, updatedAt: 2,
};

class Peer extends EventTarget {
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  send(payload: string) { this.sent.push(JSON.parse(payload) as Record<string, unknown>); }
  receive(frame: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) })); }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
  drop() { this.close(); }
  /** 只看响应帧，便于断言「除了拒绝回执之外没有别的出站流量」。 */
  responses() { return this.sent.filter((frame) => frame.type === "response"); }
}

/** 旧配对记录：没有 access 字段（本功能上线前的形态） */
function legacyFile() {
  return { enabled: true, relayUrl: "wss://relay.example.test", deviceId: "legacy-device", secret: SECRET, deviceName: "旧 Mac" };
}

describe("移动设备两档权限独立验收（后端）", () => {
  let dir: string;
  let file: string;
  let peers: Peer[];
  let bridge: RemoteBridge;
  const continueChat = vi.fn((_id: string, _text: string, _send: (event: AgentStreamEvent) => void, _done: () => void) => {
    return { ok: true, sessionId: "s1" };
  });
  const resolveAsk = vi.fn(() => true);
  const setSessionModel = vi.fn();
  const createSession = vi.fn((workspaceId: string) => ({ ...session, workspaceId }));
  const runTaskNow = vi.fn(() => ({ ok: true }));
  const acceptTask = vi.fn(() => null);
  const archiveSession = vi.fn(() => undefined);
  const broadcast = vi.fn();
  const groups: WorkspaceGroup[] = [{
    id: "common", name: "公共区", path: null, kind: "common", pinned: false, archived: false, createdAt: 1,
    sessions: [{ ...session }],
  }];
  const catalog: RemoteCatalog = {
    models: [{ providerId: "p", modelId: "m", label: "M", providerName: "P" }], skills: [], tools: [],
  };

  function depsFor(target: string, sink: Peer[]): RemoteDeps {
    return {
      file: target,
      broadcast,
      listGroups: () => groups,
      getSession: (id) => id === "s1" ? { session: { ...session }, taskLists: [], messages: [
        { id: "m1", role: "assistant", content: "hello", createdAt: 2 },
      ] } : undefined,
      createSession,
      isBusy: () => false,
      resolveAsk,
      continueChat,
      listCatalog: async () => catalog,
      setSessionModel,
      // 任务/归档只验证「是否被调用」：桩返回最简结果，不影响档位判定
      listTasks: () => ({ tasks: [], queue: {} }),
      getTaskDetail: () => null,
      getTaskPlanState: () => null,
      runTaskNow,
      acceptTask,
      archiveSession,
      contextWindowTokens: async () => null,
      // 飞书任务只读视图：本文件只验证档位判定，桩返回「未登录」，写路径仍由 view 拒绝
      readWorkOwner: async () => null,
      listWorkItemPage: () => ({ ok: true, items: [], nextCursor: null }),
      getWorkItem: () => null,
      workAutoAdvance: () => ({ autoAdvance: false, hasWorkspace: false, collecting: false, lastRun: null, dayPolicyNote: null }),
      workSessionRunState: () => null,
      // 飞书写操作：本文件只验证档位判定，桩返回最简结果（view 档位应在调用前就拒绝）
      completeWorkItem: () => false,
      setWorkItemKind: () => false,
      deleteWorkItem: () => false,
      listWorkMemory: () => ({ entries: [], roots: [] }),
      saveWorkMemory: () => ({ ok: false, error: "dir_not_allowed" }),
      removeWorkMemory: () => false,
      connect: () => {
        const peer = new Peer();
        sink.push(peer);
        return peer as unknown as WebSocket;
      },
    };
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "zen-mobile-access-"));
    file = join(dir, "remote-device.json");
    peers = [];
    continueChat.mockClear();
    resolveAsk.mockClear();
    setSessionModel.mockClear();
    createSession.mockClear();
    runTaskNow.mockClear();
    acceptTask.mockClear();
    archiveSession.mockClear();
    broadcast.mockClear();
    bridge = new RemoteBridge(depsFor(file, peers));
  });

  afterEach(async () => {
    bridge.shutdown();
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  /** 桌面开启远程并完成中继握手；access 省略表示不写档位字段（等同旧配对记录）。 */
  async function online(access?: "view" | "operate") {
    await bridge.start();
    await bridge.setConfig({ enabled: true, relayUrl: "wss://relay.example.test", deviceName: "My Mac" });
    if (access) await bridge.setAccess(access);
    const peer = peers.at(-1)!;
    peer.open();
    peer.receive({ type: "ready" });
    return peer;
  }

  it("M1 只读设备绕过界面直接请求写动作（含任务/归档）：一律 read-only 且无副作用", async () => {
    const peer = await online();
    // 先造一条真实待答问询，用来验证只读回答既不落答案也不触发「已答」推送。
    bridge.forwardAgentEvent({ type: "ask_user", sessionId: "s1", question: {
      askId: "a1", toolCallId: "t1", question: "选哪个？", options: [{ label: "A", priority: "recommended" }, "B"],
      multiSelect: false, allowFreeText: true,
    } } as AgentStreamEvent);
    peer.sent.length = 0;

    const writes = [
      { id: "w1", action: "message.send", sessionId: "s1", text: "绕过界面发消息" },
      { id: "w2", action: "ask.answer", sessionId: "s1", askId: "a1", answer: "A" },
      { id: "w3", action: "session.model", sessionId: "s1", providerId: "p", modelId: "m" },
      { id: "w4", action: "sessions.create", workspaceId: "common" },
      // 不存在的 askId 也应先被挡在 read-only，而不是回「ask expired」透露待答集合。
      { id: "w5", action: "ask.answer", sessionId: "s1", askId: "ghost", answer: "A" },
      // 本批登记的归档与任务写动作同样先被档位拦下（不校验 id，先拒绝）。
      { id: "w6", action: "sessions.archive", sessionId: "s1" },
      { id: "w7", action: "tasks.start", taskId: "t1" },
      { id: "w8", action: "tasks.accept", taskId: "t1" },
      // 飞书任务的完成 / 分类 / 删除与记忆写入同样先被档位拦下
      { id: "w9", action: "work.items.complete", itemId: "w1" },
      { id: "w10", action: "work.items.set-kind", itemId: "w1", kind: "daily" },
      { id: "w11", action: "work.items.delete", itemId: "w1" },
      { id: "w12", action: "work.memory.save", projectName: "zen", dirToken: "0123456789abcdef" },
      { id: "w13", action: "work.memory.remove", memoryId: "m1" },
    ];
    for (const frame of writes) {
      peer.receive({ type: "request", ...frame });
      expect(peer.sent.at(-1)).toEqual({ type: "response", id: frame.id, ok: false, error: "read-only" });
    }
    expect(continueChat).not.toHaveBeenCalled();
    expect(resolveAsk).not.toHaveBeenCalled();
    expect(setSessionModel).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(archiveSession).not.toHaveBeenCalled();
    expect(runTaskNow).not.toHaveBeenCalled();
    expect(acceptTask).not.toHaveBeenCalled();
    // 无额外推送：出站流量只有拒绝回执（没有 ask.resolved / event）。
    expect(peer.sent.every((frame) => frame.type === "response")).toBe(true);
    // 待答集合未被删改：收件箱仍能读到这条问询。
    peer.receive({ type: "request", id: "asks", action: "ask.list" });
    const inbox = peer.sent.at(-1) as { ok: boolean; data: { asks: Array<{ ask: { askId: string } }> } };
    expect(inbox.ok).toBe(true);
    expect(inbox.data.asks.map((item) => item.ask.askId)).toEqual(["a1"]);

    // 只读仍可读：会话列表 / 详情 / 目录照常放行。
    peer.receive({ type: "request", id: "list", action: "sessions.list" });
    expect(peer.sent.at(-1)).toMatchObject({ id: "list", ok: true });
    peer.receive({ type: "request", id: "get", action: "sessions.get", sessionId: "s1" });
    // sessions.get 要读真实模型窗口（异步），等回包到达再断言。
    await vi.waitFor(() => expect(peer.sent.at(-1))
      .toMatchObject({ id: "get", ok: true, data: { messages: [{ content: "hello" }] } }));
    peer.receive({ type: "request", id: "catalog", action: "catalog.list" });
    await vi.waitFor(() => expect(peer.sent.at(-1)).toMatchObject({ id: "catalog", ok: true }));
  });

  it("M2 表外动作默认拒绝：两个档位都不放行，且无副作用", async () => {
    const peer = await online("operate");
    expect(bridge.getConfig().access).toBe("operate");
    const unknown = [
      { id: "u1", action: "agent.approve", sessionId: "s1" },
      // 近似但不存在的动作名（含大小写/单复数差异）都要被表外拒绝。
      { id: "u2", action: "sessions.rename", sessionId: "s1" },
      { id: "u3", action: "task.start", sessionId: "s1" },
      { id: "u12", action: "tasks.approve", taskId: "t1" },
      { id: "u4", action: "message.send ", sessionId: "s1", text: "尾随空格" },
      { id: "u5", action: "MESSAGE.SEND", sessionId: "s1", text: "大小写" },
      { id: "u6", action: "__proto__" },
      { id: "u7", action: "constructor" },
      { id: "u8", action: "" },
      { id: "u9" },
      { id: "u10", action: 123 },
    ];
    for (const frame of unknown) {
      peer.receive({ type: "request", ...frame });
      expect(peer.sent.at(-1)).toEqual({ type: "response", id: frame.id, ok: false, error: "unsupported action" });
    }
    expect(continueChat).not.toHaveBeenCalled();
    expect(resolveAsk).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(setSessionModel).not.toHaveBeenCalled();

    // 只读档位下同一批动作仍然拒绝（失败原因不同，但同样不放行）。
    await bridge.setAccess("view");
    peer.receive({ type: "request", id: "u11", action: "agent.approve", sessionId: "s1" });
    expect(peer.sent.at(-1)).toEqual({ type: "response", id: "u11", ok: false, error: "unsupported action" });
    expect(continueChat).not.toHaveBeenCalled();
  });

  it("M3 旧配对记录无 access 字段：按只读判定，磁盘逐字节不被写回", async () => {
    await writeFile(file, JSON.stringify(legacyFile()), { mode: 0o600 });
    const before = await readFile(file, "utf8");
    expect((await bridge.start()).access).toBe("view");
    expect(await readFile(file, "utf8")).toBe(before);
    const peer = peers.at(-1)!;
    peer.open();
    peer.receive({ type: "ready" });
    peer.receive({ type: "request", id: "send", action: "message.send", sessionId: "s1", text: "hi" });
    expect(peer.sent.at(-1)).toMatchObject({ id: "send", ok: false, error: "read-only" });
    expect(continueChat).not.toHaveBeenCalled();
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("M3 旧记录带废弃账号时触发的清理写盘不补默认档位", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zen-mobile-access-legacy-"));
    const target = join(directory, "remote-device.json");
    await writeFile(target, JSON.stringify({ ...legacyFile(), username: "u", password: "p" }), { mode: 0o600 });
    const sink: Peer[] = [];
    const local = new RemoteBridge(depsFor(target, sink));
    try {
      expect((await local.start()).access).toBe("view");
      const saved = JSON.parse(await readFile(target, "utf8")) as Record<string, unknown>;
      expect(Object.hasOwn(saved, "access")).toBe(false);
      expect(Object.hasOwn(saved, "username")).toBe(false);
      expect(saved.secret).toBe(SECRET);
    } finally {
      local.shutdown();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("M3 迁移只针对缺失字段：显式 operate 保留，非法值按只读", async () => {
    await writeFile(file, JSON.stringify({ ...legacyFile(), access: "operate" }), { mode: 0o600 });
    expect((await bridge.start()).access).toBe("operate");
    const peer = peers.at(-1)!;
    peer.open();
    peer.receive({ type: "ready" });
    peer.receive({ type: "request", id: "send", action: "message.send", sessionId: "s1", text: "hi" });
    expect(peer.sent.at(-1)).toMatchObject({ id: "send", ok: true });
    expect(continueChat).toHaveBeenCalledTimes(1);

    await writeFile(file, JSON.stringify({ ...legacyFile(), access: "Operate" }), { mode: 0o600 });
    const sink: Peer[] = [];
    const second = new RemoteBridge(depsFor(file, sink));
    try {
      expect((await second.start()).access).toBe("view");
    } finally {
      second.shutdown();
    }
  });

  it("M4 降级：通知中继、迟到请求按新档位拒绝、重连不恢复旧权限", async () => {
    vi.useFakeTimers();
    const peer = await online("operate");
    expect(peer.sent).toContainEqual({ type: "device.access", access: "operate" });
    await bridge.setAccess("view");
    // 中继据此断开手机现有连接；同时向界面广播新档位。
    expect(peer.sent.at(-1)).toEqual({ type: "device.access", access: "view" });
    expect(broadcast).toHaveBeenCalledWith("remote:status", expect.objectContaining({ access: "view" }));
    expect(JSON.parse(await readFile(file, "utf8")).access).toBe("view");

    // 降级前已在队列里的写请求：按新档位拒绝且无副作用。
    for (const frame of [
      { id: "late1", action: "message.send", sessionId: "s1", text: "迟到" },
      { id: "late2", action: "sessions.create", workspaceId: "common" },
      { id: "late3", action: "session.model", sessionId: "s1", providerId: "p", modelId: "m" },
      { id: "late4", action: "sessions.archive", sessionId: "s1" },
      { id: "late5", action: "tasks.start", taskId: "t1" },
      { id: "late6", action: "tasks.accept", taskId: "t1" },
    ]) {
      peer.receive({ type: "request", ...frame });
      expect(peer.sent.at(-1)).toMatchObject({ id: frame.id, ok: false, error: "read-only" });
    }
    expect(continueChat).not.toHaveBeenCalled();
    expect(archiveSession).not.toHaveBeenCalled();
    expect(runTaskNow).not.toHaveBeenCalled();
    expect(acceptTask).not.toHaveBeenCalled();

    // 设备重连：档位来自磁盘，仍是只读；不会因为「刚才还是 operate」恢复旧权限。
    peer.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    const fresh = peers.at(-1)!;
    expect(fresh).not.toBe(peer);
    fresh.open();
    fresh.receive({ type: "ready" });
    expect(fresh.sent).toContainEqual({ type: "device.access", access: "view" });
    fresh.receive({ type: "request", id: "again", action: "message.send", sessionId: "s1", text: "again" });
    expect(fresh.sent.at(-1)).toMatchObject({ id: "again", ok: false, error: "read-only" });
    expect(continueChat).not.toHaveBeenCalled();
    expect(bridge.getConfig()).toMatchObject({ enabled: true, access: "view" });
  });

  it("M4 撤销：回到只读 + 换 secret + 断连，重新启用仍是只读", async () => {
    vi.useFakeTimers();
    const peer = await online("operate");
    const oldSecret = peer.sent.find((frame) => frame.type === "hello")?.secret as string;
    const revoking = bridge.revoke();
    const rotate = peer.sent.at(-1) as Record<string, unknown>;
    expect(rotate).toMatchObject({ type: "device.rotate" });
    expect(rotate.secret).not.toBe(oldSecret);
    peer.receive({ type: "device.rotated" });
    expect(await revoking).toMatchObject({ enabled: false, access: "view", status: "disabled" });
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ enabled: false, access: "view", secret: rotate.secret });

    await vi.advanceTimersByTimeAsync(40_000);
    expect(peers).toHaveLength(1); // 撤销后不再自动重连

    await bridge.setConfig({ enabled: true });
    const fresh = peers.at(-1)!;
    fresh.open();
    expect(fresh.sent[0]).toMatchObject({ type: "hello", secret: rotate.secret });
    fresh.receive({ type: "ready" });
    expect(fresh.sent).toContainEqual({ type: "device.access", access: "view" });
    fresh.receive({ type: "request", id: "post-revoke", action: "message.send", sessionId: "s1", text: "hi" });
    expect(fresh.sent.at(-1)).toMatchObject({ id: "post-revoke", ok: false, error: "read-only" });
  });

  it("M7 桌面档位切换：setAccess 生效并广播，重复值与非法值处理正确", async () => {
    const peer = await online();
    expect(bridge.getConfig().access).toBe("view");
    broadcast.mockClear();

    expect((await bridge.setAccess("operate")).access).toBe("operate");
    expect(peer.sent.at(-1)).toEqual({ type: "device.access", access: "operate" });
    expect(broadcast).toHaveBeenCalledWith("remote:status", expect.objectContaining({ access: "operate" }));

    // 重复设置同档位：不重写文件、不重复下发。
    const before = await readFile(file, "utf8");
    peer.sent.length = 0;
    expect((await bridge.setAccess("operate")).access).toBe("operate");
    expect(peer.sent).toEqual([]);
    expect(await readFile(file, "utf8")).toBe(before);

    for (const bad of ["admin", "OPERATE", "", null, 1, true, { access: "operate" }]) {
      await expect(bridge.setAccess(bad)).rejects.toThrow("无效的设备权限");
    }
    expect(bridge.getConfig().access).toBe("operate");
    expect(JSON.parse(await readFile(file, "utf8")).access).toBe("operate");
  });
});
