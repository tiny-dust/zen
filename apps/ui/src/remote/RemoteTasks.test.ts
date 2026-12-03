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
const updatedAt = Date.UTC(2026, 4, 6, 3, 20);
const expectedTime = new Date(updatedAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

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
  open(access: "view" | "operate") {
    this.readyState = MockSocket.OPEN;
    this.onopen?.();
    this.emit({ type: "status", online: true, access });
  }
  close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
  send(frame: string) { this.sent.push(JSON.parse(frame)); }
  emit(frame: object) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

function response(status: number, data?: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

let storedPairing: typeof pairing | null;
let access: "view" | "operate";
let tasksPage: object[];
let taskPage: object;
let startResult: { status: number; error?: string };
let archiveResult: { status: number; error?: string };
let startGate: Promise<void> | null;

async function fetchResponse(url: string, options?: RequestInit) {
  const target = new URL(url);
  const path = `${target.pathname}${target.search}`;
  const headers = new Headers(options?.headers);
  if (target.origin !== origin) throw new Error(`Unexpected relay: ${target.origin}`);
  if (headers.get("Authorization") !== `Bearer ${token}`) return response(401);
  if (path === "/api/status") return response(200, { paired: true, online: true, deviceId: pairing.deviceId, access });
  if (path === "/api/tasks" && options?.method === "GET") return response(200, { tasks: tasksPage });
  if (path === "/api/tasks/t1" && options?.method === "GET") return response(200, taskPage);
  if (path === "/api/tasks/t1/start" && options?.method === "POST") {
    if (startGate) await startGate;
    return response(startResult.status, startResult.error ? { error: startResult.error } : { ok: true, taskId: "t1" });
  }
  if (path === "/api/sessions/s1/archive" && options?.method === "POST") {
    return response(archiveResult.status, archiveResult.error ? { error: archiveResult.error } : { ok: true, sessionId: "s1", archived: true });
  }
  if (path === "/api/sessions") return response(200, { sessions: [session], workspaces: [common] });
  if (path === "/api/sessions/s1") return response(200, { session, messages: [{ id: "m1", role: "assistant", content: "旧消息" }] });
  throw new Error(`Unexpected request: ${url}`);
}
const fetchMock = vi.fn(fetchResponse);

beforeEach(() => {
  vi.stubEnv("VITE_ZEN_RELAY_URL", "");
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", MockSocket);
  MockSocket.instances = [];
  storedPairing = null;
  access = "operate";
  tasksPage = [
    { id: "t1", title: "整理接口文档", status: "queued", updatedAt },
    { id: "t2", title: "补齐回归用例", status: "running", updatedAt },
  ];
  taskPage = {
    task: { id: "t1", title: "整理接口文档", goal: "给出三条结论", status: "idle", acceptance: "user", dependsOn: [], archived: false, updatedAt },
    planState: { needPlan: true, status: "approved", contractFingerprint: "f1" },
  };
  startResult = { status: 200 };
  archiveResult = { status: 200 };
  startGate = null;
  vi.mocked(pairingStore.load).mockReset().mockImplementation(async () => storedPairing);
  vi.mocked(pairingStore.save).mockReset().mockImplementation(async (value) => { storedPairing = value; });
  vi.mocked(pairingStore.remove).mockReset().mockImplementation(async () => { storedPairing = null; });
  fetchMock.mockReset().mockImplementation(fetchResponse);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function mountPaired() {
  storedPairing = pairing;
  const wrapper = mount(RemoteApp);
  await flushPromises();
  MockSocket.instances[0]!.open(access);
  await flushPromises();
  return wrapper;
}

function buttonByText(wrapper: ReturnType<typeof mount>, text: string) {
  const button = wrapper.findAll("button").find((item) => item.text() === text);
  if (!button) throw new Error(`Expected button: ${text}`);
  return button;
}

async function openTasks(wrapper: ReturnType<typeof mount>) {
  await buttonByText(wrapper, "任务").trigger("click");
  await flushPromises();
}

async function openFirstTask(wrapper: ReturnType<typeof mount>) {
  await wrapper.findAll(".remote-task")[0]!.trigger("click");
  await flushPromises();
}

describe("remote tasks", () => {
  it("renders the task list with status and update time", async () => {
    const wrapper = await mountPaired();
    await openTasks(wrapper);
    expect(fetchMock).toHaveBeenCalledWith(`${origin}/api/tasks`, expect.objectContaining({ method: "GET" }));
    expect(wrapper.findAll(".remote-task-title").map((item) => item.text())).toEqual(["整理接口文档", "补齐回归用例"]);
    expect(wrapper.findAll(".remote-task-status").map((item) => item.text())).toEqual(["排队中", "进行中"]);
    expect(wrapper.get(".remote-task-time").text()).toBe(expectedTime);
    expect(wrapper.text()).toContain("共 2 个任务");
  });

  it("shows the empty state when the desktop has no tasks", async () => {
    tasksPage = [];
    const wrapper = await mountPaired();
    await openTasks(wrapper);
    expect(wrapper.find(".remote-task-list").exists()).toBe(false);
    expect(wrapper.text()).toContain("还没有任务");
    expect(wrapper.text()).toContain("在桌面创建任务后，这里会显示任务与执行状态。");
  });

  it("shows plan state and blocked reason on the detail page", async () => {
    taskPage = {
      task: { id: "t1", title: "整理接口文档", goal: "给出三条结论", status: "idle", acceptance: "auto", dependsOn: ["t2"], archived: false, updatedAt },
      planState: { needPlan: true, status: "pending", blockedReason: "plan_not_approved", contractFingerprint: "f1" },
    };
    const wrapper = await mountPaired();
    await openTasks(wrapper);
    await openFirstTask(wrapper);
    const badges = wrapper.findAll(".remote-task-badge").map((item) => item.text());
    expect(badges).toEqual(["待开始", "计划：待批准"]);
    expect(wrapper.text()).toContain("执行计划尚未批准，批准后才能运行与验收");
    expect(wrapper.text()).toContain("已提交规划：计划生成后需在桌面批准，批准前不会开始执行。");
    expect(wrapper.text()).toContain("有前置任务：全部完成后才能启动。");
    expect(wrapper.text()).toContain("自动完成");
    // 规划阶段不能显示成「已开始执行」，按钮仍是启动。
    expect(wrapper.text()).not.toContain("已开始执行");
    expect(buttonByText(wrapper, "启动").attributes("disabled")).toBeUndefined();
  });

  it("hides start, accept and archive for a view-only device", async () => {
    access = "view";
    const wrapper = await mountPaired();
    await openTasks(wrapper);
    await openFirstTask(wrapper);
    expect(wrapper.text()).toContain("只读设备可以查看任务与计划；启动和验收请在桌面操作。");
    expect(wrapper.findAll("button").map((item) => item.text())).not.toContain("启动");

    await buttonByText(wrapper, "返回任务列表").trigger("click");
    await flushPromises();
    await buttonByText(wrapper, "公共区").trigger("click");
    await flushPromises();
    await wrapper.get(".remote-session").trigger("click");
    await flushPromises();
    expect(wrapper.find('[aria-label="归档会话"]').exists()).toBe(false);
  });

  it("passes the desktop 409 reason through and keeps the server status", async () => {
    startResult = { status: 409, error: "前置任务未完成：t2" };
    const wrapper = await mountPaired();
    await openTasks(wrapper);
    await openFirstTask(wrapper);
    await buttonByText(wrapper, "启动").trigger("click");
    await flushPromises();
    expect(wrapper.get(".remote-tasks-error").text()).toBe("前置任务未完成：t2");
    // 失败不改本地状态：仍是服务端返回的「待开始」。
    expect(wrapper.findAll(".remote-task-badge").map((item) => item.text())).toEqual(["待开始", "计划：已批准"]);
    expect(buttonByText(wrapper, "启动")).toBeTruthy();
  });

  it("disables the action while a start request is in flight", async () => {
    let release!: () => void;
    startGate = new Promise<void>((resolve) => { release = resolve; });
    const wrapper = await mountPaired();
    await openTasks(wrapper);
    await openFirstTask(wrapper);
    await buttonByText(wrapper, "启动").trigger("click");
    await flushPromises();
    const busy = buttonByText(wrapper, "正在启动…");
    expect(busy.attributes("disabled")).toBeDefined();
    await busy.trigger("click");
    await flushPromises();
    const starts = fetchMock.mock.calls.filter(([url, options]) =>
      String(url).endsWith("/api/tasks/t1/start") && (options as RequestInit | undefined)?.method === "POST");
    expect(starts).toHaveLength(1);
    release();
    await flushPromises();
    expect(buttonByText(wrapper, "启动").attributes("disabled")).toBeUndefined();
  });

  it("archives the current session and returns to the list", async () => {
    const wrapper = await mountPaired();
    await wrapper.get(".remote-session").trigger("click");
    await flushPromises();
    await wrapper.get('[aria-label="归档会话"]').trigger("click");
    await flushPromises();
    expect(wrapper.get(".remote-archive").text()).toContain("归档这个会话？");
    await buttonByText(wrapper, "确认归档").trigger("click");
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith(`${origin}/api/sessions/s1/archive`, expect.objectContaining({ method: "POST" }));
    expect(wrapper.find(".remote-conversation").exists()).toBe(false);
    expect(wrapper.find(".remote-archive").exists()).toBe(false);
    expect(wrapper.text()).not.toContain(session.title);
    expect(wrapper.text()).toContain("公共区还没有会话");
  });

  it("keeps the conversation when archiving fails", async () => {
    archiveResult = { status: 400, error: "session unavailable" };
    const wrapper = await mountPaired();
    await wrapper.get(".remote-session").trigger("click");
    await flushPromises();
    await wrapper.get('[aria-label="归档会话"]').trigger("click");
    await flushPromises();
    await buttonByText(wrapper, "确认归档").trigger("click");
    await flushPromises();
    expect(wrapper.find(".remote-conversation").exists()).toBe(true);
    expect(wrapper.get(".remote-error").text()).toContain("无法归档这个会话");
    expect(wrapper.find(".remote-archive").exists()).toBe(true);
  });
});
