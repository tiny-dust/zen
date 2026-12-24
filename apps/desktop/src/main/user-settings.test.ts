import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  dir: "",
  nativeTheme: { themeSource: "system" },
  send: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { getPath: () => state.dir },
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: state.send } }] },
  nativeTheme: state.nativeTheme,
}));
vi.mock("./github-auth", () => ({}));
vi.mock("./secret", () => ({}));
vi.mock("./i18n", () => ({}));
vi.mock("./workspace-db", () => ({}));
vi.mock("./theme-image", () => ({ deleteThemeImages: vi.fn() }));
vi.mock("./global-shortcuts", () => ({ syncGlobalShortcuts: vi.fn() }));

import { initUserState, loadAppSettings, saveAppSettings } from "./user-ipc";
import * as storage from "./settings-storage";

describe("界面设置", () => {
  beforeEach(async () => {
    state.dir = await mkdtemp(join(tmpdir(), "vela-user-"));
    state.send.mockClear();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(state.dir, { recursive: true, force: true });
  });

  it("启动和编辑主题基底时同步原生明暗，保存失败不广播也不污染缓存", async () => {
    const light = { id: "studio", name: { zh: "工作室" }, base: "light" as const, seeds: {} };
    await writeFile(join(state.dir, "settings.json"), JSON.stringify({ theme: "custom:studio", customThemes: [light] }));
    await initUserState();
    expect(state.nativeTheme.themeSource).toBe("light");
    vi.spyOn(storage, "writeSettingsJson").mockRejectedValueOnce(new Error("disk full"));
    await expect(saveAppSettings({ theme: "ink" })).rejects.toThrow("disk full");
    expect(state.send).not.toHaveBeenCalled();
    expect((await loadAppSettings()).theme).toBe("custom:studio");
    expect(state.nativeTheme.themeSource).toBe("light");
    await saveAppSettings({ customThemes: [{ ...light, base: "dark" }] });
    expect(state.nativeTheme.themeSource).toBe("dark");
    expect(state.send).toHaveBeenCalledWith("settings:changed", expect.objectContaining({ theme: "custom:studio" }));
  });

  it("不同窗口的并发更新合并落盘，缓存与磁盘一致", async () => {
    await Promise.all([
      saveAppSettings({ theme: "cream" }),
      saveAppSettings({ themeStyle: "glass" }),
      saveAppSettings({ accentColor: "purple" }),
      saveAppSettings({ locale: "en-US" }),
    ]);
    const current = await loadAppSettings();
    expect(current).toMatchObject({ theme: "cream", themeStyle: "glass", accentColor: "purple", locale: "en-US" });
    expect(JSON.parse(await readFile(join(state.dir, "settings.json"), "utf8"))).toEqual(current);
  });
});
