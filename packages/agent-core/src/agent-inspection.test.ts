import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildToolSet } from "./agent-tools";
import type { AgentSessionConfig } from "./agent-config";

const fixtures: string[] = [];
afterEach(() => { for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("terminal inspection bypasses repository mutation baseline", () => {
  it("runs a version probe even when a large backup prevents mutation preparation", async () => {
    const root = mkdtempSync(join(tmpdir(), "zen-inspection-")); fixtures.push(root);
    const prepare = vi.fn(async () => { throw new Error("文件超过 64 MiB，无法安全建立隔离基线"); });
    const config: AgentSessionConfig = {
      sessionId: "inspect", workspaceRoot: root, protocol: "openai-chat", model: "fixture", apiKey: "fixture", baseUrl: "http://localhost:1", permissionMode: "full", emit: () => undefined,
      mutationBridge: { begin: vi.fn(), finish: vi.fn(), prepare, resolvePath: async (path) => path },
    };
    const tools = buildToolSet(root, config.emit, config.sessionId, config, { waitForUserAnswer: async () => "", emitAskEvent: () => undefined, emitAskResolved: () => undefined });
    const execute = tools.runTerminal?.execute;
    if (!execute) throw new Error("Missing terminal tool");
    const result = await execute({ command: "echo inspection-ok" }, { toolCallId: "probe", messages: [], context: undefined });
    expect(result).toMatchObject({ ok: true, output: expect.stringContaining("inspection-ok") });
    expect(prepare).not.toHaveBeenCalled();
  });

  it("keeps tests and script commands behind mutation preparation", async () => {
    const root = mkdtempSync(join(tmpdir(), "zen-inspection-")); fixtures.push(root);
    const prepare = vi.fn(async () => { throw new Error("fixture mutation protection"); });
    const config: AgentSessionConfig = { sessionId: "inspect", workspaceRoot: root, protocol: "openai-chat", model: "fixture", apiKey: "fixture", baseUrl: "http://localhost:1", permissionMode: "full", emit: () => undefined, mutationBridge: { begin: vi.fn(), finish: vi.fn(), prepare } };
    const tools = buildToolSet(root, config.emit, config.sessionId, config, { waitForUserAnswer: async () => "", emitAskEvent: () => undefined, emitAskResolved: () => undefined });
    const execute = tools.runTerminal?.execute;
    if (!execute) throw new Error("Missing terminal tool");
    await expect(execute({ command: "npm test --" }, { toolCallId: "test", messages: [], context: undefined })).rejects.toThrow("fixture mutation protection");
    expect(prepare).toHaveBeenCalledOnce();
  });

  it("passes approved external scope and coordinates only that file", async () => {
    const root = mkdtempSync(join(tmpdir(), "zen-workspace-"));
    const external = mkdtempSync(join(tmpdir(), "zen-approved-skill-"));
    fixtures.push(root, external);
    const path = join(external, "SKILL.md");
    const prepare = vi.fn(async () => ({ token: "approved-external", paths: [path] }));
    const finish = vi.fn(async () => undefined);
    const config: AgentSessionConfig = { sessionId: "inspect", workspaceRoot: root, protocol: "openai-chat", model: "fixture", apiKey: "fixture", baseUrl: "http://localhost:1", permissionMode: "full", emit: () => undefined, mutationBridge: { begin: vi.fn(), finish, prepare } };
    const tools = buildToolSet(root, config.emit, config.sessionId, config, { waitForUserAnswer: async () => "", emitAskEvent: () => undefined, emitAskResolved: () => undefined });
    const execute = tools.writeFile?.execute;
    if (!execute) throw new Error("Missing write tool");
    await execute({ path, content: "# Approved skill\n" }, { toolCallId: "write", messages: [], context: undefined });
    expect(prepare).toHaveBeenCalledWith([path], "file", { authorizedExternal: true });
    expect(finish).toHaveBeenCalledWith("approved-external", true);
    expect(readFileSync(path, "utf8")).toBe("# Approved skill\n");
    expect(existsSync(join(root, "SKILL.md"))).toBe(false);
  });

  it("keeps readonly commands in the session's existing private checkout", async () => {
    const root = mkdtempSync(join(tmpdir(), "zen-source-"));
    const checkout = mkdtempSync(join(tmpdir(), "zen-private-")); fixtures.push(root, checkout);
    const prepare = vi.fn(async () => { throw new Error("should not snapshot a probe"); });
    const track = vi.fn();
    const config: AgentSessionConfig = { sessionId: "inspect", workspaceRoot: root, protocol: "openai-chat", model: "fixture", apiKey: "fixture", baseUrl: "http://localhost:1", permissionMode: "full", emit: () => undefined, mutationBridge: { begin: vi.fn(), finish: vi.fn(), prepare, resolvePath: async () => checkout }, servicesBridge: { track, settle: async () => undefined } };
    const tools = buildToolSet(root, config.emit, config.sessionId, config, { waitForUserAnswer: async () => "", emitAskEvent: () => undefined, emitAskResolved: () => undefined });
    const execute = tools.runTerminal?.execute;
    if (!execute) throw new Error("Missing terminal tool");
    const result = await execute({ command: "echo inspection-ok" }, { toolCallId: "probe", messages: [], context: undefined });
    expect(result).toMatchObject({ ok: true, output: expect.stringContaining("inspection-ok") });
    expect(track).toHaveBeenCalledWith(expect.objectContaining({ cwd: checkout }));
    expect(prepare).not.toHaveBeenCalled();
  });
});
