import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { asSchema } from "ai";
import type { CuaAgentBridge, CuaAppState } from "@vela/shared";
import { createCuaTools } from "./cua-tools";
import type { AgentSessionConfig } from "./agent-config";

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture(planReadOnly = false) {
  const state: CuaAppState = { ok: true, app: { id: "app.demo", name: "Demo" }, snapshotId: "fresh-2", text: "0 button Save", capabilities: { semantic: true, background: true } };
  const bridge: CuaAgentBridge = {
    status: async () => ({ supported: true }), screenSize: async () => ({ ok: true, width: 800, height: 600 }),
    screenshot: async () => state, mouseMove: async () => ({ ok: true }), mouseClick: async () => ({ ok: true }),
    keyboardType: async () => ({ ok: true }), keyboardKey: async () => ({ ok: true }),
    listApps: vi.fn(async () => ({ ok: true, apps: [state.app!] })), selectApp: vi.fn(async () => state),
    observe: vi.fn(async () => state), act: vi.fn(async () => state), stop: vi.fn(async () => ({ ok: true })),
  };
  const dir = mkdtempSync(join(tmpdir(), "vela-cua-tools-")); directories.push(dir);
  const config: AgentSessionConfig = { sessionId: "s1", workspaceRoot: dir, protocol: "anthropic-messages", baseUrl: "http://127.0.0.1:9", apiKey: "fixture", model: "fixture", permissionMode: "full", emit: () => {}, planReadOnly, cuaBridge: bridge };
  return { state, bridge, config, dir, tools: createCuaTools(dir, config) };
}
async function execute(tool: unknown, input = {}) {
  const value = tool as { execute: (input: unknown, options: unknown) => Promise<unknown> };
  return value.execute(input, { toolCallId: "tc", messages: [] });
}

it("routes selected-app operations through the scoped bridge and returns fresh post-action state", async () => {
  const { tools, bridge, state } = fixture();
  expect(await execute(tools.cuaApps)).toMatchObject({ ok: true, apps: [{ id: "app.demo" }] });
  expect(await execute(tools.cuaSelectApp, { appId: "app.demo" })).toBe(state);
  expect(bridge.selectApp).toHaveBeenCalledWith("app.demo");
  expect(await execute(tools.cuaObserve)).toBe(state);
  const action = { type: "click", snapshotId: "fresh-1", elementId: 0 };
  expect(await execute(tools.cuaAct, action)).toBe(state);
  expect(bridge.act).toHaveBeenCalledWith(action);
  expect(await execute(tools.cuaStop)).toEqual({ ok: true });
});

it("never launches or acts on an app from a read-only plan", async () => {
  const { tools, bridge } = fixture(true);
  await expect(execute(tools.cuaSelectApp, { appId: "app.demo" })).resolves.toMatchObject({ ok: false });
  await expect(execute(tools.cuaAct, { type: "key", snapshotId: "s", key: "enter" })).resolves.toMatchObject({ ok: false });
  expect(bridge.selectApp).not.toHaveBeenCalled(); expect(bridge.act).not.toHaveBeenCalled();
  await expect(execute(tools.cuaObserve)).resolves.toMatchObject({ ok: true });
});

it("accepts at most 16000 text characters in both app actions and legacy keyboard input", async () => {
  const { tools } = fixture();
  const maximum = "中".repeat(16000);
  for (const [tool, input] of [
    [tools.cuaAct, { type: "type", snapshotId: "fresh-1", elementId: 0 }],
    [tools.cuaKeyboardType, {}],
  ] as const) {
    const validate = asSchema(tool?.inputSchema).validate;
    expect(await validate?.({ ...input, text: maximum })).toMatchObject({ success: true });
    expect(await validate?.({ ...input, text: maximum + "文" })).toMatchObject({ success: false });
  }
});

it("attaches target-window screenshot bytes and accessibility state to the model without putting bytes into UI results", async () => {
  const { tools, state, dir } = fixture();
  state.path = join(dir, "window.png"); state.width = 800; state.height = 600;
  writeFileSync(state.path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1]));
  const output = await execute(tools.cuaObserve);
  expect(output).toBe(state); expect(JSON.stringify(output)).not.toContain("iVBOR");
  const convert = tools.cuaObserve?.toModelOutput;
  expect(convert).toBeTypeOf("function");
  const model = await convert?.({ toolCallId: "tc", input: {}, output } as never);
  expect(model).toMatchObject({ type: "content", value: [{ type: "text", text: expect.stringContaining("Save") }, { type: "file", mediaType: "image/png", data: { type: "data", data: "iVBORw0KGgoAAQ==" } }] });
});

it("keeps the accessibility result and explicit capture error when screen recording is unavailable", async () => {
  const { state, tools } = fixture();
  state.screenshotError = "Screen Recording permission is missing";
  const convert = tools.cuaObserve?.toModelOutput;
  const mapped = await convert?.({ toolCallId: "tc", input: {}, output: state } as never);
  expect(mapped).toMatchObject({ type: "text", value: expect.stringContaining("Screen Recording permission is missing") });
  expect(mapped).toMatchObject({ value: expect.stringContaining("0 button Save") });
});
