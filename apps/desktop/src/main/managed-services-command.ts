import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ManagedServiceDefinition } from "@vela/shared";

const within = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Deliberately accepts a single portable command; shell composition stays with the terminal. */
function words(command: string): string[] | null {
  if (!/^[\w@./:=+\s-]+$/.test(command) || /[\r\n]/.test(command)) return null;
  return command.trim().split(/\s+/);
}
interface ScriptInvocation { script: string; args: string[]; workspace?: string }
function invocation(command: string): ScriptInvocation | null {
  const tokens = words(command);
  if (!tokens) return null;
  const manager = tokens.shift()?.replace(/\.cmd$/, "");
  if (!["pnpm", "npm", "yarn", "bun"].includes(manager ?? "")) return null;
  let workspace: string | undefined;
  if (manager === "yarn" && tokens[0] === "workspace") { tokens.shift(); workspace = tokens.shift(); }
  else if (["--filter", "-F", "--workspace", "-w"].includes(tokens[0] ?? "")) { tokens.shift(); workspace = tokens.shift(); }
  if (workspace !== undefined && !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(workspace)) return null;
  const explicitRun = tokens[0] === "run";
  if (explicitRun) tokens.shift();
  const script = tokens.shift();
  if (script !== "dev" && script !== "start") return null;
  if (manager === "npm" && script === "dev" && !explicitRun) return null;
  if (tokens[0] === "--") tokens.shift();
  return { script, args: tokens, workspace };
}

interface ServerOptions { ports: number[]; host?: string; entryFile?: string }

/** Package scripts may launch ordinary JS/TS servers, but never eval or preload additional code. */
function runnerEntry(binary: string | undefined, tokens: string[]): string | null {
  if (!["node", "tsx", "ts-node", "ts-node-dev", "nodemon"].includes(binary ?? "")) return null;
  if (binary === "tsx" && tokens[0] === "watch") tokens.shift();
  const flags = new Set(["--watch", "--enable-source-maps", "--no-warnings", "--transpile-only", "--transpileOnly", "--esm", "--respawn", "--exit-child", "--files", "--legacy-watch", "-L"]);
  while (tokens.length) {
    const token = tokens[0]!;
    if (binary === "nodemon" && token === "--exec") {
      tokens.shift();
      const nested = tokens.shift();
      if (!["node", "tsx", "ts-node"].includes(nested ?? "")) return null;
      continue;
    }
    if (binary === "nodemon" && ["--watch", "-w"].includes(token)) {
      tokens.shift();
      const watched = tokens.shift();
      if (!watched || watched.startsWith("-")) return null;
      continue;
    }
    if (flags.has(token)) { tokens.shift(); continue; }
    if (token.startsWith("-")) return null;
    if (!/\.(?:[cm]?js|[cm]?ts)$/.test(token)) return null;
    tokens.shift(); return token;
  }
  return null;
}

function serverOptions(script: string, extra: string[]): ServerOptions | null {
  const tokens = words(script);
  if (!tokens) return null;
  const binary = tokens.shift();
  let known = false;
  let entryFile: string | undefined;
  if (binary === "vite") { if (["dev", "serve"].includes(tokens[0] ?? "")) tokens.shift(); known = true; }
  else if (["next", "nuxt", "nuxi", "vp"].includes(binary ?? "") && tokens.shift() === "dev") known = true;
  else if (binary === "webpack" && tokens.shift() === "serve") known = true;
  else if (binary === "webpack-dev-server") known = true;
  else if (binary === "nest" && tokens.shift() === "start" && tokens.includes("--watch")) known = true;
  if (!known) {
    const entry = runnerEntry(binary, tokens);
    if (!entry) return null;
    entryFile = entry;
  }
  let port: number | undefined; let host: string | undefined;
  const booleanFlags = new Set(["--strictPort", "--turbo", "--turbopack", "--webpack", "--hot", "--watch", "--no-open"]);
  const args = [...tokens, ...extra];
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (booleanFlags.has(token)) continue;
    if ((token.match(/=/g) ?? []).length > 1) return null;
    const [flag, inline] = token.split("=", 2);
    if (["--port", "-p"].includes(flag!)) {
      const value = inline ?? args[++index];
      if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) return null;
      port = Number(value); continue;
    }
    if (["--host", "--hostname", "-H"].includes(flag!)) {
      const next = inline ?? args[index + 1];
      if (next && !next.startsWith("-")) {
        if (!["localhost", "127.0.0.1", "0.0.0.0", "::", "::1"].includes(next)) return null;
        host = next === "::" ? "::1" : next === "0.0.0.0" ? "127.0.0.1" : next;
        if (inline === undefined) index++;
      }
      continue;
    }
    return null;
  }
  return { ports: port === undefined ? [] : [port], host, entryFile };
}

/** Recognized package scripts only. Unknown scripts never gain runtime trust from their name. */
export async function discoverManagedServiceCommand(
  request: { command: string; cwd: string; catalogRepository?: string }, workspaceId: string, allowedRoots: readonly string[],
): Promise<ManagedServiceDefinition | null> {
  const call = invocation(request.command);
  if (!call) return null;
  try {
    const cwd = await realpath(request.cwd);
    const roots = await Promise.all(allowedRoots.map(root => realpath(root)));
    const workspaceRoot = roots.filter(root => within(root, cwd)).sort((a, b) => b.length - a.length)[0];
    if (!workspaceRoot) return null;
    const packagePath = resolve(cwd, "package.json");
    const contents: unknown = JSON.parse(await readFile(packagePath, "utf8"));
    if (!contents || typeof contents !== "object" || !("scripts" in contents) || !contents.scripts || typeof contents.scripts !== "object") return null;
    if (call.workspace && (!("name" in contents) || contents.name !== call.workspace)) return null;
    const scripts = contents.scripts;
    if (!(call.script in scripts)) return null;
    const script: unknown = Reflect.get(scripts, call.script);
    if (typeof script !== "string" || Reflect.get(scripts, `pre${call.script}`) || Reflect.get(scripts, `post${call.script}`)) return null;
    const options = serverOptions(script, call.args);
    if (!options) return null;
    let repositoryPath = cwd;
    while (true) {
      try { await stat(resolve(repositoryPath, ".git")); break; }
      catch {
        const parent = dirname(repositoryPath);
        if (parent === repositoryPath || !within(workspaceRoot, parent)) {
          // An explicitly selected panel project may be a non-Git copy. The host
          // scanner must have identified that exact directory as its own root.
          if (request.catalogRepository !== cwd) return null;
          repositoryPath = cwd;
          break;
        }
        repositoryPath = parent;
      }
    }
    if (options.entryFile) {
      const entry = await realpath(resolve(cwd, options.entryFile));
      if (!within(repositoryPath, entry) || !(await stat(entry)).isFile()) return null;
    }
    const packageName = "name" in contents && typeof contents.name === "string" ? contents.name : undefined;
    const name = (cwd === repositoryPath ? packageName : undefined) || basename(cwd) || "Service";
    return {
      id: `auto-service:${digest(`${workspaceId}\0${cwd}\0${request.command}`)}`,
      workspaceId, workspaceRoot, repositoryPath, cwd, name: `${name} (${call.script})`, command: request.command,
      ports: options.ports, dependencies: [], trusted: true, sourcePolicy: "runtime", keepAlive: true, autoDetected: true,
      configurationVersion: digest(`${script}\0${JSON.stringify(call.args)}`),
      ...(options.ports[0] ? { health: { type: "tcp", port: options.ports[0], ...(options.host ? { host: options.host } : {}) } } : {}),
    };
  } catch { return null; }
}
