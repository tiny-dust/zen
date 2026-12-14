import { posix, win32 } from "node:path";
import type { WorkspaceLocalService, WorkspaceProject } from "@vela/shared";
import { managedServiceCommandWords } from "./managed-services-identity";
import { listWorkspaceListeners, type WorkspaceListener } from "./workspace-listeners";

type ProjectCommand = WorkspaceProject["commands"][number];
type Paths = typeof posix;
const frontendTools = new Set(["vite", "vp", "nuxt", "next"]);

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
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(executable) || executable === "py") {
    const module = args.indexOf("-m");
    if (module >= 0 && args[module + 1] === "uvicorn") return { runtime: "uvicorn", target: args[module + 2] };
    return { runtime: "python", entry: args[executable === "py" && args[1] === "-3" ? 2 : 1] };
  }
  if (["node", "nodejs", "bun", "deno"].includes(executable)) {
    const index = args.findIndex((arg, i) => i > 0 && !arg.startsWith("-"));
    const entry = index > 0 ? args[index] : undefined;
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
    const absolute = run.entry && paths.isAbsolute(run.entry) ? run.entry : undefined;
    const entry = absolute ? nearest(absolute) : undefined;
    const project = cwd ? nearest(cwd) : entry;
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
    const command = matches.length === 1 ? matches[0]!.command : undefined;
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

export async function discoverWorkspaceLocalServices(projects: readonly WorkspaceProject[]) {
  if (!projects.length) return [];
  const listeners = await listWorkspaceListeners(projects.map(project => project.path));
  return matchWorkspaceListeners(projects, listeners);
}
