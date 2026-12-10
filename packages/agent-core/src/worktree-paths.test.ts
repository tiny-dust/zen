import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { buildToolSet } from "./agent-tools";
import type { AgentSessionConfig } from "./agent-config";
import { evaluateApproval } from "./agent-approval";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "zen-handoff-paths-")); roots.push(root);
  const source = join(root, "original"); const checkout = join(root, "worktree");
  for (const dir of [source, checkout]) { mkdirSync(join(dir, "console"), { recursive: true }); writeFileSync(join(dir, "console", "a.txt"), "before\n"); }
  const config: AgentSessionConfig = {
    sessionId: "handoff", workspaceRoot: checkout, sourceWorkspaceRoot: source,
    protocol: "openai-chat", model: "fixture", apiKey: "fixture", baseUrl: "http://localhost:1", permissionMode: "full", emit: () => undefined,
  };
  const hooks = { waitForUserAnswer: async () => "", emitAskEvent: () => undefined, emitAskResolved: () => undefined };
  return { source, checkout, config, tools: () => buildToolSet(checkout, config.emit, config.sessionId, config, hooks) };
}
const options = { toolCallId: "fixture", messages: [], context: undefined };

it("routes historical absolute file paths to the relocated checkout, including approved mutation scopes", async () => {
  const f = fixture();
  const prepare = vi.fn(async (paths?: string[]) => ({ token: "scoped", paths }));
  f.config.mutationBridge = { begin: vi.fn(), finish: vi.fn(), prepare };
  const tools = f.tools();
  await tools.writeFile?.execute?.({ path: join(f.source, "console", "a.txt"), content: "private\n" }, options);
  expect(readFileSync(join(f.source, "console", "a.txt"), "utf8")).toBe("before\n");
  expect(readFileSync(join(f.checkout, "console", "a.txt"), "utf8")).toBe("private\n");
  expect(prepare).toHaveBeenCalledWith([join(f.checkout, "console", "a.txt")], "file", undefined);
  expect(await tools.readFile?.execute?.({ path: join(f.source, "console", "a.txt") }, options)).toBe("private\n");
  expect(await tools.listDir?.execute?.({ path: join(f.source, "console") }, options)).toContain("a.txt");
});

it("maps an old cwd but blocks an explicit shell write back to the old directory", async () => {
  const f = fixture(); const track = vi.fn();
  f.config.servicesBridge = { track, settle: async () => undefined };
  const tools = f.tools();
  expect(await tools.runTerminal?.execute?.({ cwd: join(f.source, "console"), command: "echo handoff-ok" }, options)).toMatchObject({ ok: true });
  expect(track).toHaveBeenCalledWith(expect.objectContaining({ cwd: join(f.checkout, "console") }));
  await expect(tools.runTerminal?.execute?.({ command: `echo bad > "${join(f.source, "console", "a.txt")}"` }, options)).rejects.toThrow("工作树");
  expect(readFileSync(join(f.source, "console", "a.txt"), "utf8")).toBe("before\n");
});

it("evaluates smart permissions at the mapped checkout without approving unrelated external paths", () => {
  const f = fixture();
  const options = { remembered: false, workspaceRoot: f.checkout, sourceWorkspaceRoot: f.source };
  expect(evaluateApproval("writeFile", "smart", { ...options, path: join(f.source, "console", "a.txt") })).toBe("allow");
  expect(evaluateApproval("writeFile", "smart", { ...options, path: join(f.source, "..", "outside.txt") })).toBe("confirm");
});
