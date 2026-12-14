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
let workItemsPage: object;
let workItemPage: { item: object; session: object | null };
let workFailure: { status: number; error: string } | null;
/** 记忆页：条目 + 授权根目录（label 为空串表示根目录本身） */
let memoryPage: object;
let memorySaveResult: { status: number; body: object };
let startResult: { status: number; error?: string };
let archiveResult: { status: number; error?: string };
let startGate: Promise<void> | null;
const dirToken = "0123456789abcdef";
const rootToken = "fedcba9876543210";

async function fetchResponse(url: string, options?: RequestInit) {
  const target = new URL(url);
  const path = `${target.pathname}${target.search}`;
  const headers = new Headers(options?.headers);
  if (target.origin !== origin) throw new Error(`Unexpected relay: ${target.origin}`);
  if (headers.get("Authorization") !== `Bearer ${token}`) return response(401);
  if (path === "/api/status") return response(200, { paired: true, online: true, deviceId: pairing.deviceId, access });
  if (path === "/api/tasks" && options?.method === "GET") return response(200, { tasks: tasksPage });
  if (path === "/api/tasks/t1" && options?.method === "GET") return response(200, taskPage);
  // 飞书列表带 status 筛选（服务端筛选）与分页 cursor
  if (target.pathname === "/api/work-items" && options?.method === "GET") {
    return workFailure ? response(workFailure.status, { error: workFailure.error }) : response(200, workItemsPage);
  }
  if (/^\/api\/work-items\/w1\/(complete|kind|delete)$/.test(target.pathname) && options?.method === "POST") {
    return response(200, { ok: true, status: "done" });
  }
  if (target.pathname === "/api/work-memory" && options?.method === "GET") return response(200, memoryPage);
  if (target.pathname === "/api/work-memory" && options?.method === "POST") {
    return response(memorySaveResult.status, memorySaveResult.body);
  }
  if (/^\/api\/work-memory\/[^/]+\/remove$/.test(target.pathname) && options?.method === "POST") {
    return response(200, { ok: true });
  }
  if (path === "/api/work-items/w1" && options?.method === "GET") return response(200, workItemPage);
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
  vi.stubEnv("VITE_VELA_RELAY_URL", "");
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
  workFailure = null;
  workItemsPage = {
    accountScope: "lark-account-a",
    items: [
      { id: "w1", title: "整理飞书任务", status: "todo", ownerName: "张三", dueAt: updatedAt, projectHint: null, updatedAt, hasSession: true },
      { id: "w2", title: "补齐周报", status: "advancing", ownerName: null, dueAt: null, projectHint: null, updatedAt, hasSession: false },
    ],
    nextCursor: null,
    auto: {
      autoAdvance: true,
      hasWorkspace: false,
      collecting: false,
      lastRun: { at: updatedAt, ok: true, itemsNew: 3, error: null },
      dayPolicyNote: "年度法定日期未覆盖当前年份，自动收集已暂停",
    },
  };
  workItemPage = {
    item: {
      id: "w1", title: "整理飞书任务", status: "todo", ownerName: "张三", dueAt: updatedAt,
      projectHint: null, updatedAt, hasSession: true, goal: "今天推进完", blockedReason: "run_failed",
      sources: [
        { kind: "chat", name: "项目群", authorName: "张三", sentAt: updatedAt, excerpt: "请今天跟进一下" },
        { kind: "minutes", name: "周会纪要", authorName: null, sentAt: null, excerpt: "讨论分工" },
      ],
    },
    session: { sessionId: "s1", state: "unknown", title: "推进：整理飞书任务", lastActivityAt: updatedAt, note: null },
  };
  memoryPage = {
    entries: [
      { id: "m1", projectName: "zen", aliases: ["Vela"], currentVersion: "v1", enabled: true,
        dirToken, dirLabel: "zen" },
      { id: "m2", projectName: "旧项目", aliases: [], currentVersion: null, enabled: false,
        dirToken: null, dirLabel: null },
    ],
    roots: [{ token: rootToken, label: "", children: [{ token: dirToken, label: "zen" }] }],
  };
  memorySaveResult = { status: 200, body: { ok: true } };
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

describe("remote Lark inbox", () => {
  async function openLark(wrapper: ReturnType<typeof mount>) {
    await openTasks(wrapper);
    await buttonByText(wrapper, "飞书收集").trigger("click");
    await flushPromises();
  }

  it("renders the read-only Lark list with the automation summary", async () => {
    const wrapper = await mountPaired();
    await openLark(wrapper);

    expect(fetchMock).toHaveBeenCalledWith(`${origin}/api/work-items`, expect.objectContaining({ method: "GET" }));
    expect(wrapper.findAll(".remote-work-item .remote-task-title").map((item) => item.text()))
      .toEqual(["整理飞书任务", "补齐周报"]);
    expect(wrapper.findAll(".remote-work-status").map((item) => item.text())).toEqual(["待推进", "推进中"]);
    expect(wrapper.text()).toContain("张三");
    expect(wrapper.text()).toContain("有关联会话");
    expect(wrapper.text()).toContain("暂无关联会话");
    expect(wrapper.text()).toContain("共 2 个飞书任务");
    // 自动化概况：开关、目录、收集状态、最近一次结果与日期策略提示
    expect(wrapper.text()).toContain("自动推进已开启");
    expect(wrapper.text()).toContain("未配置目录");
    expect(wrapper.text()).toContain("空闲");
    expect(wrapper.text()).toContain("新增 3 条");
    expect(wrapper.text()).toContain("年度法定日期未覆盖当前年份");
    // 切到飞书收集后不再显示普通任务
    expect(wrapper.text()).not.toContain("整理接口文档");
  });

  it("shows the not-signed-in empty state when the desktop Lark is logged out", async () => {
    workFailure = { status: 409, error: "lark_not_logged_in" };
    const wrapper = await mountPaired();
    await openLark(wrapper);

    expect(wrapper.text()).toContain("桌面飞书未登录");
    expect(wrapper.text()).toContain("先在桌面完成飞书登录");
    expect(wrapper.find(".remote-work-item").exists()).toBe(false);
    // 未登录是可解释状态，不该用红色错误条重复提示
    expect(wrapper.find(".remote-tasks-error").exists()).toBe(false);
  });

  it("renders the Lark detail read-only, with sources and an unsynced session state", async () => {
    access = "view";
    const wrapper = await mountPaired();
    await openLark(wrapper);
    await wrapper.get(".remote-work-item").trigger("click");
    await flushPromises();

    expect(fetchMock).toHaveBeenCalledWith(`${origin}/api/work-items/w1`, expect.objectContaining({ method: "GET" }));
    expect(wrapper.get(".remote-task-detail-title").text()).toBe("整理飞书任务");
    expect(wrapper.text()).toContain("今天推进完");
    expect(wrapper.text()).toContain("推进执行失败");
    // 来源摘要带 chat / minutes 标签
    expect(wrapper.findAll(".remote-work-source-kind").map((item) => item.text())).toEqual(["会话", "会议纪要"]);
    expect(wrapper.text()).toContain("项目群");
    expect(wrapper.text()).toContain("请今天跟进一下");
    // 会话状态 unknown 必须说「状态未同步」，不能显示成「进行中」
    const sessionStates = wrapper.findAll(".remote-work-session-state").map((item) => item.text());
    expect(sessionStates.length).toBeGreaterThan(0);
    expect(new Set(sessionStates)).toEqual(new Set(["状态未同步"]));
    expect(wrapper.text()).not.toContain("进行中");
    // 只读：详情没有启动/验收按钮
    const labels = wrapper.findAll("button").map((item) => item.text());
    expect(labels).not.toContain("启动");
    expect(labels).not.toContain("接受");
    expect(wrapper.text()).toContain("只读，需在桌面授予操作权限");
  });

  it("opens the linked advance session from the Lark detail", async () => {
    const wrapper = await mountPaired();
    await openLark(wrapper);
    await wrapper.get(".remote-work-item").trigger("click");
    await flushPromises();

    await buttonByText(wrapper, "查看会话").trigger("click");
    await flushPromises();

    expect(wrapper.find(".remote-conversation").exists()).toBe(true);
    expect(wrapper.text()).toContain("旧消息");
    expect(wrapper.find(".remote-work-detail").exists()).toBe(false);
  });

  it("explains when the linked session is not visible instead of offering a dead button", async () => {
    workItemPage = {
      item: { ...workItemPage.item, id: "w1" },
      session: { sessionId: "s9", state: "running", title: "别的会话", lastActivityAt: updatedAt, note: "状态未同步" },
    };
    const wrapper = await mountPaired();
    await openLark(wrapper);
    await wrapper.get(".remote-work-item").trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("关联会话不在此设备可见范围内");
    const labels = wrapper.findAll("button").map((item) => item.text());
    expect(labels).not.toContain("查看会话");
  });

  it("renders the Lark list for a view-only device", async () => {
    access = "view";
    const wrapper = await mountPaired();
    await openLark(wrapper);

    expect(wrapper.findAll(".remote-work-item")).toHaveLength(2);
    const labels = wrapper.findAll("button").map((item) => item.text());
    expect(labels).not.toContain("启动");
    expect(labels).not.toContain("接受");
  });
});

describe("remote Lark inbox actions and memory", () => {
  async function openLark(wrapper: ReturnType<typeof mount>) {
    await openTasks(wrapper);
    await buttonByText(wrapper, "飞书收集").trigger("click");
    await flushPromises();
  }

  function posts() {
    return fetchMock.mock.calls
      .filter(([, options]) => (options as RequestInit | undefined)?.method === "POST")
      .map(([url]) => String(url));
  }

  it("renders status tabs and refetches with the server-side status", async () => {
    const wrapper = await mountPaired();
    await openLark(wrapper);

    expect(wrapper.findAll(".remote-work-tabs button").map((item) => item.text()))
      .toEqual(["全部", "推进中", "待确认", "已完成"]);

    await buttonByText(wrapper, "推进中").trigger("click");
    await flushPromises();
    expect(fetchMock.mock.calls.some(([url]) => String(url) === `${origin}/api/work-items?status=advancing`)).toBe(true);

    await buttonByText(wrapper, "全部").trigger("click");
    await flushPromises();
    // 回到全部仍不带 status，且确实重新拉了一次
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === `${origin}/api/work-items`).length).toBeGreaterThan(1);
  });

  it("sends complete / kind / delete from the writable detail, delete only after confirming", async () => {
    const wrapper = await mountPaired();
    await openLark(wrapper);
    await wrapper.get(".remote-work-item").trigger("click");
    await flushPromises();

    await buttonByText(wrapper, "标记完成").trigger("click");
    await flushPromises();
    expect(posts()).toContain(`${origin}/api/work-items/w1/complete`);

    await buttonByText(wrapper, "日常").trigger("click");
    await flushPromises();
    const kindCall = fetchMock.mock.calls.find(([url]) => String(url) === `${origin}/api/work-items/w1/kind`);
    expect(kindCall).toBeTruthy();
    expect(JSON.parse(String((kindCall![1] as RequestInit).body))).toEqual({ kind: "daily" });

    // 删除必须二次确认：第一下只出确认层，不发请求
    const before = posts().length;
    await buttonByText(wrapper, "删除").trigger("click");
    await flushPromises();
    expect(wrapper.get(".remote-work-confirm").text()).toContain("关联会话");
    expect(posts().length).toBe(before);

    await buttonByText(wrapper, "确认删除").trigger("click");
    await flushPromises();
    expect(posts()).toContain(`${origin}/api/work-items/w1/delete`);
  });

  it("hides every write action for a view-only device", async () => {
    access = "view";
    const wrapper = await mountPaired();
    await openLark(wrapper);
    await wrapper.get(".remote-work-item").trigger("click");
    await flushPromises();

    const labels = wrapper.findAll("button").map((item) => item.text());
    expect(labels).not.toContain("标记完成");
    expect(labels).not.toContain("日常");
    expect(labels).not.toContain("删除");
    expect(wrapper.text()).toContain("只读，需在桌面授予操作权限");
  });

  it("lists memory entries with relative directory labels only", async () => {
    const wrapper = await mountPaired();
    await openLark(wrapper);
    await buttonByText(wrapper, "记忆").trigger("click");
    await flushPromises();

    expect(fetchMock.mock.calls.some(([url, options]) =>
      String(url) === `${origin}/api/work-memory` && (options as RequestInit | undefined)?.method === "GET")).toBe(true);
    expect(wrapper.findAll(".remote-memory-name").map((item) => item.text())).toEqual(["zen", "旧项目"]);
    expect(wrapper.text()).toContain("Vela");
    // 目录不可用的条目只给说明，不显示路径/token
    expect(wrapper.text()).toContain("目录不在桌面授权范围内");
    expect(wrapper.text()).not.toContain(dirToken);
    expect(wrapper.text()).not.toContain(rootToken);
    expect(wrapper.text()).not.toContain("/Users");
  });

  it("refuses to save without a directory, and reuses the entry token when editing", async () => {
    const wrapper = await mountPaired();
    await openLark(wrapper);
    await buttonByText(wrapper, "记忆").trigger("click");
    await flushPromises();

    // 新增：没选目录不能保存（不发请求，就地提示）
    await buttonByText(wrapper, "新增记忆").trigger("click");
    await flushPromises();
    // 只填项目名、不选目录：仍不允许保存
    await wrapper.get(".remote-memory-form input").setValue("zen");
    const before = posts().length;
    await wrapper.get(".remote-memory-form").trigger("submit");
    await flushPromises();
    expect(wrapper.get(".remote-memory-form").text()).toContain("先选择目录才能保存");
    expect(posts().length).toBe(before);

    // 编辑已有条目：目录 token 用桌面下发的，保存只回传 token
    await buttonByText(wrapper, "取消").trigger("click");
    await flushPromises();
    await wrapper.findAll(".remote-memory-actions button")[0]!.trigger("click");
    await flushPromises();
    await wrapper.get(".remote-memory-form").trigger("submit");
    await flushPromises();

    const save = fetchMock.mock.calls.find(([url, options]) =>
      String(url) === `${origin}/api/work-memory` && (options as RequestInit | undefined)?.method === "POST");
    expect(save).toBeTruthy();
    const body = JSON.parse(String((save![1] as RequestInit).body)) as Record<string, unknown>;
    expect(body).toEqual(expect.objectContaining({ id: "m1", projectName: "zen", dirToken }));
    expect(body).not.toHaveProperty("workspacePath");
  });
});

describe("remote Lark upstream status", () => {
  async function openLark(wrapper: ReturnType<typeof mount>) {
    await openTasks(wrapper);
    await buttonByText(wrapper, "飞书收集").trigger("click");
    await flushPromises();
  }

  it("列表显示上游状态徽标，已结束只换样式、不算完成", async () => {
    workItemsPage = {
      ...workItemsPage,
      items: [
        { id: "w1", title: "整理飞书任务", status: "todo", ownerName: "张三", dueAt: null,
          projectHint: null, updatedAt, hasSession: true, upstreamStatus: "进行中", upstreamActive: true },
        { id: "w2", title: "补齐周报", status: "advancing", ownerName: null, dueAt: null,
          projectHint: null, updatedAt, hasSession: false, upstreamStatus: "已结束", upstreamActive: false },
      ],
    };
    const wrapper = await mountPaired();
    await openLark(wrapper);

    const badges = wrapper.findAll(".remote-work-upstream");
    expect(badges.map((item) => item.text())).toEqual(["上游：进行中", "上游：已结束"]);
    expect(badges[0]!.attributes("data-upstream-active")).toBe("true");
    expect(badges[0]!.classes()).not.toContain("is-inactive");
    expect(badges[1]!.attributes("data-upstream-active")).toBe("false");
    expect(badges[1]!.classes()).toContain("is-inactive");
    // 上游结束不改任务状态：仍然是待推进 / 推进中
    expect(wrapper.findAll(".remote-work-status").map((item) => item.text())).toEqual(["待推进", "推进中"]);
  });

  it("详情显示上游徽标与「不等于完成」文案，不冒充执行失败", async () => {
    workItemPage = {
      item: {
        ...workItemPage.item,
        upstreamStatus: "已结束",
        upstreamActive: false,
        blockedReason: "upstream_inactive",
      },
      session: null,
    };
    const wrapper = await mountPaired();
    await openLark(wrapper);
    await wrapper.get(".remote-work-item").trigger("click");
    await flushPromises();

    const badge = wrapper.get(".remote-work-detail .remote-work-upstream");
    expect(badge.text()).toBe("上游：已结束");
    expect(badge.classes()).toContain("is-inactive");
    expect(badge.attributes("data-upstream-active")).toBe("false");

    expect(wrapper.text()).toContain("上游已结束/已关闭，已停止自动推进");
    expect(wrapper.text()).toContain("这不等于任务完成");
    // 不能落到通用的执行失败文案，也不能把机器码直接显示给用户
    expect(wrapper.text()).not.toContain("推进执行失败");
    expect(wrapper.text()).not.toContain("run_failed");
  });

  it("没有上游字段时列表与详情都不出现徽标（回归）", async () => {
    const wrapper = await mountPaired();
    await openLark(wrapper);

    expect(wrapper.findAll(".remote-work-item")).toHaveLength(2);
    expect(wrapper.findAll(".remote-work-upstream")).toHaveLength(0);

    await wrapper.get(".remote-work-item").trigger("click");
    await flushPromises();
    expect(wrapper.find(".remote-work-detail").exists()).toBe(true);
    expect(wrapper.findAll(".remote-work-upstream")).toHaveLength(0);
    // 既有阻塞原因文案不变
    expect(wrapper.text()).toContain("推进执行失败");
  });
});
