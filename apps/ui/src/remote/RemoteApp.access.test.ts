import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pairingStore } from "./pairingStore";
import RemoteApp from "./RemoteApp.vue";

vi.mock("./pairingStore", () => ({
  pairingStore: { load: vi.fn(), save: vi.fn(), remove: vi.fn() },
}));

enableAutoUnmount(afterEach);

const origin = "https://relay.example.test:8085";
const token = "a".repeat(64);
const pairing = { origin, deviceId: "d1", deviceName: "Laptop", token };
const session = { id: "s1", title: "项目讨论", state: "idle" };
const common = { id: "common", name: "公共区" };

class MockSocket {
  static instances: MockSocket[] = [];
  static OPEN = 1;
  readyState = 0;
  sent: object[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public readonly url: string) { MockSocket.instances.push(this); }
  /** access 省略时模拟旧中继 / 首帧不带档位：手机按只读 fail-closed 渲染。 */
  open(access?: "view" | "operate") {
    this.readyState = MockSocket.OPEN;
    this.onopen?.();
    this.emit({ type: "status", online: true, ...(access ? { access } : {}) });
  }
  close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
  send(frame: string) { this.sent.push(JSON.parse(frame)); }
  emit(frame: object) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

let storedPairing: typeof pairing | null;
let statusAccess: "view" | "operate" | undefined;
let statusFailure: number | null;
let sendFailure: { status: number; error: string } | null;

function response(status: number, data?: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

async function fetchResponse(url: string, options?: RequestInit) {
  const target = new URL(url);
  const path = `${target.pathname}${target.search}`;
  const headers = new Headers(options?.headers);
  if (target.origin !== origin) throw new Error(`Unexpected relay: ${target.origin}`);
  if (headers.get("Authorization") !== `Bearer ${token}`) return response(401);
  if (path === "/api/status") {
    if (statusFailure) return response(statusFailure, { error: "unavailable" });
    return response(200, { paired: true, online: true, deviceId: pairing.deviceId, ...(statusAccess ? { access: statusAccess } : {}) });
  }
  if (path === "/api/sessions/s1/messages" && options?.method === "POST") {
    return sendFailure ? response(sendFailure.status, { error: sendFailure.error }) : response(200, { ok: true });
  }
  if (path === "/api/sessions" && options?.method === "POST") return response(200, { session });
  if (path === "/api/sessions") return response(200, { sessions: [session], workspaces: [common] });
  if (path === "/api/sessions/s1") return response(200, { session, messages: [{ id: "m1", role: "assistant", content: "旧消息" }] });
  throw new Error(`Unexpected request: ${url}`);
}
const fetchMock = vi.fn(fetchResponse);

beforeEach(() => {
  vi.stubEnv("VITE_VELA_RELAY_URL", "");
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", MockSocket);
  MockSocket.instances = [];
  storedPairing = null;
  statusAccess = undefined;
  statusFailure = null;
  sendFailure = null;
  vi.mocked(pairingStore.load).mockReset().mockImplementation(async () => storedPairing);
  vi.mocked(pairingStore.save).mockReset().mockImplementation(async (value) => { storedPairing = value; });
  vi.mocked(pairingStore.remove).mockReset().mockImplementation(async () => { storedPairing = null; });
  fetchMock.mockReset().mockImplementation(fetchResponse);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function socketAt(index = 0) {
  const socket = MockSocket.instances[index];
  if (!socket) throw new Error(`Expected socket ${index + 1}`);
  return socket;
}

async function mountPaired(access?: "view" | "operate") {
  statusAccess = access;
  storedPairing = pairing;
  const wrapper = mount(RemoteApp);
  await flushPromises();
  socketAt().open(access);
  await flushPromises();
  return wrapper;
}

function buttonLabels(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAll("button").map((item) => item.text());
}

describe("remote app 两档权限", () => {
  it("只读（档位未知时 fail-closed）：同步结束后给出明确原因与重试、隐藏写入口、仍可浏览会话与审批内容", async () => {
    const wrapper = await mountPaired();
    // 补拉已结束但桌面没声明档位：不能永远停在「正在同步」，要给原因和重试入口
    expect(wrapper.text()).not.toContain("正在同步桌面权限…");
    expect(wrapper.text()).toContain("未获取到桌面权限");
    expect(buttonLabels(wrapper)).toContain("重新获取");
    // 未知档位不能说成「确实只读」，也不能声称「升级桌面后可发送」
    expect(wrapper.text()).not.toContain("升级后可发送");
    expect(buttonLabels(wrapper)).not.toContain("新建会话");
    // 会话与消息照常可读
    expect(wrapper.text()).toContain(session.title);
    await wrapper.get(".remote-session").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("旧消息");
    // 发送与模型切换入口整个消失，不是禁用
    expect(wrapper.find("textarea").exists()).toBe(false);
    expect(wrapper.find('[aria-label="发送消息"]').exists()).toBe(false);
    expect(wrapper.find('[aria-label="切换模型"]').exists()).toBe(false);
    // 未知档位说「同步完成前不能发送」，不把「没同步到」说成「确实只读」
    expect(wrapper.text()).toContain("桌面权限同步完成前不能发送");
    // 审批内容可看，回答入口不可见
    socketAt().emit({
      type: "ask",
      sessionId: "s1",
      ask: { askId: "a1", question: "选哪个方案？", options: ["方案 A", "方案 B"], allowFreeText: true, createdAt: 1 },
    });
    await flushPromises();
    expect(wrapper.text()).toContain("选哪个方案？");
    expect(wrapper.text()).toContain("只读设备可查看审批内容，回答请在桌面操作。");
    expect(buttonLabels(wrapper)).not.toContain("方案 A");
    expect(wrapper.find(".remote-ask-free").exists()).toBe(false);
  });

  it("operate：显示输入框、发送按钮与新建会话", async () => {
    const wrapper = await mountPaired("operate");
    expect(wrapper.text()).not.toContain("正在同步桌面权限…");
    expect(buttonLabels(wrapper)).toContain("新建会话");
    await wrapper.get(".remote-session").trigger("click");
    await flushPromises();
    expect(wrapper.find("textarea").exists()).toBe(true);
    expect(wrapper.find('[aria-label="发送消息"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="切换模型"]').exists()).toBe(true);
  });

  it("只读拒绝：内联提示、保留配对与当前页面，并立即降级为只读", async () => {
    sendFailure = { status: 403, error: "read-only" };
    const wrapper = await mountPaired("operate");
    await wrapper.get(".remote-session").trigger("click");
    await flushPromises();
    await wrapper.get("textarea").setValue("你好");
    await wrapper.get(".remote-composer-wrap").trigger("submit");
    await flushPromises();

    expect(wrapper.get('[role="alert"]').text()).toContain("只读");
    expect(pairingStore.remove).not.toHaveBeenCalled();
    expect(storedPairing).toEqual(pairing);
    // 没跳回配对页，也没丢当前会话
    expect(wrapper.find(".remote-pair-form").exists()).toBe(false);
    expect(wrapper.text()).toContain(session.title);
    // 服务端拒过一次后按只读渲染
    expect(wrapper.text()).toContain("只读 · 在桌面「手机连接」里让该设备可操作后即可发送");
    expect(wrapper.find("textarea").exists()).toBe(false);
  });

  it("档位迟到：先显示未获取，中继补发带档位的状态帧后恢复为可操作", async () => {
    const wrapper = await mountPaired();
    expect(wrapper.text()).toContain("未获取到桌面权限");
    socketAt().emit({ type: "status", online: true, access: "operate" });
    await flushPromises();
    expect(wrapper.text()).not.toContain("未获取到桌面权限");
    expect(buttonLabels(wrapper)).toContain("新建会话");
  });

  it("点「重新获取」重跑一次状态补拉，拿到 operate 后放开写入口", async () => {
    const wrapper = await mountPaired();
    statusAccess = "operate";
    const retry = wrapper.findAll("button").find((item) => item.text() === "重新获取");
    expect(retry).toBeTruthy();
    await retry!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).not.toContain("未获取到桌面权限");
    expect(buttonLabels(wrapper)).toContain("新建会话");
    expect(pairingStore.remove).not.toHaveBeenCalled();
  });

  it("重新获取失败时给出明确提示，不静默、不清配对", async () => {
    const wrapper = await mountPaired();
    statusFailure = 503;
    const retry = wrapper.findAll("button").find((item) => item.text() === "重新获取");
    expect(retry).toBeTruthy();
    await retry!.trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("重新获取桌面权限失败");
    expect(wrapper.text()).toContain("未获取到桌面权限");
    expect(pairingStore.remove).not.toHaveBeenCalled();
  });

  it("档位变更被断开：提示后重连按最新档位渲染且不清配对", async () => {
    const wrapper = await mountPaired("operate");
    expect(wrapper.text()).not.toContain("正在同步桌面权限…");
    vi.useFakeTimers();
    statusAccess = "view";
    // 中继按桌面档位变化主动断开（1008）
    socketAt().close(1008);
    await vi.advanceTimersByTimeAsync(0);
    expect(wrapper.get('[role="alert"]').text()).toContain("权限已变更，请重新连接");
    expect(pairingStore.remove).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2000);
    const reconnected = socketAt(1);
    reconnected.open("view");
    expect(reconnected.sent[0]).toEqual({ type: "authenticate", token });
    await vi.advanceTimersByTimeAsync(0);
    expect(wrapper.text()).not.toContain("权限已变更");
    expect(wrapper.text()).toContain("只读 · 在桌面「手机连接」里让该设备可操作后即可发送");
  });
});
