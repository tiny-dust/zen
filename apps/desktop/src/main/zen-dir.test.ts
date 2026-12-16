import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const user = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (load) => ({
  ...await load<typeof import("node:os")>(),
  homedir: () => user.home,
}));
vi.mock("electron", () => ({ app: {} }));

import { acquireLarkBridgeLock, releaseLarkBridgeLock } from "./lark/bridge-lock";
import { defaultSwiftCacheRoot } from "./abilities/swift-tools";
import {
  ensureSessionCacheDir, initZenDir, loadAgentSettings, loadBrowserSettings, saveAgentSettings, saveBrowserSettings,
  zenConfigFile, zenSkillsRoot, zenWorktreesRoot,
} from "./zen-dir";

beforeEach(async () => {
  user.home = await mkdtemp(join(tmpdir(), "vela-settings-"));
  await initZenDir();
});
afterEach(async () => {
  await rm(user.home, { recursive: true, force: true });
});

describe("Vela 用户目录", () => {
  it("公共区会话并发加载时返回已建好的独立目录，拒绝路径型标识", async () => {
    const [a, b] = await Promise.all([ensureSessionCacheDir("s1"), ensureSessionCacheDir("s1")]);
    expect(a).toBe(join(user.home, ".vela", "cache", "sessions", "s1"));
    expect(b).toBe(a);
    expect((await stat(a)).isDirectory()).toBe(true);
    for (const id of ["", ".", "..", "../other", "..\\other", "C:other"]) {
      await expect(ensureSessionCacheDir(id)).rejects.toThrow("无效的会话标识");
    }
  });

  it("工具缓存、隔离工作树、技能和桥接锁使用同一个根", async () => {
    const dir = join(user.home, ".vela");
    expect(zenSkillsRoot()).toBe(join(dir, "skills"));
    expect(defaultSwiftCacheRoot()).toBe(join(dir, "cache"));
    expect(zenWorktreesRoot()).toBe(join(dir, "worktrees"));
    expect(acquireLarkBridgeLock().ok).toBe(true);
    try {
      expect((await stat(join(dir, "lark-bridge.lock"))).isFile()).toBe(true);
      await expect(stat(join(user.home, ".zen"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      releaseLarkBridgeLock();
    }
  });

  it.each(["{", "null", "[]"])("启动和保存保留异常配置 %s，手动修好后能继续保存", async (broken) => {
    await writeFile(zenConfigFile(), broken);
    await initZenDir();
    expect(await readFile(zenConfigFile(), "utf8")).toBe(broken);
    await expect(loadAgentSettings()).resolves.toMatchObject({ skillExtraPaths: [] });
    await expect(saveAgentSettings({ syncEnabled: true })).rejects.toThrow("config.json");
    await expect(saveBrowserSettings({ zoomPercent: 120 })).rejects.toThrow("config.json");
    expect(await readFile(zenConfigFile(), "utf8")).toBe(broken);
    await writeFile(zenConfigFile(), "{}");
    await expect(saveBrowserSettings({ zoomPercent: 120 })).resolves.toMatchObject({ zoomPercent: 120 });
  });

  it("手工配置中的无效权限、路径及浏览器几何不会进入运行时", async () => {
    await writeFile(zenConfigFile(), JSON.stringify({
      permissionMode: "unknown", skillExtraPaths: [null, "ok"],
      browser: { zoomPercent: 500, userAgent: 123, pipBounds: { x: 1, y: 1, width: "300", height: 200 } },
    }));
    expect(await loadAgentSettings()).toMatchObject({ permissionMode: "smart", skillExtraPaths: ["ok"] });
    expect(await loadBrowserSettings()).toMatchObject({ zoomPercent: 300, userAgent: "", pipBounds: null });
    expect(await saveBrowserSettings({ zoomPercent: Number.NaN })).toMatchObject({ zoomPercent: 100 });
  });

  it("并发保存 Agent 和浏览器设置不丢字段，未知字段只保留在磁盘上", async () => {
    await writeFile(zenConfigFile(), JSON.stringify({ future: true }));
    await Promise.all([
      saveAgentSettings({ syncEnabled: true }),
      saveBrowserSettings({ zoomPercent: 120 }),
      saveAgentSettings({ skillExtraPaths: ["skills"] }),
      saveBrowserSettings({ autoFillPasswords: false }),
    ]);
    expect(await loadAgentSettings()).toMatchObject({ syncEnabled: true, skillExtraPaths: ["skills"] });
    expect(await loadAgentSettings()).not.toHaveProperty("browser");
    expect(await loadAgentSettings()).not.toHaveProperty("future");
    expect(await loadBrowserSettings()).toMatchObject({ zoomPercent: 120, autoFillPasswords: false });
    expect(JSON.parse(await readFile(zenConfigFile(), "utf8"))).toHaveProperty("future", true);
  });
});

it("提示词按版本合并保存和恢复，自定义提示词与其他预设保持独立", async () => {
  await saveAgentSettings({ prompt: { presetId: "custom", customText: "我的自定义" } });
  await Promise.all([
    saveAgentSettings({ promptOverrides: { "zen-default:zh": "新版", "zen-default:en": "English" } }),
    saveAgentSettings({ promptOverrides: { "codex-style:zh": "另一个版本", invalid: "无效键" } }),
  ]);
  expect((await loadAgentSettings()).promptOverrides).toEqual({
    "zen-default:zh": "新版", "zen-default:en": "English", "codex-style:zh": "另一个版本",
  });
  await saveAgentSettings({ promptOverrides: { "zen-default:zh": "" } });
  const reloaded = await loadAgentSettings();
  expect(reloaded.promptOverrides).toEqual({ "zen-default:en": "English", "codex-style:zh": "另一个版本" });
  expect(reloaded.prompt.customText).toBe("我的自定义");
});
