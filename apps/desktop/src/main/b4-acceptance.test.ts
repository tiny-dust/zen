// B4「外部 CLI 原生续聊」独立验收（测试专家，不改生产代码）：
// - 走真实的 workspace-db（临时文件 sqlite）+ 真实的 agent-runner 分支，
//   只把 cli-runtime 的探测与进程启动换成可编排的假实现；
// - AC1-AC8 逐条落到可执行断言；复验按 CLI 分槽存储（cli_session_bindings 单列 JSON）；
// - AC4 由上一轮的 it.fails 改为断言性用例：切回原 CLI 必须复用原厂商会话；
// - 真实 CLI 只做只读参数/帮助核对，不发起续聊请求。
import Database from "better-sqlite3";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

interface FakeRunCall {
  id: string;
  resumeSessionId?: string;
  cwd: string;
  prompt: string;
}

interface FakeBehavior {
  ok: boolean;
  sessionId?: string;
  text?: string;
  error?: string;
  /** 挂住不返回，等测试显式 stop（验证「用户取消」） */
  hang?: boolean;
}

const state = vi.hoisted(() => ({
  db: null as unknown,
  runs: [] as FakeRunCall[],
  behavior: null as FakeBehavior | null,
  resolveHang: null as (() => void) | null,
  stopCalls: 0,
}));

// CLI binding persistence uses synthetic paths; checkout coordination is exercised separately.
vi.mock("./session-worktree", () => ({ resolveSessionWorktreeRoot: async () => null }));
vi.mock("./workspace-auto-isolation", () => ({ createAutomaticMutationBridge: () => ({
  activate: async () => undefined,
  prepare: async (paths?: string[]) => ({ token: "fixture-grant", cwd: paths?.[0] }),
  begin: async () => "fixture-grant", finish: async () => undefined,
  complete: async () => ({ pending: [], conflicts: [] }),
}) }));
vi.mock("./workspace-control", () => ({ createMutationBridge: () => ({ begin: async () => "fixture-grant", finish: async () => undefined }) }));

vi.mock("./model-db-connection", () => ({ getDb: () => state.db }));

// 只替换「探测 + 起进程」这一层：参数配方与解析仍由真实 cli-runtime 在下面的
// importActual 用例里测；这里关心 runner 何时带 resumeSessionId、何时写哪个槽。
vi.mock("./cli-runtime", async () => {
  const { CLI_RUNTIME_IDS } = await import("@vela/shared");
  return {
    detectCliRuntimes: () =>
      CLI_RUNTIME_IDS.map((id) => ({
        id,
        label: id,
        command: id,
        path: `/fake/bin/${id}`,
        structured: true,
      })),
    startCliRun: (options: {
      id: string;
      resumeSessionId?: string;
      cwd: string;
      prompt: string;
      onDelta?: (text: string) => void;
      onSession?: (id: string) => void;
    }) => {
      state.runs.push({
        id: options.id,
        resumeSessionId: options.resumeSessionId,
        cwd: options.cwd,
        prompt: options.prompt,
      });
      const behavior: FakeBehavior = state.behavior ?? { ok: true };
      let settle: (value: { ok: boolean; exitCode: number | null; error?: string }) => void = () => {};
      const done = new Promise<{ ok: boolean; exitCode: number | null; error?: string }>((resolve) => {
        settle = resolve;
      });
      const finish = () => {
        if (behavior.sessionId) options.onSession?.(behavior.sessionId);
        if (behavior.text) options.onDelta?.(behavior.text);
        settle({
          ok: behavior.ok,
          exitCode: behavior.ok ? 0 : 1,
          ...(behavior.error ? { error: behavior.error } : {}),
        });
      };
      if (behavior.hang) {
        state.resolveHang = () => settle({ ok: false, exitCode: null, error: "被停止" });
      } else {
        queueMicrotask(finish);
      }
      return {
        done,
        stop: () => {
          state.stopCalls += 1;
          settle({ ok: false, exitCode: null, error: "被停止" });
        },
      };
    },
  };
});

// agent-runner 的其它依赖：凡是在模块加载期就碰 electron 的一律替换成空实现
vi.mock("./user-ipc", () => ({ loadAppSettings: vi.fn(async () => ({})) }));
vi.mock("./zen-dir", () => ({
  loadAgentSettings: vi.fn(async () => ({
    sandboxMode: "off",
    permissionMode: "auto",
    approvalRules: [],
    skillExtraPaths: [],
  })),
  sessionCacheDir: vi.fn(() => "/tmp/zen-b4-session"),
}));
vi.mock("./browser/service", () => ({
  getBrowserService: vi.fn(() => null),
  getBrowserRegistry: vi.fn(() => ({ forScope: vi.fn(() => ({})) })),
  createScopeBrowserBridge: vi.fn(() => ({})),
}));
vi.mock("./lark/ipc", () => ({ notifyLarkEvent: vi.fn() }));
vi.mock("./mcp-ipc", () => ({ enabledMcpTools: vi.fn(async () => []), collectMcpReadiness: vi.fn(async () => ({ tools: [], issues: [] })) }));
vi.mock("./abilities/cua", () => ({ getCuaService: vi.fn(() => ({ bridge: () => ({}) })) }));
vi.mock("./pet-service", () => ({ recordPetRunEvent: vi.fn(), registerPetRun: vi.fn() }));
vi.mock("./workflow-ipc", () => ({ isWorkflowSessionActive: vi.fn(() => false) }));

import { runAgentRequest, stopCliRun } from "./agent-runner";
import {
  clearSessionCliBinding,
  createSession,
  createWorkspace,
  getSession,
  getSessionCliBinding,
  listSessionCliBindings,
  setCurrentUserId,
  setSessionCliBinding,
  setSessionRuntimeCli,
} from "./workspace-db";

import type { AgentRunRequest, AgentStreamEvent } from "@vela/shared";

interface SchemaOptions {
  /** 当前结构：单列 cli_session_bindings（JSON，按 CLI 分槽） */
  bindingsColumn?: boolean;
  /** B4 早期构建留下的四列单槽结构（已废弃，用于验证旧库可读性） */
  legacySlotColumns?: boolean;
}

function schema(options: SchemaOptions = {}): string {
  const { bindingsColumn = true, legacySlotColumns = false } = options;
  const cliColumns = [
    bindingsColumn ? "cli_session_bindings TEXT," : "",
    legacySlotColumns ? "cli_session_id TEXT, cli_session_runtime TEXT, cli_session_cwd TEXT, cli_session_state TEXT," : "",
  ].join(" ");
  return `
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT,
      kind TEXT NOT NULL DEFAULT 'workspace', pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
    CREATE TABLE chat_sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_id TEXT,
      draft TEXT NOT NULL DEFAULT '', pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0, user_id TEXT NOT NULL DEFAULT '',
      model_provider_id TEXT, model_id TEXT,
      plan_model_provider_id TEXT, plan_model_id TEXT,
      act_model_provider_id TEXT, act_model_id TEXT,
      pair_mode INTEGER NOT NULL DEFAULT 1,
      mode TEXT NOT NULL DEFAULT 'interactive',
      goal_json TEXT, runtime_cli TEXT, side_chat_of TEXT,
      ${cliColumns}
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
    CREATE TABLE chat_messages (
      id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
      content TEXT NOT NULL, reasoning TEXT, reasoning_ms INTEGER,
      meta_json TEXT, created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, id),
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
    );
    CREATE TABLE session_task_lists (
      session_id TEXT NOT NULL, version INTEGER NOT NULL, items_json TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY (session_id, version),
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
    );
    INSERT INTO workspaces (id, name, path, kind, archived, created_at)
      VALUES ('common', '公共区', NULL, 'common', 0, 1);
  `;
}

const tmp = mkdtempSync(join(tmpdir(), "zen-b4-acceptance-"));
let opened: Database.Database | null = null;
let dbSeq = 0;

/** 打开一个临时文件库（reopen 同一路径即模拟应用重启）；每个用例独立文件 */
function openDb(name = "", options: SchemaOptions = {}): Database.Database {
  dbSeq += 1;
  const db = new Database(join(tmp, name || `zen-${dbSeq}.sqlite`));
  db.pragma("foreign_keys = ON");
  db.exec(schema(options));
  opened = db;
  state.db = db;
  return db;
}

function reopen(db: Database.Database): Database.Database {
  const path = db.name;
  db.close();
  const next = new Database(path);
  next.pragma("foreign_keys = ON");
  opened = next;
  state.db = next;
  return next;
}

function columnNames(db: Database.Database): string[] {
  return (db.prepare("PRAGMA table_info(chat_sessions)").all() as Array<{ name: string }>).map(
    (col) => col.name,
  );
}

afterEach(() => {
  opened?.close();
  opened = null;
  state.db = null;
  state.runs = [];
  state.behavior = null;
  state.resolveHang = null;
  state.stopCalls = 0;
  setCurrentUserId(null);
});

function cliRequest(sessionId: string, runtimeCli: AgentRunRequest["runtimeCli"], root: string, text = "hi"): AgentRunRequest {
  return {
    sessionId,
    workspaceRoot: root,
    userMessage: text,
    history: [],
    runtimeCli,
  };
}

async function run(request: AgentRunRequest, events: AgentStreamEvent[] = []) {
  return runAgentRequest(request, {
    sessions: new Map(),
    send: (event) => events.push(event),
  });
}

/** 等到假进程被启动（startCliRun 已记录） */
async function waitForRun(count: number): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (state.runs.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`进程没有在第 ${count} 次被启动`);
}

describe("AC1/AC2 首次成功写绑定，重启后仍能续聊", () => {
  it("写入 claude 槽（id+cwd+active），重新打开库后同一条，第二条消息带 resume", async () => {
    const db = openDb();
    createSession(null, "s-1");
    setSessionRuntimeCli("s-1", "claude");
    state.behavior = { ok: true, sessionId: "vendor-claude-1", text: "第一轮" };

    const first = await run(cliRequest("s-1", "claude", "/repo/a"));
    expect(first.ok).toBe(true);
    expect(state.runs[0]?.resumeSessionId).toBeUndefined();
    expect(getSessionCliBinding("s-1", "claude")).toEqual({
      sessionId: "vendor-claude-1",
      runtime: "claude",
      cwd: "/repo/a",
      state: "active",
    });
    // 落库只有一个 JSON 列，单槽内不再存 runtime（key 表达）
    const raw = db.prepare("SELECT cli_session_bindings FROM chat_sessions WHERE id = 's-1'").get() as {
      cli_session_bindings: string;
    };
    expect(JSON.parse(raw.cli_session_bindings)).toEqual({
      claude: { sessionId: "vendor-claude-1", cwd: "/repo/a", state: "active" },
    });

    // 重启：关连接、重新打开同一个库文件
    reopen(db);
    expect(getSessionCliBinding("s-1", "claude")).toEqual({
      sessionId: "vendor-claude-1",
      runtime: "claude",
      cwd: "/repo/a",
      state: "active",
    });
    // session.cliSession = 当前底座那一槽（runtime_cli=claude）
    expect(getSession("s-1")?.session.cliSession?.sessionId).toBe("vendor-claude-1");

    state.behavior = { ok: true, sessionId: "vendor-claude-1", text: "第二轮" };
    const second = await run(cliRequest("s-1", "claude", "/repo/a", "继续"));
    expect(second.ok).toBe(true);
    expect(state.runs).toHaveLength(2);
    expect(state.runs[1]?.resumeSessionId).toBe("vendor-claude-1");
  });

  it("首次执行失败不写绑定（不产生伪绑定）", async () => {
    openDb();
    createSession(null, "s-fail");
    setSessionRuntimeCli("s-fail", "claude");
    state.behavior = { ok: false, error: "not logged in" };
    const result = await run(cliRequest("s-fail", "claude", "/repo/a"));
    expect(result.ok).toBe(false);
    expect(getSessionCliBinding("s-fail", "claude")).toBeNull();
    expect(listSessionCliBindings("s-fail")).toEqual({});
  });
});

describe("AC3 续聊失败标 stale，且不自动新开", () => {
  it("进程失败 → claude 槽 stale；再来一条在起进程前就拒绝", async () => {
    openDb();
    createSession(null, "s-3");
    setSessionRuntimeCli("s-3", "claude");
    setSessionCliBinding("s-3", "claude", { sessionId: "vendor-1", cwd: "/repo/a", state: "active" });

    state.behavior = { ok: false, error: "session not found" };
    const failed = await run(cliRequest("s-3", "claude", "/repo/a"));
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("session not found");
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]?.resumeSessionId).toBe("vendor-1");
    expect(getSessionCliBinding("s-3", "claude")?.state).toBe("stale");

    const blocked = await run(cliRequest("s-3", "claude", "/repo/a", "再来"));
    expect(blocked.ok).toBe(false);
    // 关键：没有起第二个进程，也没有把旧 id 拿去重试
    expect(state.runs).toHaveLength(1);
    expect(blocked.error).toContain("不会自动新开会话");
  });

  it("stale 只影响该 CLI：另一个 CLI 的槽位仍可续聊", async () => {
    openDb();
    createSession(null, "s-3b");
    setSessionRuntimeCli("s-3b", "claude");
    setSessionCliBinding("s-3b", "claude", { sessionId: "vendor-claude", cwd: "/repo/a", state: "active" });
    setSessionCliBinding("s-3b", "codex", { sessionId: "thread-codex", cwd: "/repo/a", state: "active" });

    state.behavior = { ok: false, error: "boom" };
    await run(cliRequest("s-3b", "claude", "/repo/a"));
    expect(getSessionCliBinding("s-3b", "claude")?.state).toBe("stale");
    expect(getSessionCliBinding("s-3b", "codex")?.state).toBe("active");

    setSessionRuntimeCli("s-3b", "codex");
    state.behavior = { ok: true, sessionId: "thread-codex", text: "codex 续上" };
    const next = await run(cliRequest("s-3b", "codex", "/repo/a"));
    expect(next.ok).toBe(true);
    expect(state.runs.at(-1)?.resumeSessionId).toBe("thread-codex");
  });

  it("用户主动取消不算失败，不标 stale", async () => {
    openDb();
    createSession(null, "s-cancel");
    setSessionRuntimeCli("s-cancel", "claude");
    setSessionCliBinding("s-cancel", "claude", { sessionId: "vendor-1", cwd: "/repo/a", state: "active" });
    state.behavior = { ok: false, hang: true };

    const events: AgentStreamEvent[] = [];
    const pending = run(cliRequest("s-cancel", "claude", "/repo/a"), events);
    await waitForRun(1);
    expect(stopCliRun("s-cancel")).toBe(true);
    const result = await pending;
    // 取消不是错误（agent-runner 现有语义：reason=cancelled 时返回 ok:true）
    expect(result.ok).toBe(true);
    expect(events.some((event) => event.type === "done" && event.reason === "cancelled")).toBe(true);
    expect(state.stopCalls).toBe(1);
    expect(getSessionCliBinding("s-cancel", "claude")?.state).toBe("active");
  });
});

describe("AC4 跨 CLI 不复用：按 CLI 分槽互不覆盖", () => {
  it("claude 一轮 → codex 一轮 → 切回 claude 仍复用原 claude id，codex 槽也在", async () => {
    openDb();
    createSession(null, "s-4");
    setSessionRuntimeCli("s-4", "claude");

    // 第一轮：claude 成功，写 claude 槽
    state.behavior = { ok: true, sessionId: "vendor-claude-1", text: "claude 第一轮" };
    expect((await run(cliRequest("s-4", "claude", "/repo/a"))).ok).toBe(true);
    expect(state.runs[0]?.resumeSessionId).toBeUndefined();

    // 第二轮：切到 codex，不带 claude 的 id，成功写 codex 槽
    setSessionRuntimeCli("s-4", "codex");
    state.behavior = { ok: true, sessionId: "thread-codex-1", text: "codex 第一轮" };
    expect((await run(cliRequest("s-4", "codex", "/repo/a"))).ok).toBe(true);
    expect(state.runs[1]?.resumeSessionId).toBeUndefined();
    expect(getSessionCliBinding("s-4", "codex")?.sessionId).toBe("thread-codex-1");
    // 两槽并存，claude 槽未被 codex 覆盖
    expect(getSessionCliBinding("s-4", "claude")?.sessionId).toBe("vendor-claude-1");
    expect(Object.keys(listSessionCliBindings("s-4")).sort()).toEqual(["claude", "codex"]);

    // 第三轮：切回 claude，必须复用原来的 claude 会话（不是静默新开）
    setSessionRuntimeCli("s-4", "claude");
    state.behavior = { ok: true, sessionId: "vendor-claude-1", text: "claude 第二轮" };
    expect((await run(cliRequest("s-4", "claude", "/repo/a", "继续"))).ok).toBe(true);
    expect(state.runs[2]?.resumeSessionId).toBe("vendor-claude-1");

    // 第四轮：再切 codex，也复用 codex 那条
    setSessionRuntimeCli("s-4", "codex");
    state.behavior = { ok: true, sessionId: "thread-codex-1", text: "codex 第二轮" };
    expect((await run(cliRequest("s-4", "codex", "/repo/a", "继续"))).ok).toBe(true);
    expect(state.runs[3]?.resumeSessionId).toBe("thread-codex-1");
  });

  it("清除 claude 槽不影响 codex 槽；claude 重新开始、codex 继续续聊", async () => {
    openDb();
    createSession(null, "s-4b");
    setSessionRuntimeCli("s-4b", "claude");
    setSessionCliBinding("s-4b", "claude", { sessionId: "vendor-claude", cwd: "/repo/a", state: "active" });
    setSessionCliBinding("s-4b", "codex", { sessionId: "thread-codex", cwd: "/repo/a", state: "active" });

    clearSessionCliBinding("s-4b", "claude");
    expect(getSessionCliBinding("s-4b", "claude")).toBeNull();
    expect(getSessionCliBinding("s-4b", "codex")?.sessionId).toBe("thread-codex");

    state.behavior = { ok: true, sessionId: "vendor-claude-new", text: "新开" };
    expect((await run(cliRequest("s-4b", "claude", "/repo/a"))).ok).toBe(true);
    expect(state.runs[0]?.resumeSessionId).toBeUndefined();

    setSessionRuntimeCli("s-4b", "codex");
    expect((await run(cliRequest("s-4b", "codex", "/repo/a"))).ok).toBe(true);
    expect(state.runs[1]?.resumeSessionId).toBe("thread-codex");
  });

  it("预置 claude 绑定后跑 codex 不带 resumeSessionId（原缺陷用例，断言化保留）", async () => {
    openDb();
    createSession(null, "s-4c");
    setSessionCliBinding("s-4c", "claude", { sessionId: "vendor-claude", cwd: "/repo/a", state: "active" });
    state.behavior = { ok: true, sessionId: "thread-codex", text: "codex 回复" };

    const result = await run(cliRequest("s-4c", "codex", "/repo/a"));
    expect(result.ok).toBe(true);
    expect(state.runs[0]?.id).toBe("codex");
    expect(state.runs[0]?.resumeSessionId).toBeUndefined();
  });
});

describe("AC5 cwd 变化标 invalid，不删、不复用旧 id", () => {
  it("目录不同直接拒绝，只把当前 CLI 槽标 invalid；清除后可重新开始", async () => {
    openDb();
    createSession(null, "s-5");
    setSessionRuntimeCli("s-5", "claude");
    setSessionCliBinding("s-5", "claude", { sessionId: "vendor-1", cwd: "/repo/a", state: "active" });
    setSessionCliBinding("s-5", "codex", { sessionId: "thread-codex", cwd: "/repo/b", state: "active" });

    const blocked = await run(cliRequest("s-5", "claude", "/repo/b"));
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("/repo/a");
    expect(state.runs).toHaveLength(0);
    expect(getSessionCliBinding("s-5", "claude")).toEqual({
      sessionId: "vendor-1",
      runtime: "claude",
      cwd: "/repo/a",
      state: "invalid",
    });
    // 另一个 CLI 的槽位不受影响
    expect(getSessionCliBinding("s-5", "codex")?.state).toBe("active");

    // 回到原目录也仍然拒绝（必须用户显式重置）
    const stillBlocked = await run(cliRequest("s-5", "claude", "/repo/a"));
    expect(stillBlocked.ok).toBe(false);
    expect(state.runs).toHaveLength(0);

    // 「重新开始」出口：清该槽后可以新开会话
    clearSessionCliBinding("s-5", "claude");
    state.behavior = { ok: true, sessionId: "vendor-2", text: "新会话" };
    const fresh = await run(cliRequest("s-5", "claude", "/repo/a"));
    expect(fresh.ok).toBe(true);
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]?.resumeSessionId).toBeUndefined();
    expect(getSessionCliBinding("s-5", "claude")?.sessionId).toBe("vendor-2");
  });
});

describe("AC6 非续聊底座忽略 resume 且不写绑定", () => {
  it("cursor 即使会话已有 claude 绑定也不带 resume、不改任何槽", async () => {
    openDb();
    createSession(null, "s-6");
    setSessionRuntimeCli("s-6", "claude");
    setSessionCliBinding("s-6", "claude", { sessionId: "vendor-claude", cwd: "/repo/a", state: "active" });
    state.behavior = { ok: true, sessionId: "cursor-session-1", text: "cursor" };

    const result = await run(cliRequest("s-6", "cursor", "/repo/a"));
    expect(result.ok).toBe(true);
    expect(state.runs[0]?.resumeSessionId).toBeUndefined();
    expect(listSessionCliBindings("s-6")).toEqual({
      claude: { sessionId: "vendor-claude", runtime: "claude", cwd: "/repo/a", state: "active" },
    });
  });

  it("白名单只含 claude/codex（ACP 系与 cursor/pi 都不在列）", async () => {
    const { CLI_RESUMABLE_RUNTIME_IDS, isResumableCliRuntime, CLI_RUNTIME_IDS } = await import("@vela/shared");
    expect([...CLI_RESUMABLE_RUNTIME_IDS]).toEqual(["claude", "codex"]);
    for (const id of CLI_RUNTIME_IDS) {
      expect(isResumableCliRuntime(id)).toBe(id === "claude" || id === "codex");
    }
  });
});

describe("AC7 旧库迁移", () => {
  it("没有 cli_session_bindings 列的旧行可读，cliSession 为空且不报错；补列后可写", () => {
    const db = openDb("legacy.sqlite", { bindingsColumn: false });
    db.prepare(
      `INSERT INTO chat_sessions (id, title, workspace_id, user_id, runtime_cli, created_at, updated_at)
       VALUES ('s-old', '老会话', NULL, '', 'claude', 1, 1)`,
    ).run();

    expect(() => getSession("s-old")).not.toThrow();
    expect(getSession("s-old")?.session.cliSession).toBeNull();
    expect(getSessionCliBinding("s-old", "claude")).toBeNull();
    expect(listSessionCliBindings("s-old")).toEqual({});

    expect(columnNames(db)).toEqual(expect.arrayContaining(["cli_session_bindings"]));

    setSessionCliBinding("s-old", "claude", { sessionId: "vendor-new", cwd: "/repo/a", state: "active" });
    expect(getSessionCliBinding("s-old", "claude")?.sessionId).toBe("vendor-new");
    expect(getSession("s-old")?.session.cliSession?.runtime).toBe("claude");
    // 旧行历史消息/其它字段不受补列影响
    expect(getSession("s-old")?.session.runtimeCli).toBe("claude");
  });

  it("B4 早期四列单槽结构（含真实旧值）可读不崩，旧值不迁移（已记录为已知行为）", () => {
    const db = openDb("legacy-slots.sqlite", { bindingsColumn: false, legacySlotColumns: true });
    db.prepare(
      `INSERT INTO chat_sessions
         (id, title, workspace_id, user_id, runtime_cli,
          cli_session_id, cli_session_runtime, cli_session_cwd, cli_session_state,
          created_at, updated_at)
       VALUES ('s-legacy-slot', '旧槽会话', NULL, '', 'claude', 'vendor-old', 'claude', '/repo/a', 'active', 1, 1)`,
    ).run();

    expect(() => getSession("s-legacy-slot")).not.toThrow();
    expect(getSession("s-legacy-slot")?.session.id).toBe("s-legacy-slot");
    // 四列旧值不再被读取：新结构只认 cli_session_bindings
    expect(getSession("s-legacy-slot")?.session.cliSession).toBeNull();
    expect(getSessionCliBinding("s-legacy-slot", "claude")).toBeNull();
    expect(columnNames(db)).toContain("cli_session_bindings");
    expect(columnNames(db)).toContain("cli_session_id");

    // 旧行可继续正常写新结构
    setSessionCliBinding("s-legacy-slot", "claude", { sessionId: "vendor-new", cwd: "/repo/a", state: "active" });
    expect(getSessionCliBinding("s-legacy-slot", "claude")?.sessionId).toBe("vendor-new");
  });
});

describe("AC8 跨工作区隔离", () => {
  it("A 工作区会话的绑定不会被 B 工作区的会话读到或带上", async () => {
    openDb();
    const wsA = createWorkspace(join(tmp, "ws-a"));
    const wsB = createWorkspace(join(tmp, "ws-b"));
    createSession(wsA.id, "s-a");
    createSession(wsB.id, "s-b");
    setSessionRuntimeCli("s-a", "claude");
    setSessionRuntimeCli("s-b", "claude");

    setSessionCliBinding("s-a", "claude", { sessionId: "vendor-a", cwd: "/repo/a", state: "active" });
    expect(getSessionCliBinding("s-b", "claude")).toBeNull();
    expect(getSession("s-b")?.session.cliSession).toBeNull();

    state.behavior = { ok: true, sessionId: "vendor-b", text: "b" };
    const result = await run({ ...cliRequest("s-b", "claude", "/repo/b"), workspaceId: wsB.id });
    expect(result.ok).toBe(true);
    expect(state.runs[0]?.resumeSessionId).toBeUndefined();
    expect(getSessionCliBinding("s-a", "claude")?.sessionId).toBe("vendor-a");
    expect(listSessionCliBindings("s-a")).toEqual({
      claude: { sessionId: "vendor-a", runtime: "claude", cwd: "/repo/a", state: "active" },
    });
  });
});

describe("附加风险用例：脏 JSON / cliSession 语义", () => {
  it("脏 JSON 不崩，且缺 state 的槽按 stale 拒绝续聊（不静默新开）", async () => {
    const db = openDb();
    createSession(null, "s-dirty");
    setSessionRuntimeCli("s-dirty", "claude");
    // 先触发补列（真实库由启动流程补），再写入脏数据
    expect(listSessionCliBindings("s-dirty")).toEqual({});
    const write = (json: string | null) =>
      db.prepare("UPDATE chat_sessions SET cli_session_bindings = ? WHERE id = 's-dirty'").run(json);

    write("{not json");
    expect(() => getSession("s-dirty")).not.toThrow();
    expect(getSessionCliBinding("s-dirty", "claude")).toBeNull();
    // 脏列视为无绑定：允许正常新开一轮，不会被坏数据永久卡住
    state.behavior = { ok: true, sessionId: "vendor-fresh", text: "可以跑" };
    expect((await run(cliRequest("s-dirty", "claude", "/repo/a"))).ok).toBe(true);
    expect(state.runs[0]?.resumeSessionId).toBeUndefined();
    expect(getSessionCliBinding("s-dirty", "claude")?.sessionId).toBe("vendor-fresh");

    // 缺 state 的槽按 stale：起进程前拒绝，不把来路不明的 id 当成可续聊
    write(JSON.stringify({ claude: { sessionId: "vendor-unknown", cwd: "/repo/a" } }));
    expect(getSessionCliBinding("s-dirty", "claude")?.state).toBe("stale");
    const blocked = await run(cliRequest("s-dirty", "claude", "/repo/a"));
    expect(blocked.ok).toBe(false);
    expect(state.runs).toHaveLength(1);
    expect(blocked.error).toContain("不会自动新开会话");
  });

  // 已知缺陷（非本轮分槽改动引入，B1 起就存在）：同会话重发时，新一轮先
  // stopCliRun 掉旧一轮，旧一轮 await 结束后的 cliRuns.delete(sessionId)
  // 会把新一轮刚登记的停止入口一起删掉 → 之后取消/再次重发都停不下新进程。
  // 绑定写入本身安全：旧一轮被标 stoppedByUser，不会回写槽位。
  it("同会话重发后仍能取消新一轮（旧轮清理不能丢掉新一轮的停止入口）", async () => {
    openDb();
    createSession(null, "s-resend");
    state.behavior = { ok: true, hang: true };

    const first = run(cliRequest("s-resend", "claude", "/repo/a"));
    await waitForRun(1);
    const second = run(cliRequest("s-resend", "claude", "/repo/a", "第二轮"));
    await waitForRun(2);

    // 关键顺序：先让旧轮在新轮启动后完成清理，再取消——旧实现会把新轮的停止入口删掉
    await first;
    expect(stopCliRun("s-resend")).toBe(true);
    await second;
    expect(state.stopCalls).toBe(2);
    // 两轮都收完之后入口已经摘掉，不会留下悬空停止函数
    expect(stopCliRun("s-resend")).toBe(false);
  });

  it("session.cliSession 跟随当前底座那一槽，未选底座时为 null", () => {
    openDb();
    createSession(null, "s-follow");
    setSessionCliBinding("s-follow", "claude", { sessionId: "vendor-claude", cwd: "/repo/a", state: "active" });
    setSessionCliBinding("s-follow", "codex", { sessionId: "thread-codex", cwd: "/repo/a", state: "active" });

    expect(getSession("s-follow")?.session.cliSession).toBeNull();
    setSessionRuntimeCli("s-follow", "claude");
    expect(getSession("s-follow")?.session.cliSession?.sessionId).toBe("vendor-claude");
    setSessionRuntimeCli("s-follow", "codex");
    expect(getSession("s-follow")?.session.cliSession?.sessionId).toBe("thread-codex");
    // 非续聊底座：即使有别的槽也不冒充当前底座的绑定
    setSessionRuntimeCli("s-follow", "cursor");
    expect(getSession("s-follow")?.session.cliSession).toBeNull();
    setSessionRuntimeCli("s-follow", null);
    expect(getSession("s-follow")?.session.cliSession).toBeNull();
  });
});

describe("真实 cli-runtime（importActual）：参数配方与跨分片会话 ID", () => {
  it("claude/codex 的 resume 参数与已核对的 CLI 帮助一致；跨 data 分片仍能取到 id 且只回调一次", async () => {
    const real = await vi.importActual<typeof import("./cli-runtime")>("./cli-runtime");
    const { chmodSync, writeFileSync } = await import("node:fs");
    const scriptDir = mkdtempSync(join(tmpdir(), "zen-b4-spawn-"));

    const echo = join(scriptDir, "echo.mjs");
    writeFileSync(
      echo,
      "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
    );
    chmodSync(echo, 0o755);

    const argsOf = async (id: "claude" | "codex", resume?: string) => {
      const chunks: string[] = [];
      await real.startCliRun({
        id,
        path: echo,
        prompt: "hi",
        cwd: scriptDir,
        ...(resume ? { resumeSessionId: resume } : {}),
        onDelta: (text) => chunks.push(text),
      }).done;
      return JSON.parse(chunks.join(""));
    };
    expect(await argsOf("claude", "sid-1")).toEqual([
      "-p", "hi", "--resume", "sid-1", "--output-format", "stream-json", "--verbose",
    ]);
    expect(await argsOf("codex", "tid-1")).toEqual(["exec", "resume", "--json", "tid-1", "hi"]);

    // 跨分片：一行 JSON 拆成两次写入；system/init 与 result 同 id 只回调一次
    const split = join(scriptDir, "split.mjs");
    writeFileSync(
      split,
      [
        "#!/usr/bin/env node",
        "process.stdout.write('{\"type\":\"system\",\"subtype\":\"init\",');",
        "setTimeout(() => {",
        "  process.stdout.write('\"session_id\":\"sid-split\"}\\n');",
        "  process.stdout.write(JSON.stringify({ type: 'result', session_id: 'sid-split' }) + '\\n');",
        "}, 30);",
      ].join("\n"),
    );
    chmodSync(split, 0o755);

    const ids: string[] = [];
    const result = await real.startCliRun({
      id: "claude",
      path: split,
      prompt: "hi",
      cwd: scriptDir,
      onDelta: () => undefined,
      onSession: (id) => ids.push(id),
    }).done;
    expect(result.ok).toBe(true);
    expect(ids).toEqual(["sid-split"]);
  });
});
