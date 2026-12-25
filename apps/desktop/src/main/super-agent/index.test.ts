import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { git, httpFetch } = vi.hoisted(() => ({ git: vi.fn(), httpFetch: vi.fn() }));
vi.mock("../git-exec", () => ({ git }));
vi.mock("../http-fetch", () => ({ httpFetch }));

const workspaceRoot = resolve(".");
const credential = "test-only-token".repeat(3);
const health = { protocol: "vela-source/1", binding: "a".repeat(64), account: "bot", repository: "org/project", ready: true };
const runId = "attempt:1";
const id = createHash("sha256").update(runId).digest("hex");
const runUrl = "/vela/v1/runs/" + id;
const final = { id, sequence: 3, state: "completed", ticketId: "t-1", text: "PR #10" };

async function setup() {
  const connector = await import("./index");
  const connection = await connector.getSuperAgentConnection(workspaceRoot);
  expect(connection.available).toBe(true);
  const controller = new AbortController();
  return {
    connector, connection, controller,
    run: {
      workspaceRoot, approved: true, runId, prompt: "修复测试", permissionMode: "full" as const,
      connectionId: connection.connectionId!, signal: controller.signal,
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubEnv("VELA_SUPER_AGENT_URL", "https://bridge.invalid");
  vi.stubEnv("VELA_SUPER_AGENT_REPOSITORY", "Org/Project");
  vi.stubEnv("VELA_SUPER_AGENT_TOKEN", credential);
  git.mockResolvedValue("git@github.com:Org/Project.git\n");
  httpFetch.mockImplementation(async (url: URL) => Response.json(url.pathname.endsWith("/state") ? health : final));
});

afterEach(() => vi.unstubAllEnvs());

describe("Super-agent isolated desktop bridge", () => {
  it.each(["", "http://bridge.invalid", "https://user@bridge.invalid", "https://bridge.invalid/path"])(
    "rejects unconfigured or unsafe URLs without any network call: %s", async (url) => {
      vi.stubEnv("VELA_SUPER_AGENT_URL", url);
      const connector = await import("./index");
      expect((await connector.getSuperAgentConnection(workspaceRoot)).available).toBe(false);
      expect(httpFetch).not.toHaveBeenCalled();
    },
  );

  it.each(["https://github.com/org/wrong.git", "https://github.com.evil.example/org/project", "git@other:org/project"])(
    "fails closed for an unbound repository: %s", async (origin) => {
      git.mockResolvedValue(origin);
      const connector = await import("./index");
      expect((await connector.getSuperAgentConnection(workspaceRoot)).available).toBe(false);
      expect(httpFetch).not.toHaveBeenCalled();
    },
  );

  it("hides credentials, binds the account, and sends only approved plain text with a stable ID", async () => {
    git.mockResolvedValue("https://github.com/org/project.git");
    const { connector, run, connection } = await setup();
    expect(process.env.VELA_SUPER_AGENT_TOKEN).toBeUndefined();
    expect(JSON.stringify(connection)).not.toContain(credential);
    expect(connection.service).toContain("@bot");
    const onStatus = vi.fn();
    await expect(connector.runSuperAgent({ ...run, onStatus })).resolves.toContain("PR #10");
    expect(onStatus).toHaveBeenCalledWith(expect.stringContaining("工单 t-1"), expect.objectContaining({ ticketId: "t-1" }));
    expect(httpFetch.mock.calls.at(-1)?.[0].pathname).toBe(runUrl);
    expect(httpFetch.mock.calls.at(-1)?.[1]).toMatchObject({
      method: "PUT", redirect: "error", credentials: "omit",
      headers: { "x-vela-binding": health.binding, Authorization: "Bearer " + credential },
      body: JSON.stringify({ prompt: run.prompt }),
    });
  });

  it("prevents unauthorized work and consent reuse against a changed target", async () => {
    const { connector, run } = await setup();
    await expect(connector.runSuperAgent({ ...run, approved: false })).rejects.toThrow("确认");
    await expect(connector.runSuperAgent({ ...run, permissionMode: "smart" })).rejects.toThrow("权限");
    httpFetch.mockImplementation(async () => Response.json({ ...health, binding: "b".repeat(64) }));
    await expect(connector.runSuperAgent(run)).rejects.toThrow("身份");
    expect(httpFetch.mock.calls.every(([, options]) => options.method === "GET")).toBe(true);
  });

  it("keeps review separate from completion and targets follow-ups at the original ticket", async () => {
    const { connector, run } = await setup();
    httpFetch.mockResolvedValueOnce(Response.json(health)).mockResolvedValueOnce(Response.json({ ...final, state: "review" }));
    await expect(connector.runSuperAgent(run)).rejects.toMatchObject({ name: "SuperAgentWaitingError", ticketId: "t-1" });
    await connector.followupSuperAgent({ ...run, messageId: "message-2", ticketId: "t-1" });
    const [url, sent] = httpFetch.mock.calls.at(-1)!;
    expect(url.pathname).toMatch(new RegExp("^" + runUrl + "/messages/[a-f0-9]{64}$"));
    expect(JSON.parse(sent.body)).toEqual({ prompt: run.prompt, ticketId: "t-1" });
  });

  it.each(["received", "running", "rejected", "unknown", "completed"])("never replays a lost or misbound response (%s)", async (state) => {
    const { connector, run } = await setup();
    httpFetch.mockResolvedValueOnce(Response.json(health)).mockResolvedValueOnce(Response.json({ ...final, id: "other", state }));
    await expect(connector.runSuperAgent(run)).rejects.toMatchObject({ name: "SuperAgentUnconfirmedError" });
    expect(httpFetch.mock.calls.filter(([, opts]) => opts.method === "PUT")).toHaveLength(1);
  });

  it.each([true, false])("a cancelled transport requires an independent ticket stop response (%s)", async (confirmed) => {
    const { connector, run, controller } = await setup();
    httpFetch.mockImplementation(async (url: URL, opts: RequestInit) => {
      if (url.pathname.endsWith("/state")) return Response.json(health);
      if (opts.method === "PUT") { controller.abort(); throw new Error(credential); }
      if (confirmed) return Response.json({ ...final, state: "stopped" });
      throw new Error(credential);
    });
    await expect(connector.runSuperAgent(run)).rejects.toMatchObject({
      name: confirmed ? "AbortError" : "SuperAgentUnconfirmedError",
      message: expect.not.stringContaining(credential),
    });
    const [url, sent] = httpFetch.mock.calls.at(-1)!;
    expect(url.pathname).toBe(runUrl + "/stop");
    expect(sent.method).toBe("POST");
    expect(sent.signal.aborted).toBe(false);
  });

  it("reads and stops one existing run while the service is paused", async () => {
    const { connector, run } = await setup();
    httpFetch.mockImplementation(async (url: URL) => Response.json(url.pathname.endsWith("/state") ? { ...health, ready: false } : final));
    await expect(connector.runSuperAgent(run)).rejects.toThrow("未就绪");
    await expect(connector.getSuperAgentRun(run)).resolves.toMatchObject({ state: "completed" });
    await expect(connector.stopSuperAgent(run)).resolves.toMatchObject({ state: "completed" });
    expect(httpFetch.mock.calls.at(-1)?.[0].pathname).toBe(runUrl + "/stop");
  });
});
