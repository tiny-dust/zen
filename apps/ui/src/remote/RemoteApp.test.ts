import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pairingStore } from "./pairingStore";
import * as updates from "./appUpdate";
import RemoteApp from "./RemoteApp.vue";

vi.mock("./pairingStore", () => ({
  pairingStore: { load: vi.fn(), save: vi.fn(), remove: vi.fn() },
}));

enableAutoUnmount(afterEach);

const origin = "https://relay.example.test:8085";
const code = "12345678";
const token = "a".repeat(64);
const device = { deviceId: "d1", deviceName: "Laptop", token };
const pairing = { origin, ...device };
const bearer = { Authorization: `Bearer ${token}` };
const session = { id: "s1", title: "项目讨论", state: "idle" };
const common = { id: "common", name: "公共区", kind: "common" };
const project = { id: "project", name: "工程", kind: "workspace" };

class MockSocket {
  static instances: MockSocket[] = [];
  static OPEN = 1;
  readyState = 0;
  sent: object[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public readonly url: string) { MockSocket.instances.push(this); }
  open(sendStatus = true) {
    this.readyState = MockSocket.OPEN;
    this.onopen?.();
    if (sendStatus) this.emit({ type: "status", online: true });
  }
  close() { this.readyState = 3; this.onclose?.(); }
  send(frame: string) { this.sent.push(JSON.parse(frame)); }
  emit(frame: object) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

let storedPairing: typeof pairing | null;
let statusDeviceId: string | undefined;
let pages: Map<string, object>;
/** POST /api/sessions 返回的会话：新建流程用例按需换成新 id */
let createdSession: typeof session & { workspaceId?: string };

function response(status: number, data?: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

async function fetchResponse(url: string, options?: RequestInit) {
  const target = new URL(url);
  const path = `${target.pathname}${target.search}`;
  const headers = new Headers(options?.headers);
  if (target.origin !== origin) throw new Error(`Unexpected relay: ${target.origin}`);
  if (path === "/api/pair" && options?.method === "POST" && !headers.has("Authorization")) {
    return options.body === JSON.stringify({ code }) ? response(200, device) : response(403);
  }
  if (headers.get("Authorization") !== bearer.Authorization) return response(401);
  // 手机档位由桌面声明：这组用例覆盖可写设备，档位随状态帧下发。
  if (path === "/api/status") return response(200, { paired: true, online: true, deviceId: statusDeviceId, access: "operate" });
  if (path === "/api/logout" && options?.method === "POST") return response(204);
  if (path === "/api/sessions" && options?.method === "POST") return response(200, { session: createdSession });
  if (pages.has(path)) return response(200, pages.get(path));
  throw new Error(`Unexpected request: ${url}`);
}
const fetchMock = vi.fn(fetchResponse);

beforeEach(() => {
  vi.stubEnv("VITE_VELA_RELAY_URL", "");
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", MockSocket);
  MockSocket.instances = [];
  storedPairing = null;
  statusDeviceId = device.deviceId;
  createdSession = session;
  pages = new Map([
    ["/api/sessions", { sessions: [session], workspaces: [common, project] }],
    ["/api/sessions/s1", { session, messages: [{ id: "m1", role: "assistant", content: "旧消息" }] }],
  ]);
  vi.mocked(pairingStore.load).mockReset().mockImplementation(async () => storedPairing);
  vi.mocked(pairingStore.save).mockReset().mockImplementation(async (value) => { storedPairing = value; });
  vi.mocked(pairingStore.remove).mockReset().mockImplementation(async () => { storedPairing = null; });
  fetchMock.mockReset().mockImplementation(fetchResponse);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** 新建会话请求：只统计 POST /api/sessions，避免把列表 GET 也算进去。 */
function createPosts() {
  return fetchMock.mock.calls.filter(([url, options]) =>
    String(url) === `${origin}/api/sessions` && (options as RequestInit | undefined)?.method === "POST");
}

/** 工作区下拉用 select 桩：SelectItem 的 value 会落到 option 上。 */
const selectStub = {
  global: { stubs: {
    Select: {
      props: ["modelValue"],
      emits: ["update:modelValue"],
      template: `<select aria-label="选择工作区" :value="modelValue" @change="$emit('update:modelValue', $event.target.value)"><slot /></select>`,
    },
    SelectTrigger: { render: () => null },
    SelectContent: { template: "<slot />" },
    SelectItem: { template: "<option><slot /></option>" },
  } },
};

function socketAt(index = 0) {
  const socket = MockSocket.instances[index];
  if (!socket) throw new Error(`Expected socket ${index + 1}`);
  return socket;
}

async function mountPaired(options?: Parameters<typeof mount<typeof RemoteApp>>[1]) {
  storedPairing = pairing;
  const wrapper = mount(RemoteApp, options);
  await flushPromises();
  socketAt().open();
  await flushPromises();
  return wrapper;
}

async function selectSession(wrapper: ReturnType<typeof mount>, index = 0) {
  await wrapper.findAll(".remote-session")[index]!.trigger("click");
  await flushPromises();
}

async function clickButton(wrapper: ReturnType<typeof mount>, label: string) {
  const button = wrapper.findAll("button").find((item) => item.text() === label);
  if (!button) throw new Error(`Expected button: ${label}`);
  await button.trigger("click");
  await flushPromises();
}

describe("远程更新的中继选择", () => {
  it("配对码可粘贴分组数字，非法字符显示提示且不可提交", async () => {
    const wrapper = mount(RemoteApp);
    await flushPromises();
    await wrapper.get("#remote-relay").setValue(origin);
    const field = wrapper.get("#remote-code");
    await field.setValue("1234567X");
    expect(field.attributes("aria-invalid")).toBe("true");
    expect(wrapper.get("#remote-code-error").text()).toContain("8 位数字");
    expect(wrapper.get(".remote-pair-form button[type=submit]").attributes("disabled")).toBeDefined();
    await field.setValue("１２３４-５６ ７８");
    expect(wrapper.find("#remote-code-error").exists()).toBe(false);
    expect(wrapper.get(".remote-pair-form button[type=submit]").attributes("disabled")).toBeUndefined();
  });

  it("输入与改写中继地址不会触发更新检查，配对成功后才使用新地址", async () => {
    const check = vi.spyOn(updates, "checkAppUpdate");
    const wrapper = mount(RemoteApp);
    await flushPromises();
    check.mockClear();
    await wrapper.get("#remote-relay").setValue("relay");
    await wrapper.get("#remote-relay").setValue(origin);
    await flushPromises();
    expect(check).not.toHaveBeenCalled();
    await wrapper.get("#remote-code").setValue(code);
    await wrapper.get(".remote-pair-form").trigger("submit");
    await flushPromises();
    expect(check.mock.calls).toEqual([[origin]]);
  });

  it("未配对时仅在启动后使用有效的出厂中继", async () => {
    vi.stubEnv("VITE_VELA_RELAY_URL", "wss://factory.example.test/");
    const check = vi.spyOn(updates, "checkAppUpdate");
    mount(RemoteApp);
    await flushPromises();
    expect(check.mock.calls).toEqual([["https://factory.example.test"]]);
  });

  it("已保存配对优先于出厂中继，解绑后清空来源", async () => {
    vi.stubEnv("VITE_VELA_RELAY_URL", "https://factory.example.test");
    const check = vi.spyOn(updates, "checkAppUpdate");
    const wrapper = await mountPaired();
    expect(check.mock.calls).toEqual([[origin]]);
    await clickButton(wrapper, "设置");
    await wrapper.get(".remote-switch").trigger("click");
    await flushPromises();
    expect(check.mock.calls).toEqual([[origin], [null]]);
  });
});

describe("remote app pairing and conversation", () => {
  it("发送后切到另一会话，成功响应只清空原会话发送时的草稿", async () => {
    const second = { ...session, id: "s2", title: "其他会话" };
    pages.set("/api/sessions", { sessions: [session, second], workspaces: [common] });
    pages.set("/api/sessions/s2", { session: second, messages: [] });
    const wrapper = await mountPaired();
    const back = () => wrapper.get('[aria-label="返回会话列表"]').trigger("click");
    const input = () => wrapper.get<HTMLTextAreaElement>("#remote-draft");
    await selectSession(wrapper, 1);
    await input().setValue("保留草稿");
    await back();
    await selectSession(wrapper, 0);
    await input().setValue("发送内容");
    let release!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve(response(200, { ok: true }));
    }));
    await wrapper.get(".remote-composer-wrap").trigger("submit");
    await back();
    await selectSession(wrapper, 1);
    release();
    await flushPromises();
    expect(input().element.value).toBe("保留草稿");
    await back();
    await selectSession(wrapper, 0);
    expect(input().element.value).toBe("");
  });

  it("does not request an anonymous list, and recovers from an invalid pairing code", async () => {
    const wrapper = mount(RemoteApp);
    await flushPromises();
    expect(wrapper.find(".remote-pair-form").exists()).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(MockSocket.instances).toHaveLength(0);

    await wrapper.get("#remote-relay").setValue(origin);
    await wrapper.get("#remote-code").setValue("00000000");
    await wrapper.get(".remote-pair-form").trigger("submit");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("配对码无效或已过期");
    expect(wrapper.find(".remote-pair-form").exists()).toBe(true);
    expect(pairingStore.save).not.toHaveBeenCalled();
    expect(MockSocket.instances).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await wrapper.get("#remote-code").setValue(code);
    await wrapper.get(".remote-pair-form").trigger("submit");
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith(`${origin}/api/pair`, expect.objectContaining({
      method: "POST", body: JSON.stringify({ code }),
    }));
    // 配对成功后立即补拉一次桌面档位，避免中继首帧不带 access 时一直停在「正在同步桌面权限…」
    expect(fetchMock).toHaveBeenCalledWith(`${origin}/api/status`, expect.objectContaining({ headers: expect.objectContaining(bearer) }));
    expect(pairingStore.save).toHaveBeenCalledWith(pairing);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);

    const socket = socketAt();
    expect(socket.url).toBe("wss://relay.example.test:8085/ws/browser");
    socket.open(false);
    await flushPromises();
    expect(socket.sent).toEqual([{ type: "authenticate", token }]);
    expect(fetchMock).not.toHaveBeenCalledWith(`${origin}/api/sessions`, expect.anything());
    socket.emit({ type: "status", online: true });
    await flushPromises();
    expect(wrapper.text()).toContain(device.deviceName);
    expect(wrapper.text()).toContain(session.title);
    expect(fetchMock).toHaveBeenCalledWith(`${origin}/api/sessions`, expect.objectContaining({ method: "GET", headers: expect.objectContaining(bearer) }));
  });

  it("discards a saved pairing when relay status cannot identify its device", async () => {
    storedPairing = pairing;
    statusDeviceId = undefined;
    const wrapper = mount(RemoteApp);
    await flushPromises();
    expect(pairingStore.load).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(`${origin}/api/status`, expect.objectContaining({ headers: expect.objectContaining(bearer) }));
    expect(pairingStore.remove).toHaveBeenCalledOnce();
    expect(wrapper.find(".remote-pair-form").exists()).toBe(true);
    expect(fetchMock).not.toHaveBeenCalledWith(`${origin}/api/sessions`, expect.anything());
    expect(MockSocket.instances).toHaveLength(0);
  });

  it("loads paginated sessions and earlier messages without displaying private roles", async () => {
    pages.set("/api/sessions", { sessions: [session], workspaces: [common], nextCursor: "1" });
    pages.set("/api/sessions?cursor=1", { sessions: [{ id: "s2", title: "第二页", state: "idle" }], workspaces: [] });
    pages.set("/api/sessions/s1", { session, messages: [{ id: "m1", role: "assistant", content: "旧消息" }], nextCursor: "1" });
    pages.set("/api/sessions/s1?cursor=1", { session, messages: [{ id: "old", role: "user", content: "更早的提问" }, { id: "tool", role: "tool", content: "私密工具输出" }], nextCursor: null });
    const wrapper = await mountPaired();
    expect(wrapper.text()).toContain("第二页");
    await selectSession(wrapper);
    await clickButton(wrapper, "加载更早");
    expect(wrapper.text()).toContain("更早的提问");
    expect(wrapper.text()).not.toContain("私密工具输出");
  });

  it("assembles >40KB latest and archived older messages before rendering, without leaking private roles", async () => {
    const latest = `${"中".repeat(21_000)}😀结束`;
    const older = `${"旧".repeat(22_000)}😀开头`;
    pages.set("/api/sessions/s1", { session, messages: [{ id: "new", role: "assistant", content: latest.slice(12_000), offset: 12_000, totalLength: latest.length }], nextCursor: "2:12000" });
    pages.set("/api/sessions/s1?cursor=2%3A12000", { session, messages: [{ id: "new", role: "assistant", content: latest.slice(0, 12_000), offset: 0, totalLength: latest.length }], nextCursor: "1" });
    pages.set("/api/sessions/s1?cursor=1", { session, messages: [{ id: "old", role: "user", content: older.slice(12_000), offset: 12_000, totalLength: older.length }, { id: "private", role: "tool", content: "secret" }], nextCursor: "1:12000" });
    pages.set("/api/sessions/s1?cursor=1%3A12000", { session, messages: [{ id: "old", role: "user", content: older.slice(0, 12_000), offset: 0, totalLength: older.length }], nextCursor: null });
    const wrapper = await mountPaired();
    await selectSession(wrapper);
    expect(wrapper.text()).toContain(latest);
    expect(wrapper.text()).not.toContain(older);
    await clickButton(wrapper, "加载更早");
    expect(wrapper.text()).toContain(older);
    expect(wrapper.text()).toContain(latest);
    expect(wrapper.text()).not.toContain("secret");
    expect(wrapper.findAll(".remote-message")).toHaveLength(2);
  });

  it("只在快照带真实字段时显示上下文占比、委派卡与工具摘要", async () => {
    pages.set("/api/sessions/s1", {
      session,
      usage: { inputTokens: 12_000, contextWindow: 128_000 },
      messages: [{
        id: "m1", role: "assistant", content: "已派发",
        parts: [
          { type: "tool", toolCallId: "c1", toolName: "spawnAgent", state: "ok", summary: "子任务已派发",
            delegate: { name: "helper", task: "汇总日志", status: "running", expert: "后端专家" } },
          { type: "tool", toolCallId: "c2", toolName: "readFile", state: "ok", summary: "读取 1 个文件" },
        ],
      }],
    });
    const wrapper = await mountPaired();
    await selectSession(wrapper);
    expect(wrapper.get(".remote-head-context").text()).toBe("上下文 9%");
    expect(wrapper.get(".remote-delegate-title").text()).toBe("委派智能体");
    expect(wrapper.text()).toContain("后端专家");
    expect(wrapper.text()).toContain("进行中");
    expect(wrapper.text()).toContain("子任务已派发");
    expect(wrapper.get(".remote-tool-summary").text()).toContain("工具 1");
  });

  it("快照没有 usage / parts 时整块不渲染，不留占位", async () => {
    const wrapper = await mountPaired();
    await selectSession(wrapper);
    expect(wrapper.find(".remote-head-context").exists()).toBe(false);
    expect(wrapper.find(".remote-parts").exists()).toBe(false);
  });

  it("subscribes after selection, unsubscribes on leave, and restores the snapshot on reconnect", async () => {
    vi.useFakeTimers();
    const wrapper = await mountPaired();
    const socket = socketAt();
    expect(socket.sent[0]).toEqual({ type: "authenticate", token });
    await selectSession(wrapper);
    expect(socket.sent).toContainEqual({ type: "subscribe", sessionId: "s1" });
    socket.emit({ type: "event", sessionId: "s1", event: { type: "status", status: "running" } });
    socket.emit({ type: "event", sessionId: "s1", event: { type: "delta", text: "增量回复" } });
    await flushPromises();
    expect(wrapper.text()).toContain("增量回复");
    expect(wrapper.text()).toContain("正在生成");
    socket.close();
    pages.set("/api/sessions/s1", { session, messages: [{ id: "m2", role: "assistant", content: "断线后的完整回复" }] });
    await vi.advanceTimersByTimeAsync(2000);
    const restored = socketAt(1);
    restored.open();
    await flushPromises();
    expect(restored.sent[0]).toEqual({ type: "authenticate", token });
    expect(restored.sent).toContainEqual({ type: "subscribe", sessionId: "s1" });
    expect(wrapper.text()).toContain("断线后的完整回复");
    expect(wrapper.text()).not.toContain("增量回复");
    await wrapper.get('[aria-label="返回会话列表"]').trigger("click");
    expect(restored.sent).toContainEqual({ type: "subscribe", sessionId: null });
  });

  it("工作区 Tab 只列真实工作区，且只渲染该工作区会话；公共区 Tab 行为不变", async () => {
    pages.set("/api/sessions", {
      sessions: [session, { id: "s2", title: "工程会话", state: "idle", workspaceId: "project" }],
      workspaces: [common, project, { id: "empty", name: "空白", kind: "workspace" }],
    });
    const wrapper = await mountPaired(selectStub);
    const titles = () => wrapper.findAll(".remote-session-title").map((item) => item.text());

    // 公共区 Tab：不显示工作区选择器，公共区会话照旧可见
    expect(wrapper.find('select[aria-label="选择工作区"]').exists()).toBe(false);
    expect(titles()).toEqual([session.title]);

    await clickButton(wrapper, "工作区");
    const select = wrapper.get<HTMLSelectElement>('select[aria-label="选择工作区"]');
    // 下拉只列真实工作区，公共区不再是选项
    expect(select.findAll("option").map((item) => item.text())).toEqual(["工程", "空白"]);
    // 进入工作区 Tab 自动落到第一个真实工作区，不会显示公共区会话
    expect(select.element.value).toBe("project");
    expect(titles()).toEqual(["工程会话"]);

    await select.setValue("empty");
    expect(titles()).toEqual([]);
    expect(wrapper.get(".remote-empty").text()).toBe("这个工作区还没有会话。");

    // 回到公共区：选择器消失，公共区会话恢复
    await clickButton(wrapper, "公共区");
    expect(wrapper.find('select[aria-label="选择工作区"]').exists()).toBe(false);
    expect(titles()).toEqual([session.title]);
  });

  it("新建会话先选工作区：未选不能确认、取消不发请求、选中后只创建一次", async () => {
    pages.set("/api/sessions", {
      sessions: [session],
      workspaces: [common, project, { id: "design", name: "设计", kind: "workspace" }],
    });
    createdSession = { id: "s9", title: "新会话", state: "idle", workspaceId: "project" };
    pages.set("/api/sessions/s9", { session: createdSession, messages: [] });
    const wrapper = await mountPaired();
    const option = (label: string) => wrapper.findAll("button").find((item) => item.text() === label)!;
    const createButton = () => wrapper.findAll("button").find((item) => item.text() === "创建")!;

    await clickButton(wrapper, "新建会话");
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
    // 未选工作区时确认禁用，且没有任何创建请求
    expect(createButton().attributes("disabled")).toBeDefined();
    expect(createPosts()).toHaveLength(0);

    await option("工程").trigger("click");
    await flushPromises();
    expect(createButton().attributes("disabled")).toBeUndefined();

    // 取消：不发请求，弹层收起
    await clickButton(wrapper, "取消");
    expect(createPosts()).toHaveLength(0);
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);

    // 重新打开不保留上次选择
    await clickButton(wrapper, "新建会话");
    expect(createButton().attributes("disabled")).toBeDefined();
    await option("设计").trigger("click");
    await flushPromises();
    await clickButton(wrapper, "创建");

    const posts = createPosts();
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String((posts[0]![1] as RequestInit).body))).toEqual({ workspaceId: "design" });
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    // 创建成功后直接进入新会话
    expect(wrapper.find("textarea").exists()).toBe(true);
  });

  it("选中的工作区刷新后消失：提示并禁用确认，不静默回落公共区", async () => {
    pages.set("/api/sessions", { sessions: [session], workspaces: [common, project] });
    const wrapper = await mountPaired();
    await clickButton(wrapper, "新建会话");
    await clickButton(wrapper, "工程");

    // 桌面删掉该工作区后刷新连接
    pages.set("/api/sessions", { sessions: [session], workspaces: [common] });
    await wrapper.get('[aria-label="刷新连接"]').trigger("click");
    await flushPromises();

    expect(wrapper.get(".remote-new-session-warn").text()).toBe("该工作区已不在桌面列表里，请重新选择。");
    expect(wrapper.findAll("button").find((item) => item.text() === "创建")!.attributes("disabled")).toBeDefined();
    expect(createPosts()).toHaveLength(0);
  });

  it("creates and selects a session, then revokes the pairing and clears local data on disconnect", async () => {
    const wrapper = await mountPaired();
    await clickButton(wrapper, "新建会话");
    await clickButton(wrapper, "工程");
    await clickButton(wrapper, "创建");
    expect(createPosts()).toHaveLength(1);
    expect(JSON.parse(String((createPosts()[0]![1] as RequestInit).body))).toEqual({ workspaceId: "project" });
    expect(wrapper.find("textarea").exists()).toBe(true);
    await wrapper.get('[aria-label="返回会话列表"]').trigger("click");
    // 解除配对只保留在设置里，列表页不再放这个破坏性入口。
    await clickButton(wrapper, "设置");
    await wrapper.get(".remote-switch").trigger("click");
    await flushPromises();
    expect(fetchMock).toHaveBeenLastCalledWith(`${origin}/api/logout`, expect.objectContaining({
      method: "POST", headers: expect.objectContaining(bearer),
    }));
    expect(pairingStore.remove).toHaveBeenCalledOnce();
    expect(storedPairing).toBeNull();
    expect(socketAt().readyState).toBe(3);
    expect(wrapper.text()).not.toContain(session.title);
    expect(wrapper.find(".remote-pair-form").exists()).toBe(true);
  });
});

describe("remote app mobile chat layout", () => {
  async function openConversation(messages: object[]) {
    pages.set("/api/sessions/s1", { session, messages });
    const wrapper = await mountPaired();
    await selectSession(wrapper);
    return wrapper;
  }

  it("keeps user text in a right-aligned bubble and assistant text bare with a name row", async () => {
    const wrapper = await openConversation([
      { id: "u1", role: "user", content: "帮我看看这段" },
      { id: "a1", role: "assistant", content: "看过了" },
    ]);

    const user = wrapper.get(".remote-message--user");
    expect(user.get(".remote-bubble").text()).toContain("帮我看看这段");

    const assistant = wrapper.get(".remote-message--assistant");
    expect(assistant.find(".remote-bubble").exists()).toBe(false);
    expect(assistant.find(".remote-message-label img").exists()).toBe(true);
    expect(assistant.get(".remote-message-name").text()).toBe("Vela");
    expect(assistant.text()).toContain("看过了");
  });

  it("shows the agent and project subtitle, and never fabricates a context percentage", async () => {
    const wrapper = await openConversation([{ id: "a1", role: "assistant", content: "看过了" }]);

    expect(wrapper.get(".remote-head-sub").text()).toBe("Vela · 公共区");
    // 中继不下发上下文占用：头部不得出现任何百分比
    expect(wrapper.get(".remote-header").text()).not.toMatch(/\d+\s*%/);
  });

  it("enables the send button only once the draft has content", async () => {
    const wrapper = await openConversation([{ id: "a1", role: "assistant", content: "看过了" }]);
    const send = () => wrapper.get('[aria-label="发送消息"]');

    expect(send().attributes("disabled")).toBeDefined();
    await wrapper.get("#remote-draft").setValue("你好");
    expect(send().attributes("disabled")).toBeUndefined();
  });
});
