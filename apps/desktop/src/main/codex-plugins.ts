import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

import type { LocalPlugin, McpServerConfig, PluginExtensions, PluginPanelExtension, PluginThemeExtension } from "@vela/shared";
import { extractServerMap, isRecord, toConfig, toEntryList } from "./mcp-scan-parse";
import { settingsWriteQueue, writeSettingsJson } from "./settings-storage";
import { zenRoot } from "./user-paths";

type Plugin = { item: LocalPlugin; roots: string[]; servers: McpServerConfig[] };
const safeName = /^[a-z0-9][a-z0-9_.-]{0,120}$/i;
const save = settingsWriteQueue();
const approvalsFile = () => join(zenRoot(), "plugins.json");
const velaPluginsRoot = () => join(zenRoot(), "plugins");
const cacheHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");

async function directories(root: string) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return entries.filter(e => e.isDirectory() && safeName.test(e.name)).map(e => e.name);
}

// Never follow manifest paths through a link, including intermediate directories.
async function child(root: string, path: string, dir = false) {
  if (isAbsolute(path) || /[:\\\0]/.test(path)) return;
  const parts = path.split("/").filter(part => part && part !== ".");
  if (!parts.length || parts.includes("..")) return;
  let target = root;
  for (const [i, part] of parts.entries()) {
    target = join(target, part);
    const info = await lstat(target).catch(() => null);
    if (dir || i < parts.length - 1) {
      if (!info?.isDirectory()) return;
    } else if (!info?.isFile() || info.size > 1024 * 1024) return;
  }
  return target;
}

async function jsonFile(root: string, path: string) {
  const file = await child(root, path);
  if (!file) return;
  const value: unknown = JSON.parse(await readFile(file, "utf8"));
  if (isRecord(value)) return value;
}

// Read only explicit plugin flags. Never import Codex credentials, providers or permissions.
async function flags(home: string) {
  const result = new Map<string, boolean>();
  const file = await child(home, "config.toml");
  if (!file) return result;
  let id: string | undefined;
  for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
    if (line.trimStart().startsWith("[")) {
      id = /^\s*\[plugins\.["']([\w.-]+@[\w.-]+)["']\s*\]/.exec(line)?.[1];
    }
    const value = /^\s*enabled\s*=\s*(true|false)\b/.exec(line);
    if (id && value) result.set(id, value[1] === "true");
  }
  return result;
}

async function approvals(strict = false) {
  try {
    const raw: unknown = JSON.parse(await readFile(approvalsFile(), "utf8"));
    if (!isRecord(raw)) throw new Error("Invalid plugin preferences");
    return raw;
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {};
  }
}

function shortText(value: unknown) {
  return typeof value === "string" ? value.trim().slice(0, 500) : "";
}

// Only bridge standard transports whose policy we can preserve. In particular,
// host-specific CUA / app tools, environment injection and hooks stay in Codex.
function standardServer(id: string, name: string, entry: Record<string, unknown>, root: string) {
  if (!safeName.test(name) || !Object.keys(entry).every(key =>
    ["command", "args", "type", "url", "enabled", "description"].includes(key))) return;
  if (entry.type && !["stdio", "http", "streamable-http", "sse"].includes(String(entry.type))) return;
  const hash = createHash("sha256").update(id + "/" + name).digest("hex").slice(0, 10);
  const alias = "plugin_" + name.replace(/\W/g, "_").slice(0, 24) + "_" + hash;
  const server = toConfig("plugin:" + hash, alias, entry, { home: homedir(), env: { PLUGIN_ROOT: root, CODEX_PLUGIN_ROOT: root } });
  if (!server?.enabled || JSON.stringify(server).includes("${")) return;
  if (server.url) {
    if (!URL.canParse(server.url)) return;
    const url = new URL(server.url);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return;
  }
  if (server.command) {
    server.pluginRoot = root;
    if (server.command.startsWith("./")) server.command = join(root, server.command);
  }
  return server;
}

async function readPlugin(root: string, marketplace: string, name: string, version: string, origin: "codex" | "vela" = "codex"): Promise<Plugin | undefined> {
  const portable = await jsonFile(root, "plugin.json");
  const manifest = origin === "vela" ? portable : (portable ?? await jsonFile(root, ".codex-plugin/plugin.json"));
  if (!manifest) return;
  if (origin === "vela") {
    if (typeof manifest.id === "string" && manifest.id.trim() && manifest.id.trim() !== name) return;
  } else if (manifest.name !== name) {
    return;
  }
  const ext = origin === "vela" ? undefined : (isRecord(manifest.extensions) && manifest.extensions["com.openai"]);
  const meta = isRecord(ext) ? ext : manifest;
  const ui = isRecord(meta.interface) ? meta.interface : {};
  const id = name + "@" + marketplace;
  const fingerprint = createHash("sha256").update(JSON.stringify([root, manifest]));
  const skills: string[] = [];
  const roots: string[] = [];
  const paths = Array.isArray(manifest.skills) ? manifest.skills : [manifest.skills ?? "skills"];
  for (const path of paths) {
    if (typeof path !== "string") continue;
    const dir = await child(root, path, true);
    if (!dir || roots.includes(dir)) continue;
    const entries = await readdir(dir, { withFileTypes: true });
    // @vela/skills accepts linked skill folders for users. Do not grant that to plugin roots.
    if (entries.some(entry => entry.isSymbolicLink())) continue;
    const names: string[] = [];
    const candidates = [dir, ...entries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
      .map(entry => join(dir, entry.name)).sort()];
    for (const folder of candidates) {
      const file = join(folder, "SKILL.md");
      const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!info) continue;
      // Do not hand an entire root to @vela/skills when a sibling could bypass approval.
      if (!info.isFile() || info.size > 1024 * 1024) return;
      fingerprint.update(JSON.stringify([folder, info.size])).update(await readFile(file));
      names.push(basename(folder));
    }
    if (names.length) {
      skills.push(...names);
      roots.push(dir);
    }
  }
  const hostOnly = [meta.apps && "Apps", meta.hooks && "Hooks"].filter(Boolean) as string[];
  const mcpSource = manifest.mcpServers ?? (portable ? "mcp.json" : ".mcp.json");
  const mcp = typeof mcpSource === "string" ? await jsonFile(root, mcpSource) : mcpSource;
  const servers: McpServerConfig[] = [];
  const labels: string[] = [];
  if (mcp) {
    fingerprint.update(JSON.stringify(mcp));
    for (const [key, entry] of toEntryList(extractServerMap(mcp))) {
      const server = standardServer(id, key, entry, root);
      if (!server) { hostOnly.push("MCP · " + key); continue; }
      servers.push(server);
      labels.push(key + " · " + (server.url ? new URL(server.url).host : "stdio"));
    }
  }
  const extensions = origin === "vela"
    ? await readVelaExtensions(root, manifest, fingerprint).catch(() => undefined)
    : undefined;
  return {
    item: {
      id, name: shortText(ui.displayName) || (typeof manifest.name === "string" ? shortText(manifest.name) : "") || name,
      marketplace, version: shortText(manifest.version) || version,
      description: shortText(ui.shortDescription) || shortText(manifest.description),
      revision: fingerprint.digest("hex"), enabled: false, skills, servers: labels, hostOnly,
      ...(origin === "vela" ? { source: "vela" as const } : {}),
      ...(extensions ? { extensions } : {}),
    },
    roots, servers,
  };
}

/** 清洗并读取 Vela 插件扩展：主题令牌、图标映射、代码高亮主题、右栏面板。 */
async function readVelaExtensions(
  root: string,
  manifest: Record<string, unknown>,
  fingerprint: { update(value: string): unknown },
): Promise<PluginExtensions | undefined> {
  const raw = isRecord(manifest.vela) ? manifest.vela : isRecord(manifest.extensions) ? manifest.extensions.vela : undefined;
  if (!isRecord(raw)) return undefined;
  const extensions: PluginExtensions = {};
  const tokens = (value: unknown): Record<string, string> | undefined => {
    if (!isRecord(value)) return undefined;
    const out: Record<string, string> = {};
    for (const [key, val] of Object.entries(value)) {
      if (!/^--[A-Za-z0-9-]{1,60}$/.test(key) || typeof val !== "string" || val.length > 160 || /[;{}]/.test(val)) continue;
      out[key] = val;
    }
    return Object.keys(out).length ? out : undefined;
  };
  if (isRecord(raw.theme)) {
    const id = shortText(raw.theme.id);
    const name = shortText(raw.theme.name);
    const light = tokens(raw.theme.light);
    const dark = tokens(raw.theme.dark);
    if (id && name && (light || dark)) {
      const theme: PluginThemeExtension = { id, name, ...(light ? { light } : {}), ...(dark ? { dark } : {}) };
      extensions.theme = theme;
      fingerprint.update(JSON.stringify(theme));
    }
  }
  const icons: Record<string, string> = {};
  if (isRecord(raw.icons)) {
    for (const [pattern, value] of Object.entries(raw.icons)) {
      if (pattern.length > 80 || typeof value !== "string" || value.length > 65536) continue;
      const trimmed = value.trim();
      if (!trimmed.startsWith("<svg") && !/^data:image\/(svg\+xml|png|webp);/i.test(trimmed)) continue;
      icons[pattern] = trimmed;
    }
    if (Object.keys(icons).length) extensions.icons = icons;
  }
  if (Array.isArray(raw.codeThemes)) {
    const themes = (raw.codeThemes as unknown[]).flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const id = shortText(entry.id);
      const label = shortText(entry.label);
      const light = shortText(entry.light);
      const dark = shortText(entry.dark);
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/.test(id) || !label || !light || !dark) return [];
      return [{ id: `plugin-${id}`, label, light, dark }];
    }).slice(0, 12);
    if (themes.length) extensions.codeThemes = themes;
  }
  if (Array.isArray(raw.panels)) {
    const panels: PluginPanelExtension[] = [];
    for (const entry of (raw.panels as unknown[]).slice(0, 8)) {
      if (!isRecord(entry)) continue;
      const panelId = shortText(entry.id);
      const title = shortText(entry.title);
      const htmlPath = shortText(entry.html);
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/.test(panelId) || !title || !htmlPath) continue;
      const file = await child(root, htmlPath);
      if (!file) continue;
      const info = await stat(file).catch(() => null);
      if (!info?.isFile() || info.size > 512 * 1024) continue;
      const html = await readFile(file, "utf8");
      fingerprint.update(html);
      panels.push({ id: panelId, title, icon: shortText(entry.icon) || undefined, html });
    }
    if (panels.length) extensions.panels = panels;
  }
  return Object.keys(extensions).length ? extensions : undefined;
}

function hasExtensions(item: LocalPlugin): boolean {
  const ext = item.extensions;
  return !!(ext && (ext.theme || ext.icons || ext.codeThemes?.length || ext.panels?.length));
}

/** 扫描 Vela 自管插件目录：~/.zen/plugins/<id>/plugin.json */
async function scanVela(activeOnly = false): Promise<Plugin[]> {
  const approved = await approvals();
  const base = velaPluginsRoot();
  const plugins: Plugin[] = [];
  for (const name of await directories(base)) {
    if (activeOnly && !approved[name + "@vela"]) continue;
    const plugin = await readPlugin(join(base, name), "vela", name, "local", "vela").catch(() => undefined);
    if (!plugin) continue;
    plugin.item.enabled = approved[plugin.item.id] === plugin.item.revision;
    if (!activeOnly || plugin.item.enabled) plugins.push(plugin);
  }
  return plugins;
}

async function scan(activeOnly = false) {
  const approved = await approvals();
  const vela = await scanVela(activeOnly);
  if (activeOnly && !Object.keys(approved).length) return [];
  const home = cacheHome();
  const cache = await child(home, "plugins/cache", true);
  const plugins: Plugin[] = [...vela];
  if (cache) {
  const states = activeOnly ? new Map<string, boolean>() : await flags(home).catch(() => new Map<string, boolean>());
  for (const market of await directories(cache)) {
    const base = join(cache, market);
    for (const name of await directories(base)) {
      const id = name + "@" + market;
      if (activeOnly && !approved[id]) continue;
      const path = join(base, name);
      const versions = (await directories(path)).sort((a, b) =>
        Number(b === "latest") - Number(a === "latest") || b.localeCompare(a, "en", { numeric: true }));
      for (const version of versions) {
        const plugin = await readPlugin(join(path, version), market, name, version).catch(() => undefined);
        if (!plugin) continue;
        plugin.item.codexEnabled = states.get(id);
        plugin.item.enabled = approved[id] === plugin.item.revision;
        if (!activeOnly || plugin.item.enabled) plugins.push(plugin);
        break;
      }
    }
  }
  }
  return plugins.sort((a, b) => a.item.id.localeCompare(b.item.id));
}

export async function listPlugins() {
  return (await scan()).map(plugin => plugin.item);
}

export function setPluginEnabled(id: string, revision: string, enabled: boolean) {
  return save(async () => {
    const items = await listPlugins();
    const item = items.find(row => row.id === id);
    if (!item || item.revision !== revision || typeof enabled !== "boolean" ||
        (!item.skills.length && !item.servers.length && !hasExtensions(item))) throw new Error("Plugin unavailable or changed");
    const stored = await approvals(true);
    if (enabled) stored[id] = revision;
    else delete stored[id];
    await writeSettingsJson(approvalsFile(), stored);
    item.enabled = enabled;
    return items;
  });
}

export async function pluginSkillPaths(paths: string[]) {
  return [...paths, ...(await scan(true)).flatMap(p => p.roots)];
}

export async function pluginServers() {
  return (await scan(true)).flatMap(p => p.servers);
}


/** 安装本地 Vela 插件（选择包含 plugin.json 的目录），原子替换同 id 旧版本 */
export async function installPlugin(sourceDir: string) {
  return save(async () => {
    const source = resolve(sourceDir);
    const manifest = await jsonFile(source, "plugin.json").catch(() => undefined);
    const id = isRecord(manifest) && typeof manifest.id === "string" ? manifest.id.trim() : "";
    if (!manifest || !safeName.test(id)) throw new Error("Invalid Vela plugin manifest");
    const base = velaPluginsRoot();
    const target = join(base, id);
    if (resolve(source) === resolve(target)) throw new Error("Plugin already installed");
    await mkdir(base, { recursive: true });
    const staging = join(base, `.install-${id}-${Date.now()}`);
    const backup = join(base, `.backup-${id}-${Date.now()}`);
    let movedBackup = false;
    try {
      await cp(source, staging, { recursive: true, dereference: false });
      const existing = await stat(target).catch(() => null);
      if (existing) {
        await rename(target, backup);
        movedBackup = true;
      }
      await rename(staging, target);
      if (movedBackup) await rm(backup, { recursive: true, force: true }).catch(() => undefined);
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      if (movedBackup) await rename(backup, target).catch(() => undefined);
      throw error;
    }
    return listPlugins();
  });
}

/** 卸载 Vela 自管插件；Codex 缓存里的插件只允许停用，不删除其文件 */
export async function uninstallPlugin(id: string, revision: string) {
  return save(async () => {
    const suffix = "@vela";
    if (typeof id !== "string" || !id.endsWith(suffix)) throw new Error("Plugin is not managed by Vela");
    const name = id.slice(0, -suffix.length);
    if (!safeName.test(name)) throw new Error("Invalid plugin id");
    const items = await listPlugins();
    const item = items.find(row => row.id === id);
    if (!item || item.revision !== revision) throw new Error("Plugin unavailable or changed");
    await rm(join(velaPluginsRoot(), name), { recursive: true, force: true });
    const stored = await approvals(true);
    delete stored[id];
    await writeSettingsJson(approvalsFile(), stored);
    return listPlugins();
  });
}
