import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { expect, it, vi, afterEach } from "vitest";
import { bridgeServer } from "../../../../../integrations/deepseek-super-agent/bridge.ts";
import { fixture } from "../../../../../integrations/deepseek-super-agent/fixture.mjs";

const fetch = vi.hoisted(() => vi.fn());
vi.mock("../git-exec", () => ({ git: async () => "https://github.com/org/project.git" }));
vi.mock("../http-fetch", () => ({ httpFetch: fetch }));
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));
afterEach(() => vi.unstubAllEnvs());

it("uses the Source wire protocol from preflight to review, follow-up and confirmed completion", async () => {
  const token = "test-fixture-key".repeat(3);
  vi.stubEnv("VELA_SUPER_AGENT_URL", "https://bridge.invalid");
  vi.stubEnv("VELA_SUPER_AGENT_REPOSITORY", "org/project");
  vi.stubEnv("VELA_SUPER_AGENT_TOKEN", token);
  const { getSuperAgentConnection, runSuperAgent, followupSuperAgent } = await import("./index");
  const { bridge, triggers, admit, runtime } = fixture();
  const server = bridgeServer(bridge.dispatch, createHash("sha256").update(token).digest("hex"));
  let ticket;
  const receive = runtime.receive;
  runtime.receive = (trigger) => {
    receive(trigger);
    if (!ticket) {
      ticket = admit();
      ticket.attention = { question: "Which branch?" };
    } else {
      delete ticket.attention;
      ticket.assignments = [{ report: { state: "ready", summary: "Verified" } }];
      ticket.ended = { outcome: "completed" };
    }
  };
  // Invoke node:http's request listener in memory. Neither endpoint opens a socket.
  fetch.mockImplementation((url, init) => new Promise((finish) => {
    const headers = Object.fromEntries(new Headers(init.headers));
    const req = Object.assign(Readable.from(init.body ? [Buffer.from(init.body)] : []), {
      headers, method: init.method, url: url.pathname,
    });
    const res = { statusCode: 200, setHeader() {}, end: body => finish(new Response(body, { status: res.statusCode })) };
    server.emit("request", req, res);
  }));
  const workspaceRoot = resolve(".");
  const { connectionId } = await getSuperAgentConnection(workspaceRoot);
  const run = {
    runId: "abc", workspaceRoot, connectionId, prompt: "Check login", signal: new AbortController().signal,
    approved: true, permissionMode: "full",
  };
  await expect(runSuperAgent(run)).rejects.toMatchObject({ ticketId: "ticket-1", message: expect.stringContaining("Which branch?") });
  await expect(followupSuperAgent({ ...run, prompt: "main", ticketId: "ticket-1", messageId: "abc-2" })).resolves.toContain("Verified");
  expect(triggers.size).toBe(2);
  expect(new Set([...triggers.values()].map(t => t.channel.thread)).size).toBe(1);
});
