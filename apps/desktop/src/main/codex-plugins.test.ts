import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const user = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async load => ({ ...await load<typeof import("node:os")>(), homedir: () => user.home }));

import { prepareSkillContext, readSkillById } from "@vela/skills";
import { installPlugin, listPlugins, pluginServers, pluginSkillPaths, setPluginEnabled, uninstallPlugin } from "./codex-plugins";

let codex: string;
let cache: string;
async function add(version: string, legacy = false, skills = "./skills/") {
  const dir = join(cache, version);
  await mkdir(join(dir, ".codex-plugin"), { recursive: true });
  await writeFile(join(dir, legacy ? ".codex-plugin/plugin.json" : "plugin.json"),
    JSON.stringify({ name: "demo", version, skills, interface: { displayName: "Demo" }, hooks: "hooks.json" }));
  await mkdir(join(dir, "skills", "report"), { recursive: true });
  await writeFile(join(dir, "skills", "report", "SKILL.md"), "---\nname: report\ndescription: test\n---\nLocal report");
  return dir;
}

beforeEach(async () => {
  user.home = await mkdtemp(join(tmpdir(), "vela-plugins-"));
  codex = join(user.home, "custom-codex");
  vi.stubEnv("CODEX_HOME", codex);
  cache = join(codex, "plugins", "cache", "local", "demo");
  await mkdir(cache, { recursive: true });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(user.home, { recursive: true, force: true });
});

describe("Local Codex plugin bridge", () => {
  it("reads local flags without inheriting them and routes approved skills to Vela only", async () => {
    await add("1.0.9");
    const root = await add("1.0.10", true);
    const flags = '[plugins."demo@local"]\nenabled = true\n[other]\nenabled = false\n';
    await writeFile(join(codex, "config.toml"), flags);
    const [item] = await listPlugins();
    expect(item).toMatchObject({ name: "Demo", id: "demo@local", codexEnabled: true, version: "1.0.10", enabled: false, skills: ["report"] });
    expect(await pluginSkillPaths(["existing"])).toEqual(["existing"]);
    await setPluginEnabled(item!.id, item!.revision, true);
    const paths = await pluginSkillPaths([]);
    expect(paths).toEqual([join(root, "skills")]);
    expect((await prepareSkillContext(paths)).skills.map(s => s.name)).toEqual(["report"]);
    expect(await readSkillById("report", paths)).toMatchObject({ body: "Local report" });
    await setPluginEnabled(item!.id, item!.revision, false);
    expect(await pluginSkillPaths([])).toEqual([]);
    expect(await readFile(join(codex, "config.toml"), "utf8")).toBe(flags);
  });

  it("supports standard MCP but does not expose command arguments, host policy or auth to the renderer", async () => {
    const root = await add("1.0.0");
    await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {
      demo: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/index.js"] },
      remote: { type: "streamable-http", url: "https://example.org/mcp" },
      special: { command: "ignored", enabled_tools: ["read"] },
      private: { url: "https://example.org/mcp", headers: { Authorization: "sensitive" } },
    }}));
    const [item] = await listPlugins();
    expect(item?.hostOnly).toEqual(["Hooks", "MCP · special", "MCP · private"]);
    expect(JSON.stringify(item)).not.toMatch(/sensitive|index.js|ignored/);
    expect(await pluginServers()).toEqual([]);
    await setPluginEnabled(item!.id, item!.revision, true);
    expect(await pluginServers()).toMatchObject([
      { command: "node", args: [root + "/index.js"] }, { transport: "http", url: "https://example.org/mcp" },
    ]);
    await writeFile(join(root, "mcp.json"), "{}");
    expect(await pluginServers()).toEqual([]);
    expect(await pluginSkillPaths([])).toEqual([]);
    await expect(setPluginEnabled(item!.id, item!.revision, true)).rejects.toThrow();
  });

  it("rejects path escapes, symlinked roots and forged plugin ids", async () => {
    const dir = await add("3.0.0", false, "../1.0.0/skills");
    await add("1.0.0");
    const [item] = await listPlugins();
    expect(item?.skills).toEqual([]);
    await expect(setPluginEnabled("fake", "fake", true)).rejects.toThrow();
    await add("3.0.0", false, "linked");
    await symlink(join(dir, "skills"), join(dir, "linked"), "junction");
    expect((await listPlugins())[0]?.skills).toEqual([]);
  });
});


describe("Vela managed plugin extensions", () => {
  it("installs a local plugin with theme/icon/code-theme/panel extensions and uninstalls it", async () => {
    const source = join(user.home, "my-plugin");
    await mkdir(join(source, "pages"), { recursive: true });
    await writeFile(join(source, "plugin.json"), JSON.stringify({
      id: "my-plugin", name: "My Plugin", version: "1.2.3", description: "Ext demo",
      vela: {
        theme: { id: "ocean", name: "Ocean", light: { "--color-accent": "#0a84ff" }, dark: { "--color-accent": "#64d2ff" } },
        icons: { "*.proto": "<svg viewBox='0 0 16 16'><path d='M2 2h12v12H2z'/></svg>" },
        codeThemes: [{ id: "ocean", label: "Ocean Code", light: "github-light", dark: "github-dark" }],
        panels: [{ id: "notes", title: "Notes", html: "pages/notes.html" }],
      },
    }));
    await writeFile(join(source, "pages/notes.html"), "<!doctype html><p>Notes panel</p>");

    const installed = await installPlugin(source);
    const item = installed.find((row) => row.id === "my-plugin@vela");
    expect(item).toMatchObject({ source: "vela", name: "My Plugin", version: "1.2.3", enabled: false });
    expect(item?.extensions?.theme?.name).toBe("Ocean");
    expect(item?.extensions?.icons?.["*.proto"]).toContain("<svg");
    expect(item?.extensions?.codeThemes?.[0]).toMatchObject({ id: "plugin-ocean", label: "Ocean Code" });
    expect(item?.extensions?.panels?.[0]).toMatchObject({ id: "notes", title: "Notes", html: "<!doctype html><p>Notes panel</p>" });

    await setPluginEnabled(item!.id, item!.revision, true);
    expect((await listPlugins()).find((row) => row.id === item!.id)?.enabled).toBe(true);

    const after = await uninstallPlugin(item!.id, item!.revision);
    expect(after.some((row) => row.id === item!.id)).toBe(false);
  });

  it("rejects installing a directory without a valid plugin.json", async () => {
    const source = join(user.home, "broken");
    await mkdir(source, { recursive: true });
    await expect(installPlugin(source)).rejects.toThrow();
  });
});
