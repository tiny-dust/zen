// 外部 CLI 原生续聊绑定（cli_session_bindings JSON 列）主进程侧回归：
// - 按 CLI 分槽：claude 与 codex 各存一份互不覆盖，切回原 CLI 仍取回原值；
// - 写入校验（非法 runtime/state/空 id/sessionId 不落库）、mark 只改指定槽、clear 按槽或全部；
// - 脏 JSON 不崩；旧库（无该列）补列后旧行可读、可写。
import Database from "better-sqlite3";
import { frameworkStateStore } from "./framework-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  appendMessage,
  clearSessionCliBinding,
  clearSessionModelHistory,
  createSession,
  getSession,
  getSessionRecord,
  getSessionCliBinding,
  listSessionCliBindings,
  listWorkspaceGroups,
  markSessionCliBinding,
  renameSession,
  searchSessions,
  setCurrentUserId,
  setSessionArchived,
  setSessionCliBinding,
  setSessionRuntimeCli,
  updateSessionAutoRoute,
} from "./workspace-db";

// 内存库替换真实连接：workspace-db 全部数据访问都经 getDb（见 model-db-connection.ts）
let conn: Database.Database;
vi.mock("./model-db-connection", () => ({
  getDb: () => conn,
}));

vi.mock("./secret", () => ({
  encryptSecret: async (value: string) => "sealed:" + value,
  decryptSecret: async (value: string) => value.slice(7),
}));

/** 旧版 chat_sessions 表结构：没有 cli_session_bindings 列 */
function createMemoryDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT,
      kind TEXT NOT NULL DEFAULT 'workspace',
      pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE chat_sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_id TEXT,
      draft TEXT NOT NULL DEFAULT '',
      pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      user_id TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'interactive',
      runtime_cli TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
    CREATE TABLE chat_messages (
      id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      reasoning TEXT,
      reasoning_ms INTEGER,
      meta_json TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, id),
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
    );
    CREATE TABLE session_task_lists (
      session_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      items_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, version),
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
    );
    INSERT INTO workspaces (id, name, path, kind, archived, created_at) VALUES ('common', '公共区', NULL, 'common', 0, 1);
  `);
  return db;
}

function insertSession(id: string, userId = ""): void {
  conn
    .prepare(
      `INSERT INTO chat_sessions (id, title, workspace_id, user_id, created_at, updated_at)
       VALUES (?, 'T', NULL, ?, 1, 1)`,
    )
    .run(id, userId);
}

function columnNames(): string[] {
  return (conn.prepare("PRAGMA table_info(chat_sessions)").all() as Array<{ name: string }>).map(
    (col) => col.name,
  );
}

beforeEach(() => {
  conn = createMemoryDb();
  setCurrentUserId(null);
});

afterEach(() => {
  conn.close();
  setCurrentUserId(null);
  vi.clearAllMocks();
});

describe("会话创建来源", () => {
  it("只在首次创建时写入，改名、归档、搜索和恢复保持一致", () => {
    conn.exec("ALTER TABLE chat_sessions ADD COLUMN pair_mode INTEGER NOT NULL DEFAULT 0");
    expect(createSession("common", "s", "lark").source).toBe("lark");
    expect(createSession("common", "s", "automation").source).toBe("lark");
    expect(createSession("common", "task", "automation").source).toBe("automation");
    expect(createSession("common", "manual").source).toBeUndefined();
    expect(createSession("common", "manual", "automation").source).toBeUndefined();
    renameSession("s", "排查构建");
    setSessionArchived("s", true);
    const group = listWorkspaceGroups()[0]!;
    expect(group.sessions.find(s => s.id === "s")).toMatchObject({ archived: true, source: "lark" });
    expect(searchSessions("排查构建")[0]).toMatchObject({ id: "s", source: "lark" });
    expect(getSession("s")?.session.source).toBe("lark");
    expect(getSessionRecord("task")?.source).toBe("automation");
    conn.prepare("UPDATE chat_sessions SET creation_source = 'other' WHERE id = 's'").run();
    expect(getSessionRecord("s")?.source).toBeUndefined();
  });

  it("旧库只回填专属关联，不根据标题、定时任务目标或任务发起会话推断", () => {
    for (const id of ["lark", "task", "previous", "manual"]) insertSession(id);
    conn.exec(`
      UPDATE chat_sessions SET title = '任务 · 飞书' WHERE id = 'manual';
      CREATE TABLE wi_items (session_id TEXT);
      INSERT INTO wi_items VALUES ('lark');
      CREATE TABLE tasks (anchor_session_id TEXT, origin_conversation_id TEXT);
      INSERT INTO tasks VALUES ('task', 'manual');
      CREATE TABLE task_attempts (session_id TEXT);
      INSERT INTO task_attempts VALUES ('previous');
      CREATE TABLE scheduled_tasks (target_session_id TEXT);
      INSERT INTO scheduled_tasks VALUES ('manual');
      CREATE TABLE scheduled_task_runs (session_id TEXT);
      INSERT INTO scheduled_task_runs VALUES ('manual');
    `);
    expect(getSessionRecord("lark")?.source).toBe("lark");
    expect(getSessionRecord("task")?.source).toBe("automation");
    expect(getSessionRecord("previous")?.source).toBe("automation");
    expect(searchSessions("任务 · 飞书")[0]?.source).toBeUndefined();
    expect(getSessionRecord("lark")?.updatedAt).toBe(1);
  });
});

it("Plan 决策仅覆盖本人指定用户消息的 Auto 元数据，保留原内容与附件", () => {
  const initial = { framework: "vela", collaborationEnabled: false };
  const extras = { attachments: [{ name: "file" }], skills: [{ name: "ref" }] };
  const message = { id: "m", role: "user" as const, content: "原文", createdAt: 1, meta: { autoRoute: initial, ...extras } };
  for (const id of ["first", "other"]) {
    insertSession(id);
    appendMessage(id, message);
  }
  appendMessage("first", { ...message, id: "manual", meta: extras });
  appendMessage("first", { ...message, id: "assistant", role: "assistant" });
  const final = { framework: "deep-agents", collaborationEnabled: false, modelId: "pro" };
  setCurrentUserId("different");
  updateSessionAutoRoute("first", "m", final);
  setCurrentUserId(null);
  const read = () => getSession("first")!.messages;
  expect(read()[0]?.meta).toEqual(message.meta);
  for (const id of ["m", "manual", "assistant"]) updateSessionAutoRoute("first", id, final);
  expect(read()[0]).toMatchObject({
    ...message, meta: { autoRoute: final, framework: "deep-agents", ...extras },
  });
  expect(read()[1]?.meta).toEqual(extras);
  expect(read()[2]?.meta).toEqual(message.meta);
  expect(getSession("other")!.messages[0]?.meta).toEqual(message.meta);
  updateSessionAutoRoute("first", "m", { ...final, framework: "deepseek-superagent" });
  expect(read()[0]?.meta?.framework).toBe("deep-agents");
  updateSessionAutoRoute("first", "m", initial);
  expect(read()[0]?.meta).toEqual(message.meta);
  conn.exec("UPDATE chat_messages SET meta_json = 'invalid' WHERE session_id = 'first' AND id = 'm'");
  expect(() => updateSessionAutoRoute("first", "m", final)).not.toThrow();
});

it("隔离不同模型的检查点，清理分叉历史时保留待核对的远程工单", async () => {
  insertSession("session");
  conn.exec(`
    CREATE TABLE session_framework_state (session_id TEXT REFERENCES chat_sessions(id) ON DELETE CASCADE,
      scope TEXT, state TEXT, PRIMARY KEY(session_id, scope));
    CREATE TABLE session_model_messages (session_id TEXT);
    CREATE TABLE session_model_instructions (session_id TEXT);
  `);
  const scope = ["deep-agents", "project", "p1", "m1"];
  const deep = frameworkStateStore("session", scope, () => true);
  const local = frameworkStateStore("session", ["deepseek-superagent-local", ...scope.slice(1)], () => true);
  const remote = frameworkStateStore("session", ["deepseek-superagent", "project"], () => true);
  await deep.saveFrameworkState("checkpoint");
  await local.saveFrameworkState("local-ticket");
  await remote.saveFrameworkState("pending");
  expect(await local.loadFrameworkState()).toBe("local-ticket");
  expect(await deep.loadFrameworkState()).toBe("checkpoint");
  expect(await frameworkStateStore("session", [...scope.slice(0, -1), "m2"], () => true).loadFrameworkState()).toBeUndefined();
  await expect(frameworkStateStore("session", scope, () => false).saveFrameworkState("late")).rejects.toThrow();
  expect(await deep.loadFrameworkState()).toBe("checkpoint");
  clearSessionModelHistory("session");
  expect(await deep.loadFrameworkState()).toBeUndefined();
  expect(await local.loadFrameworkState()).toBeUndefined();
  expect(await remote.loadFrameworkState()).toBe("pending");
  conn.prepare("DELETE FROM chat_sessions WHERE id=?").run("session");
  expect(await remote.loadFrameworkState()).toBeUndefined();
});

it("旧会话保留原执行者，框架和 CLI 互斥，拒绝未知值", () => {
  insertSession("framework");
  const read = () => getSession("framework")!.session;
  expect(read().framework).toBeUndefined();
  setSessionRuntimeCli("framework", "codex");
  expect(read().runtimeCli).toBe("codex");
  setSessionRuntimeCli("framework", null, "openai-agents");
  expect(read()).toMatchObject({ framework: "openai-agents", runtimeCli: null });
  expect(() => setSessionRuntimeCli("framework", "claude", "deep-agents")).toThrow();
  expect(() => setSessionRuntimeCli("framework", null, "unknown")).toThrow();
  expect(read().framework).toBe("openai-agents");
  setSessionRuntimeCli("framework", null, "deepseek-superagent");
  expect(read().framework).toBe("deepseek-superagent");
  setSessionRuntimeCli("framework", null, "deepseek-superagent-local");
  expect(read()).toMatchObject({ framework: "deepseek-superagent-local", runtimeCli: null });
  expect(() => setSessionRuntimeCli("framework", "codex", "deepseek-superagent-local")).toThrow();
  setSessionRuntimeCli("framework", null);
  expect(read().framework).toBeUndefined();
});

describe("cli 续聊绑定读写", () => {
  it("旧库补列：只补 cli_session_bindings 一列，旧行可读且视为无绑定", () => {
    insertSession("s-old");
    expect(columnNames()).not.toContain("cli_session_bindings");
    // 读旧行不炸：没有绑定列时按无绑定处理
    expect(getSession("s-old")?.session.id).toBe("s-old");
    expect(getSession("s-old")?.session.cliSession).toBeNull();
    expect(getSessionCliBinding("s-old", "claude")).toBeNull();
    expect(listSessionCliBindings("s-old")).toEqual({});

    setSessionCliBinding("s-old", "claude", {
      sessionId: "vendor-1",
      cwd: "/repo",
      state: "active",
    });
    expect(columnNames()).toContain("cli_session_bindings");
    expect(getSessionCliBinding("s-old", "claude")).toEqual({
      sessionId: "vendor-1",
      runtime: "claude",
      cwd: "/repo",
      state: "active",
    });
  });

  it("按 CLI 分槽：claude 与 codex 各存一份互不覆盖，切回原 CLI 取回原值", () => {
    insertSession("s-slots");
    setSessionCliBinding("s-slots", "claude", {
      sessionId: "vendor-claude",
      cwd: "/repo/a",
      state: "active",
    });
    setSessionCliBinding("s-slots", "codex", {
      sessionId: "thread-codex",
      cwd: "/repo/a",
      state: "active",
    });

    // 写入 codex 不覆盖 claude 槽
    expect(getSessionCliBinding("s-slots", "claude")).toEqual({
      sessionId: "vendor-claude",
      runtime: "claude",
      cwd: "/repo/a",
      state: "active",
    });
    expect(getSessionCliBinding("s-slots", "codex")?.sessionId).toBe("thread-codex");
    expect(Object.keys(listSessionCliBindings("s-slots")).sort()).toEqual(["claude", "codex"]);

    // 落库形态是一个 JSON 列（key = runtime，单槽不含 runtime 字段）
    const raw = conn
      .prepare("SELECT cli_session_bindings FROM chat_sessions WHERE id = 's-slots'")
      .get() as { cli_session_bindings: string };
    expect(JSON.parse(raw.cli_session_bindings)).toEqual({
      claude: { sessionId: "vendor-claude", cwd: "/repo/a", state: "active" },
      codex: { sessionId: "thread-codex", cwd: "/repo/a", state: "active" },
    });

    // 会话记录上的 cliSession 跟随当前底座那一槽
    setSessionRuntimeCli("s-slots", "claude");
    expect(getSession("s-slots")?.session.cliSession?.sessionId).toBe("vendor-claude");
    setSessionRuntimeCli("s-slots", "codex");
    expect(getSession("s-slots")?.session.cliSession?.sessionId).toBe("thread-codex");
  });

  it("非法 runtime / 非法 state / 空 sessionId / 空 id 不落库", () => {
    insertSession("s-bad");
    setSessionCliBinding("s-bad", "not-a-cli", {
      sessionId: "vendor-1",
      cwd: "/repo",
      state: "active",
    });
    expect(listSessionCliBindings("s-bad")).toEqual({});

    setSessionCliBinding("s-bad", "claude", { sessionId: "vendor-1", cwd: "/repo", state: "unknown" });
    expect(getSessionCliBinding("s-bad", "claude")).toBeNull();

    setSessionCliBinding("s-bad", "claude", { sessionId: "   ", cwd: "/repo", state: "active" });
    expect(getSessionCliBinding("s-bad", "claude")).toBeNull();

    // 空 id：不抛错、不落库
    expect(() =>
      setSessionCliBinding("", "claude", { sessionId: "vendor-1", cwd: "/repo", state: "active" }),
    ).not.toThrow();
    expect(listSessionCliBindings("")).toEqual({});
    expect(getSessionCliBinding("", "claude")).toBeNull();
    // 非法 runtime 读取也不崩
    expect(getSessionCliBinding("s-bad", "nope")).toBeNull();
  });

  it("mark 只改指定槽；clear 按槽清除，不传 runtime 清空全部", () => {
    insertSession("s-mark");
    markSessionCliBinding("s-mark", "claude", "stale");
    expect(listSessionCliBindings("s-mark")).toEqual({});

    setSessionCliBinding("s-mark", "claude", {
      sessionId: "vendor-claude",
      cwd: "/repo",
      state: "active",
    });
    setSessionCliBinding("s-mark", "codex", {
      sessionId: "thread-codex",
      cwd: "/repo",
      state: "active",
    });

    markSessionCliBinding("s-mark", "claude", "invalid");
    expect(getSessionCliBinding("s-mark", "claude")?.state).toBe("invalid");
    // 标记一个槽不影响另一个槽
    expect(getSessionCliBinding("s-mark", "codex")?.state).toBe("active");
    // 非法状态 / 非法 runtime 忽略，绑定保持原样
    markSessionCliBinding("s-mark", "claude", "nope" as never);
    expect(getSessionCliBinding("s-mark", "claude")?.state).toBe("invalid");
    markSessionCliBinding("s-mark", "nope", "stale");
    expect(getSessionCliBinding("s-mark", "codex")?.state).toBe("active");

    // 按槽清除：只清 claude，codex 仍可续聊
    clearSessionCliBinding("s-mark", "claude");
    expect(getSessionCliBinding("s-mark", "claude")).toBeNull();
    expect(getSessionCliBinding("s-mark", "codex")?.sessionId).toBe("thread-codex");

    // 不传 runtime：清空全部
    clearSessionCliBinding("s-mark");
    expect(listSessionCliBindings("s-mark")).toEqual({});
    expect(getSession("s-mark")?.session.cliSession).toBeNull();
  });

  it("脏数据：非法 JSON / 非对象 / 非法 key / 缺 state 都不崩", () => {
    insertSession("s-dirty");
    // 先触发补列（真实库由 app 启动流程补；这里用一次读调用）
    expect(listSessionCliBindings("s-dirty")).toEqual({});
    const write = (json: string | null) =>
      conn
        .prepare("UPDATE chat_sessions SET cli_session_bindings = ? WHERE id = 's-dirty'")
        .run(json);

    write("{not json");
    expect(() => getSession("s-dirty")).not.toThrow();
    expect(getSession("s-dirty")?.session.cliSession).toBeNull();
    expect(getSessionCliBinding("s-dirty", "claude")).toBeNull();
    expect(listSessionCliBindings("s-dirty")).toEqual({});

    write("[1,2,3]");
    expect(listSessionCliBindings("s-dirty")).toEqual({});

    write(JSON.stringify({ nope: { sessionId: "vendor-x", cwd: "/r", state: "active" } }));
    expect(listSessionCliBindings("s-dirty")).toEqual({});

    write(JSON.stringify({ claude: { sessionId: "vendor-3", cwd: "/repo" } }));
    expect(getSessionCliBinding("s-dirty", "claude")?.state).toBe("stale");

    // 脏数据不阻塞后续正常写入
    setSessionCliBinding("s-dirty", "claude", {
      sessionId: "vendor-4",
      cwd: "/repo",
      state: "active",
    });
    expect(getSessionCliBinding("s-dirty", "claude")?.sessionId).toBe("vendor-4");
  });

  it("跨账号隔离：别人的会话读不到、也改不了绑定", () => {
    insertSession("s-alice", "alice");
    setCurrentUserId("alice");
    setSessionCliBinding("s-alice", "claude", {
      sessionId: "vendor-alice",
      cwd: "/repo-alice",
      state: "active",
    });
    expect(getSessionCliBinding("s-alice", "claude")?.sessionId).toBe("vendor-alice");

    setCurrentUserId("bob");
    expect(getSessionCliBinding("s-alice", "claude")).toBeNull();
    expect(listSessionCliBindings("s-alice")).toEqual({});
    markSessionCliBinding("s-alice", "claude", "stale");
    clearSessionCliBinding("s-alice", "claude");

    setCurrentUserId("alice");
    expect(getSessionCliBinding("s-alice", "claude")).toEqual({
      sessionId: "vendor-alice",
      runtime: "claude",
      cwd: "/repo-alice",
      state: "active",
    });
  });
});
