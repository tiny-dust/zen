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

let sendFailure: { status: number; error: string } | null;
/** 会话快照：默认只有会话信息，用例按需补 usage / parts */
let sessionDetail: { session: typeof session; messages: unknown[]; usage?: unknown } = { session, messages: [] };
/** /api/status 的档位与错误：默认已配对且可操作，配对补拉的用例按需改档位 / 模拟失败 */
let statusAccess: "view" | "operate" | undefined = "operate";
let statusFailure: number | null = null;
/** 用例可挂起 /api/status 的响应，模拟「配对后马上销毁，响应迟到」 */
let statusHold: Promise<void> | null = null;
let releaseStatus: (() => void) | null = null;
const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
  const path = new URL(url).pathname;
  if (path === "/api/pair") {
    return response(200, { deviceId: pairing.deviceId, deviceName: pairing.deviceName, token });
  }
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
  vi.stubEnv("VITE_ZEN_RELAY_URL", "");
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
