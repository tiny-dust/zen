import { posix, win32 } from "node:path";
import type { WorkspaceLocalService, WorkspaceProject } from "@vela/shared";
import { managedServiceCommandWords } from "./managed-services-identity";
import { listWorkspaceListeners, type WorkspaceListener } from "./workspace-listeners";

type ProjectCommand = WorkspaceProject["commands"][number];
type Paths = typeof posix;
const frontendTools = new Set(["vite", "vp", "nuxt", "next"]);

const nodeOptionValues = new Set(["-r", "--require", "--loader", "--experimental-loader", "--import", "--env-file", "--conditions", "-C", "--inspect-port"]);

function runtimeEntry(args: string[], paths: Paths) {
  const executable = paths.basename(args[0] ?? "").toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  if (executable === "java" || executable === "javaw") {
    const jar = args.indexOf("-jar");
    const cp = args.findIndex(arg => ["-cp", "-classpath", "--class-path"].includes(arg));
    // The application's own classes precede its dependencies. Never map every library on the classpath.
    const entry = jar >= 0 ? args[jar + 1] : cp >= 0
      ? args[cp + 1]?.split(paths.delimiter).find(item => /(?:^|[\\/])(?:target[\\/]classes|build[\\/]classes[\\/](?:java|kotlin)[\\/]main)[\\/]?$/.test(item))
      : undefined;
    return { runtime: "java", entry };
  }
  if (executable === "uvicorn") return { runtime: "uvicorn", target: args[1] };
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(executable) || executable === "py") {
    const module = args.indexOf("-m");
    if (module >= 0 && args[module + 1] === "uvicorn") return { runtime: "uvicorn", target: args[module + 2] };
    const entry = args[executable === "py" && args[1] === "-3" ? 2 : 1];
    if (entry && paths.basename(entry) === "uvicorn") return { runtime: "uvicorn", target: args[2] };
    return { runtime: "python", entry };
  }
  if (["node", "nodejs", "bun", "deno", "tsx", "ts-node"].includes(executable)) {
    let index = 1;
    if (["tsx", "ts-node"].includes(executable) && args[index] === "watch") index++;
    if (["bun", "deno"].includes(executable) && args[index] === "run") index++;
    while (args[index]?.startsWith("-")) {
      const option = args[index++]!;
      if (option === "--") break;
      if (nodeOptionValues.has(option)) index++;
    }
    const entry = args[index];
    const file = entry?.replaceAll("\\", "/") ?? "";
    // After a Nuxt dev server reload the listening child may run the CLI's internal entry directly.
    const nuxtMode = /\/node_modules\/@nuxt\/cli\/dist\/(dev|preview)\/index\.m?js$/.exec(file)?.[1];
    if (nuxtMode) return { runtime: "nuxt", entry, mode: nuxtMode };
    const tool = /(?:^|\/)vite(?:\.js)?$/.test(file) ? "vite"
      : /\/vite-plus(?:-core)?\/.*\/cli\.js$/.test(file) || /\/vp$/.test(file) ? "vp"
      : /(?:^|\/)(?:nuxt|nuxi)(?:\.m?js)?$/.test(file) ? "nuxt"
      : /(?:^|\/)next$/.test(file) ? "next" : undefined;
    if (tool) return { runtime: tool, entry, mode: args[index + 1] };
    return { runtime: "node", entry };
  }
  return { runtime: executable, entry: args[0] };
}

function matchesEntry(cmd: ProjectCommand, project: WorkspaceProject, run: ReturnType<typeof runtimeEntry>, paths: Paths) {
  if (!cmd.command) return false;
  if (run.runtime === "java") return ["spring-boot:run", "bootRun"].includes(cmd.name);
  if (run.runtime === "uvicorn") return !!run.target && cmd.command.includes(`-m uvicorn ${run.target} `);
  const isScript = /^(?:npm|pnpm|bun|yarn) run /.test(cmd.command);
  const words = managedServiceCommandWords(isScript ? cmd.script ?? "" : cmd.command);
  if (!words?.length) return false;
  // Only strip declarative launch prefixes for display matching. Never execute the script.
  if (words[0] === "cross-env" || words[0] === "env") words.shift();
  while (words[0] && /^[A-Za-z_]\w*=/.test(words[0])) words.shift();
  if (words[0] === "npx" || words[0] === "pnpm" && words[1] === "exec") words.splice(0, words[0] === "npx" ? 1 : 2);
  if (!words.length) return false;
  if (frontendTools.has(run.runtime)) {
    const tool = words[0] === "nuxi" ? "nuxt" : words[0];
    const mode = (value?: string) => !value || value.startsWith("-") || value === "serve" ? "dev" : value;
    return tool === run.runtime && mode(words[1]) === mode(run.mode);
  }
  const expected = runtimeEntry(words, paths);
  if (expected.runtime !== run.runtime || !expected.entry || !run.entry) return false;
  return paths.relative(paths.resolve(project.path, expected.entry), paths.resolve(project.path, run.entry)) === "";
}

/** Display evidence only. Never turn a port match into a lease or infer process ownership. */
export function matchWorkspaceListeners(
  projects: readonly WorkspaceProject[], listeners: WorkspaceListener[], platform = process.platform,
): WorkspaceLocalService[] {
  const paths = platform === "win32" ? win32 : posix;
  const key = (p: string) => paths === win32 ? p.toLowerCase() : p;
  const roots = new Map(projects.map(project => [key(project.path), project]));
  function nearest(path: string) {
    for (let dir = paths.normalize(path); ; dir = paths.dirname(dir)) {
      const project = roots.get(key(dir));
      if (project || paths.dirname(dir) === dir) return project;
    }
  }
  const found: WorkspaceLocalService[] = [];
  for (const { cwd, pid, ports, argv } of listeners) {
    if (!ports.length || !argv.length) continue;
    const run = runtimeEntry(argv, paths);
    // Windows exposes no trustworthy cwd. Require an absolute runtime entry in the catalog.
    const absolute = run.entry && paths.isAbsolute(run.entry) ? run.entry
      : cwd && run.entry && ["node", "java", "python"].includes(run.runtime) ? paths.resolve(cwd, run.entry) : undefined;
    if (absolute) run.entry = absolute;
    const entry = absolute ? nearest(absolute) : undefined;
    // From a repository root, "node apps/api/server.js" and "-jar auth/target/..." run in a
    // child project. A sibling or unrelated parent checkout is never evidence for that child.
    const nested = entry && cwd && key(entry.path).startsWith(key(paths.join(cwd, paths.sep)));
    const project = cwd && !nested ? nearest(cwd) : entry;
    if (!project) continue;
    const exact = !!cwd && key(cwd) === key(project.path);
    if (!exact && !entry) continue;
    if (absolute && entry && entry !== project) {
      // Hoisted dev tools may live in a parent package. A sibling checkout is never evidence.
      const parentTool = exact && frontendTools.has(run.runtime)
        && key(project.path).startsWith(key(paths.join(entry.path, paths.sep)))
        && paths.relative(entry.path, absolute).startsWith("node_modules" + paths.sep);
      if (!parentTool) continue;
    }
    if (absolute && !entry && ["node", "python", "java"].includes(run.runtime)) continue;
    if (run.runtime === "java") {
      if (!project.pluginId.startsWith("spring-")) continue;
      if (!run.entry && (argv.length !== 1 || !project.commands.some(cmd => cmd.port && ports.includes(cmd.port)))) continue;
    }
    const matches = project.commands.filter(cmd => matchesEntry(cmd, project, run, paths));
    // A non-script process in the same directory (editor, debugger, language server) is not a service.
    if (!matches.length) {
      const compatible = (["node", "vue-vite", "vite", "nuxt"].includes(project.pluginId)
          && (run.runtime === "node" || frontendTools.has(run.runtime)))
        || (project.pluginId === "python" && ["python", "uvicorn"].includes(run.runtime));
      if (!compatible || !exact) continue;
      if (run.entry && ["node", "python"].includes(run.runtime)) continue;
      if (argv.length > 1 && !project.commands.some(cmd => cmd.port && ports.includes(cmd.port))) continue;
    }
    const declared = matches.filter(cmd => cmd.port && ports.includes(cmd.port)
      && /(?:--port(?:=|\s+)|-p\s+)\d+\b/.test(cmd.script ?? ""));
    const command = matches.length === 1 ? matches[0]!.command : declared.length === 1 ? declared[0]!.command : undefined;
    const shared = found.find(item => item.projectPath === project.path && item.ports.some(p => ports.includes(p)));
    if (shared) {
      if (!shared.pids.includes(pid)) shared.pids.push(pid);
      if (shared.command !== command) delete shared.command;
      shared.ports = [...new Set([...shared.ports, ...ports])].sort((a, b) => a - b);
    } else {
      found.push({ projectPath: project.path, ports: [...new Set(ports)].sort((a, b) => a - b), pids: [pid], ...(command ? { command } : {}) });
    }
  }
  return found;
}

export async function discoverWorkspaceLocalServices(projects: readonly WorkspaceProject[], parentRoots?: ReadonlySet<string>) {
  if (!projects.length) return [];
  const roots = projects.map(project => project.path);
  const repositoryRoots = parentRoots ?? new Set(projects.map(project => project.repositoryPath));
  const listeners = repositoryRoots.size ? await listWorkspaceListeners(roots, { repositoryRoots }) : await listWorkspaceListeners(roots);
  return matchWorkspaceListeners(projects, listeners);
}

/** For launchers which don't declare ports, follow live parent links, including
 * children in separate POSIX process groups. Never infer ownership from a URL in logs.
 * PID/birth evidence is for display only and is never copied to the control registry. */
export function launcherListeners(
  roots: { id: string; pid: number; birth: number }[],
  rows: { pid: number; parent: number; birth: number }[],
  listeners: { pid: number; ports: number[] }[],
) {
  const processes = new Map(rows.map(row => [row.pid, row]));
  const leaders = new Map(roots.map(root => [root.pid, root]));
  const result = new Map<string, { ports: number[]; pids: number[] }>();
  for (const listener of listeners) {
    let node = processes.get(listener.pid);
    const visited = new Set<number>();
    while (node && !visited.has(node.pid)) {
      visited.add(node.pid);
      const leader = leaders.get(node.pid);
      if (leader) {
        if (leader.birth !== node.birth) break;
        const previous = result.get(leader.id);
        result.set(leader.id, {
          ports: [...new Set([...(previous?.ports ?? []), ...listener.ports])].sort((a, b) => a - b),
          pids: [...new Set([...(previous?.pids ?? []), listener.pid])].sort((a, b) => a - b),
        });
        break;
      }
      const parent = processes.get(node.parent);
      if (!parent || !(parent.birth <= node.birth)) break;
      node = parent;
    }
  }
  return result;
}
