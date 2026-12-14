import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";

import { pairingStore } from "./pairingStore";
import { useRemote } from "./useRemote";

vi.mock("./pairingStore", () => ({
  pairingStore: { load: vi.fn(), save: vi.fn(), remove: vi.fn() },
}));

enableAutoUnmount(afterEach);

const origin = "https://relay.example.test:8085";
const token = "a".repeat(64);
const pairing = { origin, deviceId: "d1", deviceName: "Laptop", token };
const session = { id: "s1", title: "项目讨论", state: "idle" };

class MockSocket {
  static instances: MockSocket[] = [];
  static OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public readonly url: string) { MockSocket.instances.push(this); }
  open() { this.readyState = MockSocket.OPEN; this.onopen?.(); }
  close() { this.readyState = 3; this.onclose?.(); }
  send() {}
  emit(frame: object) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

function response(status: number, data?: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

/** 在当前请求发出后控制响应时机，模拟慢网下返回顺序与操作顺序不一致。 */
function holdNextResponse() {
  let resolve!: (result: ReturnType<typeof response>) => void;
  fetchMock.mockImplementationOnce(() => new Promise((release) => { resolve = release; }));
  return (data: unknown, status = 200) => resolve(response(status, data));
}

const updatedAt = Date.UTC(2026, 4, 6, 3, 20);
const workItem = {
  id: "w1", title: "整理飞书任务", status: "todo", ownerName: "张三", dueAt: updatedAt,
  projectHint: null, updatedAt, hasSession: true,
};
let sendFailure: { status: number; error: string } | null;
/** 会话快照：默认只有会话信息，用例按需补 usage / parts */
let sessionDetail: { session: typeof session; messages: unknown[]; usage?: unknown } = { session, messages: [] };
/** /api/status 的档位与错误：默认已配对且可操作，配对补拉的用例按需改档位 / 模拟失败 */
let statusAccess: "view" | "operate" | undefined = "operate";
let statusFailure: number | null = null;
/** 用例可挂起 /api/status 的响应，模拟「配对后马上销毁，响应迟到」 */
let statusHold: Promise<void> | null = null;
let releaseStatus: (() => void) | null = null;
/** 飞书收集：默认一个任务 + 一条自动化概况，用例按需改 */
let workFeed: object;
let workDetails: Record<string, object>;
let workFailure: { status: number; error: string } | null = null;
/** 飞书列表请求过的完整 URL（用来断言 status 筛选与回读次数） */
let workRequests: string[] = [];
/** 写操作（完成/分类/删除）实际发出的请求体 */
let workWrites: { id: string; action: string; body: Record<string, unknown> }[] = [];
let workWriteFailure: { status: number; error: string } | null = null;
/** 记忆接口：列表、保存结果与失败码 */
let memoryList: { entries: object[]; roots: object[] };
let memoryReadFailure: { status: number; error: string } | null = null;
let memoryWrite: { status: number; error: string; ok: boolean } = { status: 0, error: "", ok: true };
const dirToken = "0123456789abcdef";
const rootToken = "fedcba9876543210";
const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
  const path = new URL(url).pathname;
  if (path === "/api/pair") {
    return response(200, { deviceId: pairing.deviceId, deviceName: pairing.deviceName, token });
  }
  if (path === "/api/logout") return response(204);
  // 已配对且桌面给了操作权限：下面的用例要真正走到写请求，才能验证 403 的处理。
  if (path === "/api/status") {
    if (statusFailure) return response(statusFailure, { error: "relay down" });
    const data = { paired: true, online: true, deviceId: pairing.deviceId, ...(statusAccess ? { access: statusAccess } : {}) };
    if (statusHold) await statusHold;
    return response(200, data);
  }
  if (path === "/api/sessions/s1/messages" && options?.method === "POST") {
    return sendFailure ? response(sendFailure.status, { error: sendFailure.error }) : response(200, { ok: true });
  }
  if (path === "/api/sessions") return response(200, { sessions: [session], workspaces: [{ id: "common", name: "公共区" }] });
  if (path === "/api/sessions/s1") return response(200, sessionDetail);
  // 记忆：列表与写操作共用 /api/work-memory，删除走 /:id/remove。
  if (path === "/api/work-memory") {
    if (options?.method === "POST") {
      if (memoryWrite.status) return response(memoryWrite.status, { error: memoryWrite.error });
      return response(200, memoryWrite.ok ? { ok: true, entry: memoryList.entries[0] } : { ok: false, error: memoryWrite.error });
    }
    return memoryReadFailure
      ? response(memoryReadFailure.status, { error: memoryReadFailure.error })
      : response(200, memoryList);
  }
  if (/^\/api\/work-memory\/[^/]+\/remove$/.test(path) && options?.method === "POST") {
    return memoryWrite.status ? response(memoryWrite.status, { error: memoryWrite.error }) : response(200, { ok: true });
  }
  if (path === "/api/work-items") {
    workRequests.push(url);
    return workFailure ? response(workFailure.status, { error: workFailure.error }) : response(200, workFeed);
  }
  if (path.startsWith("/api/work-items/")) {
    // 写操作：完成 / 分类 / 删除（中继要求带 JSON 头 + 空对象占位）
    const action = /^\/api\/work-items\/([^/]+)\/(complete|kind|delete)$/.exec(path);
    if (action && options?.method === "POST") {
      workWrites.push({
        id: decodeURIComponent(action[1]!),
        action: action[2]!,
        body: JSON.parse(String(options.body ?? "{}")) as Record<string, unknown>,
      });
      return workWriteFailure
        ? response(workWriteFailure.status, { error: workWriteFailure.error })
        : response(200, { ok: true, status: "done" });
    }
    const detail = workDetails[decodeURIComponent(path.slice("/api/work-items/".length))];
    return detail ? response(200, detail) : response(404, { error: "work_item_unavailable" });
  }
  throw new Error(`Unexpected request: ${url}`);
});

function harness(store = pairingStore) {
  let api: ReturnType<typeof useRemote> | null = null;
  const wrapper = mount(defineComponent({
    setup() { api = useRemote(store); return () => h("div"); },
  }));
  return { wrapper, get api() { return api!; } };
}

async function ready() {
  storedPairing = pairing;
  const app = harness();
  await flushPromises();
  await app.api.start();
  await flushPromises();
  MockSocket.instances.at(-1)!.open();
  await app.api.selectSession("s1");
  await flushPromises();
  return app;
}

let storedPairing: typeof pairing | null;

beforeEach(() => {
  vi.stubEnv("VITE_VELA_RELAY_URL", "");
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", MockSocket);
  fetchMock.mockClear();
  MockSocket.instances = [];
  storedPairing = null;
  sendFailure = null;
  sessionDetail = { session, messages: [] };
  statusAccess = "operate";
  statusFailure = null;
  statusHold = null;
  releaseStatus = null;
  workFailure = null;
  workRequests = [];
  workWrites = [];
  workWriteFailure = null;
  memoryReadFailure = null;
  memoryWrite = { status: 0, error: "", ok: true };
  memoryList = {
    entries: [
      { id: "m1", projectName: "zen", aliases: ["Vela"], currentVersion: "v1", enabled: true,
        dirToken, dirLabel: "zen" },
      { id: "m2", projectName: "旧项目", aliases: [], currentVersion: null, enabled: false,
        dirToken: null, dirLabel: null },
    ],
    roots: [{ token: rootToken, label: "", children: [{ token: dirToken, label: "zen" }] }],
  };
  workFeed = {
    accountScope: "lark-account-a",
    items: [workItem, { ...workItem, id: "w2", title: "补齐周报", hasSession: false }],
    nextCursor: "cursor-1",
    auto: {
      autoAdvance: true,
      hasWorkspace: false,
      collecting: false,
      lastRun: { at: updatedAt, ok: true, itemsNew: 2, error: null },
      dayPolicyNote: "年度法定日期未覆盖当前年份，自动收集已暂停",
    },
  };
  workDetails = {
    w1: {
      item: {
        ...workItem,
        goal: "把飞书任务推进到完成",
        blockedReason: "run_failed",
        sources: [{ kind: "chat", name: "项目群", authorName: "张三", sentAt: updatedAt, excerpt: "请今天跟进一下" }],
      },
      session: { sessionId: "s1", state: "unknown", title: "推进：整理飞书任务", lastActivityAt: updatedAt, note: "状态未同步" },
    },
    w2: {
      item: { ...workItem, id: "w2", title: "补齐周报", hasSession: false, goal: "", blockedReason: null, sources: [] },
      session: null,
    },
  };
  vi.mocked(pairingStore.load).mockReset().mockImplementation(async () => storedPairing);
  vi.mocked(pairingStore.save).mockReset().mockImplementation(async (value) => { storedPairing = value; });
  vi.mocked(pairingStore.remove).mockReset().mockImplementation(async () => { storedPairing = null; });
});

describe("useRemote 403 处理", () => {
  it("只读拒绝只提示，不清配对", async () => {
    sendFailure = { status: 403, error: "read-only" };
    const app = await ready();
    expect(await app.api.send("你好")).toBe(false);
    expect(app.api.error.value).toContain("只读");
    expect(pairingStore.remove).not.toHaveBeenCalled();
    expect(storedPairing).toEqual(pairing);
    expect(app.api.paired.value).toBe(true);
  });

  it("其它 403 仍按配对失效提示，但不清配对", async () => {
    sendFailure = { status: 403, error: "invalid origin" };
    const app = await ready();
    expect(await app.api.send("你好")).toBe(false);
    expect(app.api.error.value).toBe("配对已失效，请重新配对。");
    expect(pairingStore.remove).not.toHaveBeenCalled();
    expect(storedPairing).toEqual(pairing);
  });
});

describe("useRemote 异步状态隔离", () => {
  it("解除配对清空草稿、问询和目录，旧设备的响应不能在重新配对后恢复", async () => {
    const { api } = await ready();
    api.setDraft("未发送");
    MockSocket.instances.at(-1)!.emit({ type: "ask", sessionId: "s1", ask: { askId: "a", question: "待答" } });
    fetchMock.mockResolvedValueOnce(response(200, { models: [{ modelId: "old" }] }));
    await api.refreshCatalog();
    expect(api.asks.value).toHaveLength(1);
    expect(api.catalog.value.models).toHaveLength(1);
    const release = holdNextResponse();
    const pending = api.refreshTasks();
    await api.disconnect();
    expect(api.drafts.value).toEqual({});
    expect(api.asks.value).toEqual([]);
    expect(api.catalog.value).toEqual({ models: [], tools: [], skills: [] });
    await api.pair(origin, "12345678");
    release({ tasks: [{ id: "old", title: "旧任务" }] });
    await pending;
    expect(api.tasks.value).toEqual([]);
  });

  it("发送后切到另一个会话，旧会话的回读不会中断新会话快照", async () => {
    const { api } = await ready();
    const sent = holdNextResponse();
    const sending = api.send("你好");
    const opened = holdNextResponse();
    const switching = api.selectSession("s2");
    sent({ ok: true });
    expect(await sending).toBe(true);
    opened({ session: { ...session, id: "s2" }, messages: [{ id: "m2", role: "user", content: "新会话" }] });
    await switching;
    expect(api.selected.value?.id).toBe("s2");
    expect(api.messages.value[0]?.content).toBe("新会话");
  });

  it("消息已发送时，列表刷新失败仍返回发送成功并提示刷新错误", async () => {
    const { api } = await ready();
    fetchMock.mockResolvedValueOnce(response(200, { ok: true }))
      .mockResolvedValueOnce(response(200, sessionDetail))
      .mockResolvedValueOnce(response(503));
    expect(await api.send("你好")).toBe(true);
    expect(api.error.value).toContain("503");
  });

  it("加载历史期间收到的增量不被较早的消息页覆盖", async () => {
    const { api } = await ready();
    const socket = MockSocket.instances.at(-1)!;
    socket.emit({ type: "status", online: true });
    await flushPromises();
    const delta = (text: string) => socket.emit({ type: "event", sessionId: "s1", event: { type: "delta", text } });
    api.olderCursor.value = "1";
    delta("正在");
    const older = holdNextResponse();
    const pending = api.loadOlder();
    delta("处理");
    older({ session, messages: [{ id: "old", role: "user", content: "旧消息" }] });
    await pending;
    expect(api.messages.value.map((item) => item.content)).toEqual(["旧消息", "正在处理"]);
  });
});

describe("useRemote 快照扩字段", () => {
  it("解析 usage 与工具段，缺字段的消息不带 parts", async () => {
    sessionDetail = {
      session,
      usage: { inputTokens: 64_000, contextWindow: 128_000 },
      messages: [
        {
          id: "m1", role: "assistant", content: "已派发",
          parts: [
            { type: "tool", toolCallId: "c1", toolName: "spawnAgent", state: "ok", summary: "已派发",
              delegate: { name: "helper", task: "汇总日志", status: "running", expert: "后端专家", extra: "SECRET" } },
            { type: "tool", toolCallId: "c2", toolName: "readFile" },
            { type: "text", text: "忽略" },
          ],
        },
        { id: "m2", role: "assistant", content: "没有工具段" },
      ],
    };
    const app = await ready();
    expect(app.api.contextPercent.value).toBe(50);
    expect(app.api.usage.value).toEqual({ inputTokens: 64_000, contextWindow: 128_000 });
    expect(app.api.messages.value[0]!.parts).toEqual([
      expect.objectContaining({ toolCallId: "c1", toolName: "spawnAgent", state: "ok",
        delegate: { name: "helper", task: "汇总日志", status: "running", expert: "后端专家" } }),
      expect.objectContaining({ toolCallId: "c2", state: "" }),
    ]);
    expect(app.api.messages.value[1]).not.toHaveProperty("parts");
  });

  it("没有 usage 或数值不合法时占比为 null", async () => {
    const app = await ready();
    expect(app.api.contextPercent.value).toBeNull();
    expect(app.api.usage.value).toBeNull();

    const reopen = async () => {
      app.api.leaveSession();
      await app.api.selectSession("s1");
      await flushPromises();
    };

    sessionDetail = { session, usage: { inputTokens: 10, contextWindow: 0 }, messages: [] };
    await reopen();
    expect(app.api.contextPercent.value).toBeNull();

    sessionDetail = { session, usage: null, messages: [] };
    await reopen();
    expect(app.api.contextPercent.value).toBeNull();
  });
});

describe("useRemote 新配对补拉桌面档位", () => {
  /** 未配对启动：等 onMounted 的 start 收尾，loading/busy 才会释放 */
  async function unpaired() {
    const app = harness();
    await flushPromises();
    return app;
  }

  function paths() {
    return fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname);
  }

  it("配对成功后先补拉 /api/status，operate 档位直接可操作", async () => {
    statusAccess = "operate";
    const app = await unpaired();
    expect(await app.api.pair(origin, "12345678")).toBe(true);
    await flushPromises();

    expect(app.api.paired.value).toBe(true);
    expect(app.api.access.value).toBe("operate");
    expect(app.api.accessKnown.value).toBe(true);
    expect(app.api.readOnly.value).toBe(false);
    // 配对后确实补拉了一次状态，且顺序在配对之后
    expect(paths()).toEqual(["/api/pair", "/api/status"]);
  });

  it("补拉返回 view 时按只读渲染", async () => {
    statusAccess = "view";
    const app = await unpaired();
    expect(await app.api.pair(origin, "12345678")).toBe(true);
    await flushPromises();

    expect(app.api.access.value).toBe("view");
    expect(app.api.accessKnown.value).toBe(true);
    expect(app.api.readOnly.value).toBe(true);
  });

  it("补拉失败：配对保留、档位保持未知（不默认放开）", async () => {
    statusFailure = 503;
    const app = await unpaired();
    expect(await app.api.pair(origin, "12345678")).toBe(true);
    await flushPromises();

    expect(storedPairing).toEqual({ origin, deviceId: pairing.deviceId, deviceName: pairing.deviceName, token });
    expect(app.api.paired.value).toBe(true);
    // 未知档位不是「确实只读」，也不放开成可操作
    expect(app.api.access.value).toBeNull();
    expect(app.api.accessKnown.value).toBe(false);
    expect(app.api.readOnly.value).toBe(true);
    expect(app.api.error.value).toBe("");
    // 连接照常建立，档位等中继状态帧 / 重连补上
    expect(MockSocket.instances.length).toBe(1);
  });

  it("配对后立即销毁：迟到的 /api/status 不写状态", async () => {
    statusHold = new Promise<void>((resolve) => { releaseStatus = resolve; });
    const app = await unpaired();
    const done = app.api.pair(origin, "12345678");
    await flushPromises();
    expect(app.api.paired.value).toBe(true);

    app.wrapper.unmount();
    releaseStatus!();
    expect(await done).toBe(true);
    await flushPromises();

    expect(app.api.access.value).toBeNull();
    expect(app.api.accessKnown.value).toBe(false);
    expect(app.api.online.value).toBe(false);
    expect(app.api.paired.value).toBe(false);
    // 销毁后不再建连
    expect(MockSocket.instances.length).toBe(0);
  });
});

describe("useRemote 飞书收集（只读）", () => {
  it("解析列表、自动化概况与分页游标", async () => {
    const app = await ready();
    await app.api.refreshWorkItems();
    await flushPromises();

    expect(app.api.workItems.value.map((item) => item.id)).toEqual(["w1", "w2"]);
    expect(app.api.workItems.value[0]).toEqual(expect.objectContaining({
      status: "todo", ownerName: "张三", hasSession: true, updatedAt,
    }));
    expect(app.api.workNextCursor.value).toBe("cursor-1");
    expect(app.api.workAuto.value).toEqual({
      autoAdvance: true,
      hasWorkspace: false,
      collecting: false,
      lastRun: { at: updatedAt, ok: true, itemsNew: 2, error: null },
      dayPolicyNote: "年度法定日期未覆盖当前年份，自动收集已暂停",
    });
    expect(app.api.accountScope.value).toBe("lark-account-a");
    expect(app.api.workError.value).toBe("");
  });

  it("只读设备同样能读飞书任务", async () => {
    statusAccess = "view";
    const app = await ready();
    expect(app.api.readOnly.value).toBe(true);
    await app.api.refreshWorkItems();
    await flushPromises();
    expect(app.api.workItems.value).toHaveLength(2);
  });

  it("打开详情：保留来源摘要与未知会话状态，不推断完成", async () => {
    const app = await ready();
    await app.api.refreshWorkItems();
    await app.api.openWorkItem("w1");
    await flushPromises();

    expect(app.api.workSelectedId.value).toBe("w1");
    expect(app.api.workDetail.value?.item.goal).toBe("把飞书任务推进到完成");
    expect(app.api.workDetail.value?.item.sources[0]).toEqual(expect.objectContaining({ kind: "chat", name: "项目群" }));
    expect(app.api.workDetail.value?.session?.state).toBe("unknown");
    expect(app.api.workDetail.value?.session?.note).toBe("状态未同步");

    app.api.leaveWorkItem();
    expect(app.api.workSelectedId.value).toBeNull();
    expect(app.api.workDetail.value).toBeNull();
    // 收起详情不清列表，返回列表即可继续看
    expect(app.api.workItems.value).toHaveLength(2);
  });

  it("换号后清空旧账号的列表与详情", async () => {
    const app = await ready();
    await app.api.refreshWorkItems();
    await app.api.openWorkItem("w1");
    await flushPromises();
    expect(app.api.workDetail.value?.item.id).toBe("w1");

    workFeed = {
      accountScope: "lark-account-b",
      items: [{ ...workItem, id: "w9", title: "另一个账号的任务" }],
      nextCursor: null,
      auto: { autoAdvance: false, hasWorkspace: true, collecting: true, lastRun: null, dayPolicyNote: null },
    };
    await app.api.refreshWorkItems();
    await flushPromises();

    expect(app.api.accountScope.value).toBe("lark-account-b");
    expect(app.api.workItems.value.map((item) => item.id)).toEqual(["w9"]);
    expect(app.api.workSelectedId.value).toBeNull();
    expect(app.api.workDetail.value).toBeNull();
    expect(app.api.workAuto.value).toEqual(expect.objectContaining({ autoAdvance: false, collecting: true }));
  });

  it("飞书未登录给出明确错误码，不清配对", async () => {
    workFailure = { status: 409, error: "lark_not_logged_in" };
    const app = await ready();
    await app.api.refreshWorkItems();
    await flushPromises();

    expect(app.api.workErrorCode.value).toBe("lark_not_logged_in");
    expect(app.api.workError.value).toContain("飞书未登录");
    expect(app.api.workItems.value).toHaveLength(0);
    expect(app.api.paired.value).toBe(true);
    expect(pairingStore.remove).not.toHaveBeenCalled();
  });

  it("任务不存在时按不可用提示，不渲染空详情", async () => {
    const app = await ready();
    await app.api.openWorkItem("missing");
    await flushPromises();

    expect(app.api.workErrorCode.value).toBe("work_item_unavailable");
    expect(app.api.workError.value).toContain("不可见");
    expect(app.api.workDetail.value).toBeNull();
    expect(app.api.workSelectedId.value).toBe("missing");
  });
});

describe("useRemote 飞书收集（筛选与写操作）", () => {
  it("快速切换筛选后忽略旧列表和分页响应", async () => {
    const { api } = await ready();
    await api.refreshWorkItems();
    const more = holdNextResponse();
    const loadingMore = api.loadMoreWorkItems();
    const filter = holdNextResponse();
    const filtering = api.setWorkFilter("advancing");
    workFeed = { ...workFeed, items: [{ ...workItem, id: "w3", status: "pending_confirm" }], nextCursor: null };
    await api.setWorkFilter("pending_confirm");
    expect(api.workMoreLoading.value).toBe(false);
    filter({ ...workFeed, items: [{ ...workItem, id: "w4" }] });
    await filtering;
    more({ ...workFeed, items: [{ ...workItem, id: "w5" }], nextCursor: "cursor-2" });
    await loadingMore;
    expect(api.workItems.value.map((item) => item.id)).toEqual(["w3"]);
    expect(api.workNextCursor.value).toBeNull();
  });

  it("前一个筛选失败时不提前关闭当前加载态或显示过期错误", async () => {
    const { api } = await ready();
    const older = holdNextResponse();
    const first = api.refreshWorkItems();
    const newer = holdNextResponse();
    const second = api.setWorkFilter("advancing");
    older({}, 500);
    await first;
    expect(api.workError.value).toBe("");
    expect(api.workItemsLoading.value).toBe(true);
    newer(workFeed);
    await second;
    expect(api.workItemsLoading.value).toBe(false);
  });

  it("切换 Tab 带 status 重拉，回到全部时不带 status", async () => {
    const app = await ready();
    await app.api.setWorkFilter("advancing");
    await flushPromises();

    expect(app.api.workFilter.value).toBe("advancing");
    expect(workRequests.at(-1)).toBe(`${origin}/api/work-items?status=advancing`);

    await app.api.setWorkFilter("all");
    await flushPromises();
    expect(workRequests.at(-1)).toBe(`${origin}/api/work-items`);
    // 同一 Tab 重复点击不重复请求
    const calls = workRequests.length;
    await app.api.setWorkFilter("all");
    await flushPromises();
    expect(workRequests.length).toBe(calls);
  });

  it("分页沿用当前状态筛选", async () => {
    const app = await ready();
    await app.api.setWorkFilter("pending_confirm");
    await flushPromises();
    workRequests = [];
    workFeed = { ...workFeed as object, nextCursor: "cursor-2" };
    await app.api.loadMoreWorkItems();
    await flushPromises();

    expect(workRequests.at(-1)).toBe(`${origin}/api/work-items?status=pending_confirm&cursor=cursor-1`);
  });

  it("标记完成发出 POST 并回读列表与详情", async () => {
    const app = await ready();
    await app.api.refreshWorkItems();
    await app.api.openWorkItem("w1");
    await flushPromises();
    const listCalls = workRequests.length;

    expect(await app.api.completeWorkItem("w1")).toBe(true);
    await flushPromises();

    expect(workWrites).toEqual([{ id: "w1", action: "complete", body: {} }]);
    expect(app.api.workNotice.value).toContain("已标记完成");
    // 回读：详情与列表都重新请求（列表按当前筛选条件）
    expect(fetchMock.mock.calls.some(([url, options]) =>
      String(url) === `${origin}/api/work-items/w1` && (options as RequestInit | undefined)?.method === "GET")).toBe(true);
    expect(workRequests.length).toBeGreaterThan(listCalls);
  });

  it("纠正分类把 kind 原样发给中继", async () => {
    const app = await ready();
    await app.api.refreshWorkItems();
    await app.api.openWorkItem("w1");
    await flushPromises();

    expect(await app.api.setWorkItemKind("w1", "daily")).toBe(true);
    expect(workWrites.at(-1)).toEqual({ id: "w1", action: "kind", body: { kind: "daily" } });
    expect(app.api.workNotice.value).toContain("分类已更新");
  });

  it("删除后从列表移除并收起详情，提示保留关联会话", async () => {
    const app = await ready();
    await app.api.refreshWorkItems();
    await app.api.openWorkItem("w1");
    await flushPromises();

    expect(await app.api.deleteWorkItem("w1")).toBe(true);
    await flushPromises();

    expect(workWrites.at(-1)).toEqual({ id: "w1", action: "delete", body: {} });
    expect(app.api.workItems.value.map((item) => item.id)).toEqual(["w2"]);
    expect(app.api.workSelectedId.value).toBeNull();
    expect(app.api.workNotice.value).toContain("关联会话");
  });

  it("只读档位不发写请求", async () => {
    statusAccess = "view";
    const app = await ready();
    expect(app.api.readOnly.value).toBe(true);
    expect(await app.api.completeWorkItem("w1")).toBe(false);
    expect(await app.api.deleteWorkItem("w1")).toBe(false);
    expect(workWrites).toHaveLength(0);
  });

  it("服务端回 read-only 时降级本机并透出原因", async () => {
    // 档位声明与实际不一致：桌面拒绝后本机降级为只读，不清配对
    workWriteFailure = { status: 403, error: "read-only" };
    const app = await ready();
    expect(await app.api.completeWorkItem("w1")).toBe(false);
    expect(app.api.workErrorCode.value).toBe("read-only");
    expect(app.api.readOnly.value).toBe(true);
    expect(pairingStore.remove).not.toHaveBeenCalled();
  });

  it("任务已不可用时透传 work_item_unavailable", async () => {
    workWriteFailure = { status: 404, error: "work_item_unavailable" };
    const app = await ready();
    expect(await app.api.setWorkItemKind("w1", "code")).toBe(false);
    expect(app.api.workErrorCode.value).toBe("work_item_unavailable");
    expect(app.api.workError.value).toContain("不可见");
  });
});

describe("useRemote 飞书集成记忆", () => {
  it("读取记忆：条目只带 token 与相对标签，目录树保留 label", async () => {
    const app = await ready();
    await app.api.refreshWorkMemory();
    await flushPromises();

    expect(app.api.workMemory.value?.entries.map((entry) => entry.id)).toEqual(["m1", "m2"]);
    expect(app.api.workMemory.value?.entries[0]).toEqual(expect.objectContaining({
      projectName: "zen", dirToken, dirLabel: "zen", enabled: true,
    }));
    // 目录不在授权范围内的条目没有 token，界面只能让用户重选
    expect(app.api.workMemory.value?.entries[1]).toEqual(expect.objectContaining({ dirToken: null, dirLabel: null }));
    expect(app.api.workMemory.value?.roots[0]).toEqual(expect.objectContaining({ token: rootToken, label: "" }));
    expect(app.api.workMemory.value?.roots[0]?.children?.[0]).toEqual({ token: dirToken, label: "zen" });
    expect(app.api.workMemoryError.value).toBe("");
  });

  it("保存记忆发出 token 并回读列表", async () => {
    const app = await ready();
    await app.api.refreshWorkMemory();
    const reads = fetchMock.mock.calls.filter(([url, options]) =>
      String(url) === `${origin}/api/work-memory` && (options as RequestInit | undefined)?.method !== "POST").length;

    expect(await app.api.saveWorkMemory({
      projectName: "zen", aliases: ["Vela"], currentVersion: "v1.4", enabled: true, dirToken,
    })).toBe(true);
    await flushPromises();

    const save = fetchMock.mock.calls.find(([url, options]) =>
      String(url) === `${origin}/api/work-memory` && (options as RequestInit | undefined)?.method === "POST");
    expect(JSON.parse(String((save?.[1] as RequestInit).body))).toEqual({
      projectName: "zen", aliases: ["Vela"], currentVersion: "v1.4", enabled: true, dirToken,
    });
    const readsAfter = fetchMock.mock.calls.filter(([url, options]) =>
      String(url) === `${origin}/api/work-memory` && (options as RequestInit | undefined)?.method !== "POST").length;
    expect(readsAfter).toBe(reads + 1);
    expect(app.api.workMemorySaved.value).toBe(1);
  });

  it("本地拒绝非法目录 token，不发请求", async () => {
    const app = await ready();
    const before = fetchMock.mock.calls.length;
    expect(await app.api.saveWorkMemory({ projectName: "zen", dirToken: "/Users/me/zen" })).toBe(false);
    expect(fetchMock.mock.calls.length).toBe(before);
    expect(app.api.workMemoryErrorCode.value).toBe("dir_not_allowed");
    expect(app.api.workMemoryError.value).toContain("授权");
  });

  it("保存失败透传 dir_not_allowed / limit 并就地给出原因", async () => {
    const app = await ready();
    memoryWrite = { status: 403, error: "dir_not_allowed", ok: true };
    expect(await app.api.saveWorkMemory({ projectName: "zen", dirToken })).toBe(false);
    expect(app.api.workMemoryErrorCode.value).toBe("dir_not_allowed");
    expect(app.api.workMemoryError.value).toContain("授权");

    memoryWrite = { status: 200, error: "limit", ok: false };
    expect(await app.api.saveWorkMemory({ projectName: "zen", dirToken })).toBe(false);
    expect(app.api.workMemoryErrorCode.value).toBe("limit");
    expect(app.api.workMemoryError.value).toContain("上限");
  });

  it("只读设备不能保存或删除记忆", async () => {
    statusAccess = "view";
    const app = await ready();
    const before = fetchMock.mock.calls.length;
    expect(await app.api.saveWorkMemory({ projectName: "zen", dirToken })).toBe(false);
    expect(await app.api.removeWorkMemory("m1")).toBe(false);
    expect(fetchMock.mock.calls.length).toBe(before);
  });

  it("删除记忆成功后回读列表", async () => {
    const app = await ready();
    await app.api.refreshWorkMemory();
    expect(await app.api.removeWorkMemory("m1")).toBe(true);
    await flushPromises();
    expect(fetchMock.mock.calls.some(([url]) => String(url) === `${origin}/api/work-memory/m1/remove`)).toBe(true);
  });

  it("飞书未登录时记忆读取给出未登录文案", async () => {
    memoryReadFailure = { status: 409, error: "lark_not_logged_in" };
    const app = await ready();
    await app.api.refreshWorkMemory();
    expect(app.api.workMemoryError.value).toContain("飞书未登录");
    expect(app.api.workMemory.value).toBeNull();
    expect(pairingStore.remove).not.toHaveBeenCalled();
  });
});

describe("useRemote 飞书收集（上游状态）", () => {
  it("解析 upstreamStatus / upstreamActive，非法值一律 null", async () => {
    workFeed = {
      ...workFeed,
      items: [
        { ...workItem, id: "w1", upstreamStatus: " 进行中 ", upstreamActive: true },
        { ...workItem, id: "w2", upstreamStatus: 42, upstreamActive: "false" },
        { ...workItem, id: "w3", upstreamStatus: "x".repeat(50), upstreamActive: null },
      ],
    };
    const app = await ready();
    await app.api.refreshWorkItems();
    await flushPromises();

    expect(app.api.workItems.value[0]).toEqual(expect.objectContaining({
      upstreamStatus: "进行中", upstreamActive: true,
    }));
    // 类型不对（数字 / 字符串 "false"）不能当成合法值渲染
    expect(app.api.workItems.value[1]!.upstreamStatus).toBeNull();
    expect(app.api.workItems.value[1]!.upstreamActive).toBeNull();
    // 状态名截断 40 字符；upstreamActive null 表示未核对
    expect(app.api.workItems.value[2]!.upstreamStatus).toHaveLength(40);
    expect(app.api.workItems.value[2]!.upstreamActive).toBeNull();
  });

  it("详情带上游字段，旧中继的 upstream_inactive:<状态名> 归一成原因码", async () => {
    workDetails = {
      ...workDetails,
      w1: {
        item: {
          ...workItem,
          goal: "把飞书任务推进到完成",
          upstreamStatus: "已结束",
          upstreamActive: false,
          blockedReason: "upstream_inactive:已结束",
          sources: [],
        },
        session: null,
      },
    };
    const app = await ready();
    await app.api.openWorkItem("w1");
    await flushPromises();

    expect(app.api.workDetail.value?.item.upstreamStatus).toBe("已结束");
    expect(app.api.workDetail.value?.item.upstreamActive).toBe(false);
    // 状态名只在 upstreamStatus 里，原因码不带后缀，手机才不会显示机器码
    expect(app.api.workDetail.value?.item.blockedReason).toBe("upstream_inactive");
  });

  it("缺字段时上游状态为 null，其它字段照旧（回归）", async () => {
    const app = await ready();
    await app.api.refreshWorkItems();
    await flushPromises();

    expect(app.api.workItems.value).toHaveLength(2);
    expect(app.api.workItems.value[0]).toEqual(expect.objectContaining({
      id: "w1", status: "todo", ownerName: "张三", upstreamStatus: null, upstreamActive: null,
    }));

    await app.api.openWorkItem("w1");
    await flushPromises();
    expect(app.api.workDetail.value?.item.upstreamStatus).toBeNull();
    expect(app.api.workDetail.value?.item.upstreamActive).toBeNull();
    expect(app.api.workDetail.value?.item.blockedReason).toBe("run_failed");
  });
});
