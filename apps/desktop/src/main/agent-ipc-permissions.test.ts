import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AGENT_SETTINGS } from "@vela/shared";

const state = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(), mode: "smart" }));
vi.mock("electron", () => ({ BrowserWindow: {}, ipcMain: { handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => state.handlers.set(name, handler) } }));
vi.mock("@vela/skills", () => ({ listSkillFiles: vi.fn(), listSkills: vi.fn(), readSkillFile: vi.fn(), readSkillPanel: vi.fn() }));
vi.mock("./cli-runtime", () => ({ detectCliRuntimes: vi.fn() }));
vi.mock("./dialog-safe", () => ({ showOpenDialogSafe: vi.fn() }));
vi.mock("./i18n", () => ({ currentLocale: vi.fn() }));
vi.mock("./lark/ipc", () => ({ syncLarkGatewayWithSettings: vi.fn() }));
vi.mock("./prompt-presets", () => ({ localizedPromptPresets: vi.fn() }));
vi.mock("./sandbox", () => ({ rebuildSandbox: vi.fn() }));
vi.mock("./websearch-auth-store", () => ({ getWebSearchStatus: vi.fn(), saveWebSearchApiKey: vi.fn(), WEB_SEARCH_API_PROVIDERS: [] }));
vi.mock("./zen-dir", () => ({
  loadAgentSettings: vi.fn(async () => ({ ...DEFAULT_AGENT_SETTINGS, permissionMode: state.mode })),
  saveAgentSettings: vi.fn(async (partial) => { if (partial.permissionMode) state.mode = partial.permissionMode; return { ...DEFAULT_AGENT_SETTINGS, permissionMode: state.mode }; }),
  zenSandboxRoot: vi.fn(),
}));

import { registerAgentIpc } from "./agent-ipc";
import { saveAgentSettings } from "./zen-dir";

beforeEach(() => { state.mode = "smart"; state.handlers.clear(); vi.clearAllMocks(); });

function setMode(mode: string) {
  const handler = state.handlers.get("agent:set-settings");
  if (!handler) throw new Error("settings handler missing");
  return handler({}, { permissionMode: mode });
}

describe("settings permission application", () => {
  it("acknowledges only after active workers receive the persisted policy", async () => {
    let finish: () => void = () => undefined;
    const applied = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const broadcast = vi.fn();
    registerAgentIpc(broadcast, applied);
    const saving = setMode("full");
    await vi.waitFor(() => expect(applied).toHaveBeenCalledWith("full"));
    expect(broadcast).not.toHaveBeenCalled();
    finish();
    await saving;
    expect(broadcast).toHaveBeenCalledWith("agent:settings-changed", expect.objectContaining({ permissionMode: "full" }));
  });

  it("rejects invalid permission values rather than showing a policy workers cannot enforce", async () => {
    registerAgentIpc(vi.fn(), vi.fn());
    await expect(setMode("admin")).rejects.toThrow();
    expect(saveAgentSettings).not.toHaveBeenCalled();
  });

  it("serializes competing settings writes and does not claim success after failed propagation", async () => {
    const broadcast = vi.fn();
    const apply = vi.fn().mockRejectedValueOnce(new Error("worker unavailable")).mockResolvedValue(undefined);
    registerAgentIpc(broadcast, apply);
    const full = setMode("full");
    const smart = setMode("smart");
    await expect(full).rejects.toThrow("worker unavailable");
    await smart;
    expect(apply.mock.calls.map(([mode]) => mode)).toEqual(["full", "smart"]);
    expect(broadcast.mock.calls.map(([, settings]) => settings.permissionMode)).toEqual(["full", "smart"]);
  });
});
