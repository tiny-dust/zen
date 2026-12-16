import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

import type { LocalPlugin, McpServerConfig } from "@vela/shared";
import { extractServerMap, isRecord, toConfig, toEntryList } from "./mcp-scan-parse";
import { settingsWriteQueue, writeSettingsJson } from "./settings-storage";
import { zenRoot } from "./user-paths";

type Plugin = { item: LocalPlugin; roots: string[]; servers: McpServerConfig[] };
const safeName = /^[a-z0-9][a-z0-9_.-]{0,120}$/i;
const save = settingsWriteQueue();
const approvalsFile = () => join(zenRoot(), "plugins.json");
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

async function readPlugin(root: string, marketplace: string, name: string, version: string): Promise<Plugin | undefined> {
  const portable = await jsonFile(root, "plugin.json");
  const manifest = portable ?? await jsonFile(root, ".codex-plugin/plugin.json");
  if (!manifest || manifest.name !== name) return;
  const ext = isRecord(manifest.extensions) && manifest.extensions["com.openai"];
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
  const source = manifest.mcpServers ?? (portable ? "mcp.json" : ".mcp.json");
  const mcp = typeof source === "string" ? await jsonFile(root, source) : source;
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
  return {
    item: {
      id, name: shortText(ui.displayName) || name, marketplace,
      version: shortText(manifest.version) || version,
      description: shortText(ui.shortDescription) || shortText(manifest.description),
      revision: fingerprint.digest("hex"), enabled: false, skills, servers: labels, hostOnly,
    },
    roots, servers,
  };
}

async function scan(activeOnly = false) {
  const approved = await approvals();
  if (activeOnly && !Object.keys(approved).length) return [];
  const home = cacheHome();
  const cache = await child(home, "plugins/cache", true);
  if (!cache) return [];
  const states = activeOnly ? new Map<string, boolean>() : await flags(home).catch(() => new Map<string, boolean>());
  const plugins: Plugin[] = [];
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
        (!item.skills.length && !item.servers.length)) throw new Error("Plugin unavailable or changed");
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
