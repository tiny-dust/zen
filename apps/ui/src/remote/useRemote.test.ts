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
const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
  const path = new URL(url).pathname;
  // 已配对且桌面给了操作权限：下面的用例要真正走到写请求，才能验证 403 的处理。
  if (path === "/api/status") return response(200, { paired: true, online: true, deviceId: pairing.deviceId, access: "operate" });
  if (path === "/api/sessions/s1/messages" && options?.method === "POST") {
    return sendFailure ? response(sendFailure.status, { error: sendFailure.error }) : response(200, { ok: true });
  }
  if (path === "/api/sessions") return response(200, { sessions: [session], workspaces: [{ id: "common", name: "公共区" }] });
  if (path === "/api/sessions/s1") return response(200, { session, messages: [] });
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
