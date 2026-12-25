import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRunRequest } from "@vela/shared";
import { beginAgentPreparation } from "./agent-preparation";
import type { RunAgentOptions } from "./agent-runner";

const mock = vi.hoisted(() => ({
  fetch: vi.fn(), git: vi.fn(), settings: vi.fn(), session: vi.fn(), workspace: vi.fn(),
  append: vi.fn(), title: vi.fn(), save: vi.fn(), load: vi.fn(),
}));
vi.mock("./http-fetch", () => ({ httpFetch: mock.fetch }));
vi.mock("./git-exec", () => ({ git: mock.git }));
vi.mock("./zen-dir", () => ({ loadAgentSettings: mock.settings }));
vi.mock("./workspace-db", () => ({
  appendMessage: mock.append, ensureSessionTitle: mock.title, getSession: mock.session, getWorkspace: mock.workspace,
}));
vi.mock("./framework-state", () => ({
  frameworkStateStore: (_sessionId: string, _scope: string[], current: () => boolean) => ({
    loadFrameworkState: mock.load,
    saveFrameworkState: (state: string) => {
      if (!current()) throw new Error("stale");
      return mock.save(state);
    },
  }),
}));

const root = resolve(".");
const sessionId = "session-one";
const body = "Check login";
const request: AgentRunRequest = {
  framework: "deepseek-superagent", workspaceRoot: "untrusted-path", workspaceId: "project", sessionId,
  userMessage: "expanded private instructions", display: { id: "user-1", content: body, meta: { private: true } },
  history: [{ role: "user", content: "private history" }],
};
const health = { ready: true, binding: "b".repeat(64), account: "bot", repository: "org/project", protocol: "vela-source/1" };
let remote: typeof import("./framework-remote");
let persisted: string | undefined;
const confirm = vi.fn();
const send = vi.fn();
const options = (): RunAgentOptions => ({ sessions: new Map(), send, confirmRemote: confirm });
const saved = () => JSON.parse(persisted!);
const writes = () => mock.fetch.mock.calls.filter(([, init]) => init.method === "PUT");
const callsToStop = () => mock.fetch.mock.calls.filter(([url]) => url.pathname.endsWith("/stop"));
let state = "completed";
let question = "PR #1";

async function start(changes: Partial<AgentRunRequest> = {}, opts = options()) {
  const lease = beginAgentPreparation(sessionId);
  try { return await remote.runRemoteRequest({ ...request, ...changes }, opts, lease); }
  finally { lease.endPreparation(); }
}

function respond(url: URL) {
  if (url.pathname.endsWith("/state")) return Response.json(health);
  const id = url.pathname.split("/")[4];
  return Response.json({ state, text: question, id, sequence: 1, ticketId: "ticket-1" });
}

beforeAll(async () => {
  vi.stubEnv("VELA_SUPER_AGENT_URL", "https://bridge.invalid");
  vi.stubEnv("VELA_SUPER_AGENT_REPOSITORY", health.repository);
  vi.stubEnv("VELA_SUPER_AGENT_TOKEN", "test-token".repeat(4));
  remote = await import("./framework-remote");
});
afterAll(() => vi.unstubAllEnvs());

beforeEach(() => {
  vi.resetAllMocks();
  persisted = undefined;
  state = "completed";
  question = "PR #1";
  mock.settings.mockResolvedValue({ permissionMode: "full" });
  mock.session.mockReturnValue({ session: { workspaceId: "project", mode: "interactive" } });
  mock.workspace.mockReturnValue({ path: root });
  mock.git.mockResolvedValue("https://github.com/org/project.git");
  mock.load.mockImplementation(async () => persisted);
  mock.save.mockImplementation(async (value: string) => { persisted = value; });
  mock.fetch.mockImplementation(async (url: URL) => respond(url));
  confirm.mockResolvedValue(true);
});

describe("remote desktop dispatch", () => {
  it.each<Partial<AgentRunRequest>>([
    { background: true }, { taskScope: { tools: [], paths: [] } }, { approvePlan: true }, { runtimeCli: "codex" },
    { attachments: [{ path: "private", name: "private" }] }, { framework: "vela" }, { workspaceId: "wrong" },
    { display: { content: "looks safe\0hidden" } },
  ])("blocks an incompatible request before contact %#", async (changes) => {
    expect(await start(changes)).toMatchObject({ ok: false, code: "remote_not_sent" });
    expect(mock.fetch).not.toHaveBeenCalled();
    expect(mock.append).not.toHaveBeenCalled();
  });

  it("rejects non-interactive approvals, missing owners, plan mode and active local calls", async () => {
    const blocked = { ok: false, code: "remote_not_sent" };
    expect(await start({}, { ...options(), confirmRemote: undefined })).toMatchObject(blocked);
    mock.session.mockReturnValueOnce(undefined);
    expect(await start()).toMatchObject(blocked);
    mock.session.mockReturnValueOnce({ session: { workspaceId: "project", mode: "plan" } });
    expect(await start()).toMatchObject(blocked);
    mock.settings.mockResolvedValueOnce({ permissionMode: "default" });
    expect(await start()).toMatchObject(blocked);
    const sessions = new Map([[sessionId, { getRunState: () => ({ runActive: true }) }]]) as RunAgentOptions["sessions"];
    expect(await start({}, { ...options(), sessions })).toMatchObject(blocked);
    expect(mock.fetch).not.toHaveBeenCalled();
  });

  it("a declined prompt neither creates a binding nor persists a user turn", async () => {
    confirm.mockResolvedValue(false);
    expect(await start()).toMatchObject({ ok: false, code: "remote_not_sent" });
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("org/project"));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Check login"));
    expect(JSON.stringify(confirm.mock.calls)).not.toContain("private");
    expect(mock.append).not.toHaveBeenCalled();
    expect(mock.save).not.toHaveBeenCalled();
    expect(writes()).toHaveLength(0);
  });

  it.each(["workspace", "permission", "mode"])("rechecks %s after confirmation", async (change) => {
    confirm.mockImplementation(async () => {
      if (change === "workspace") mock.workspace.mockReturnValue({ path: resolve("other") });
      if (change === "permission") mock.settings.mockResolvedValue({ permissionMode: "smart" });
      if (change === "mode") mock.session.mockReturnValue({ session: { workspaceId: "project", mode: "plan" } });
      return true;
    });
    expect(await start()).toMatchObject({ code: "remote_not_sent" });
    expect(writes()).toHaveLength(0);
    expect(mock.append).not.toHaveBeenCalled();
  });

  it("pins the target after the dialog and before persisting the turn", async () => {
    confirm.mockImplementation(async () => {
      mock.fetch.mockResolvedValueOnce(Response.json({ ...health, binding: "d".repeat(64) }));
      return true;
    });
    expect(await start()).toMatchObject({ code: "remote_not_sent" });
    expect(writes()).toHaveLength(0);
    expect(mock.save).not.toHaveBeenCalled();
  });

  it("cancels the final identity check without creating or stopping a remote task", async () => {
    confirm.mockImplementation(async () => {
      mock.fetch.mockImplementationOnce((_url: URL, init: RequestInit) => new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("cancelled")));
      }));
      return true;
    });
    const running = start();
    await vi.waitFor(() => expect(mock.fetch).toHaveBeenCalledTimes(2));
    await expect(remote.cancelRemoteRun(sessionId)).resolves.toMatchObject({ code: "remote_not_sent" });
    await expect(running).resolves.toMatchObject({ code: "remote_not_sent" });
    expect(writes()).toHaveLength(0);
    expect(callsToStop()).toHaveLength(0);
    expect(mock.save).not.toHaveBeenCalled();
  });

  it("persists intent before delivery, uses only visible text, rejects the same message twice", async () => {
    expect(await start()).toEqual({ ok: true });
    expect(writes()).toHaveLength(1);
    expect(JSON.parse(writes()[0]![1].body)).toEqual({ prompt: body });
    expect(mock.git.mock.calls.every(([cwd]) => cwd === root)).toBe(true);
    expect(JSON.parse(mock.save.mock.calls[0]![0]).pending).toBe(true);
    expect(mock.save.mock.invocationCallOrder[0]).toBeLessThan(mock.fetch.mock.invocationCallOrder.at(-1)!);
    expect(saved()).toMatchObject({ pending: false, ticketId: "ticket-1" });
    expect(await start()).toMatchObject({ code: "remote_not_sent" });
    expect(writes()).toHaveLength(1);
    expect(mock.append).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.filter(([e]) => e.type === "done")).toHaveLength(1);
  });

  it.each(["waiting", "review"])("continues %s in the original source thread after a new confirmation", async (next) => {
    state = next;
    question = "Which branch?";
    expect(await start()).toEqual({ ok: true });
    const old = saved();
    expect(old).toMatchObject({ pending: true, ticketId: "ticket-1" });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "delta", text: expect.stringContaining(question) }));
    confirm.mockImplementationOnce(async () => { state = "completed"; return true; });
    expect(await start({ display: { id: "user-2", content: "main" } })).toEqual({ ok: true });
    expect(confirm.mock.calls.at(-1)?.[0]).toContain("补充到工单 ticket-1");
    const [[initial], [message, init]] = writes() as [[URL], [URL, { body: string }]];
    expect(message.pathname).toContain(initial.pathname + "/messages/");
    expect(JSON.parse(init.body)).toEqual({ prompt: "main", ticketId: "ticket-1" });
    expect(saved()).toMatchObject({ runId: old.runId, pending: false });
  });

  it("never resubmits an unknown outcome, then queries and stops only its saved handle", async () => {
    mock.fetch.mockImplementation(async (url: URL, init: RequestInit) => {
      if (init.method === "PUT") throw new Error("disconnected");
      return respond(url);
    });
    expect(await start()).toMatchObject({ ok: false });
    expect(saved().pending).toBe(true);
    state = "running";
    expect(await start({ display: { id: "user-2", content: "new request" } })).toMatchObject({ code: "remote_not_sent" });
    expect(writes()).toHaveLength(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect((await remote.inspectRemoteRun(sessionId)).state).toBe("running");
    state = "stopped";
    expect((await remote.inspectRemoteRun(sessionId, true)).state).toBe("stopped");
    expect(callsToStop()[0]![0].pathname).toBe(writes()[0]![0].pathname + "/stop");
    expect(saved().pending).toBe(false);
  });

  it("keeps a service rejection distinct from a declined local approval", async () => {
    state = "rejected";
    const outcome = await start();
    expect(outcome).toMatchObject({ ok: false });
    expect(outcome.code).toBeUndefined();
    expect(saved().pending).toBe(false);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "done", reason: "error" }));
  });

  it.each([true, false])("cancels an active run and records whether its stop was acknowledged (%s)", async (confirmed) => {
    mock.fetch.mockImplementation((url: URL, init: RequestInit) => {
      if (init.method === "PUT") return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("abort"))));
      if (init.method === "POST" && !confirmed) throw new Error("stop unavailable");
      state = "stopped";
      return Promise.resolve(respond(url));
    });
    const running = start();
    await vi.waitFor(() => expect(writes()).toHaveLength(1));
    expect(remote.isRemoteRunActive(sessionId)).toBe(true);
    await expect(remote.inspectRemoteRun(sessionId, true)).rejects.toThrow("停止按钮");
    expect((await remote.cancelRemoteRun(sessionId)).ok).toBe(confirmed);
    expect((await running).ok).toBe(confirmed);
    expect(remote.isRemoteRunActive(sessionId)).toBe(false);
    expect(saved().pending).toBe(!confirmed);
    expect(callsToStop()).toHaveLength(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "done", reason: confirmed ? "cancelled" : "error" }));
  });
});
