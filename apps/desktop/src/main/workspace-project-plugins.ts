import { readdir, readFile, realpath, mkdir, writeFile, unlink, lstat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { WorkspaceProject, WorkspaceProjectPlugin, WorkspaceProjectScan } from "@vela/shared";
import { zenRoot } from "./zen-dir";

const skip = new Set([".git", "node_modules", ".nuxt", ".next", ".output", "dist", "build", "target", ".venv", "venv", "__pycache__", ".gradle", ".idea", ".mimocode", ".codex", ".cursor", ".vscode", ".turbo", "coverage"]);
const builtins: WorkspaceProjectPlugin[] = [
  { id: "vue-vite", name: "Vue + Vite", language: "TypeScript", framework: "Vue 3 + Vite", icon: "vue", markers: ["package.json"], dependencies: ["vue", "vite"], builtin: true },
  { id: "nuxt", name: "Nuxt", language: "TypeScript", framework: "Nuxt", icon: "nuxt", markers: ["package.json"], dependencies: ["nuxt"], builtin: true },
  { id: "vite", name: "Vite", language: "TypeScript", framework: "Vite", icon: "node", markers: ["package.json"], dependencies: ["vite"], builtin: true },
  { id: "node", name: "Node.js", language: "JavaScript", framework: "Node.js", icon: "node", markers: ["package.json"], builtin: true },
  { id: "spring-maven", name: "Spring Boot / Maven", language: "Java", framework: "Spring Boot", icon: "spring", markers: ["pom.xml"], dependencies: ["spring-boot"], builtin: true },
  { id: "spring-gradle", name: "Spring Boot / Gradle", language: "Java", framework: "Spring Boot", icon: "spring", markers: ["build.gradle", "build.gradle.kts"], dependencies: ["org.springframework.boot"], builtin: true },
  { id: "python", name: "Python", language: "Python", framework: "Python", icon: "python", markers: ["pyproject.toml", "requirements.txt", "main.py", "app.py"], builtin: true },
];
const pluginDir = () => join(zenRoot(), "plugins", "workspace-projects");
const safeId = (id: string) => /^[a-z][a-z0-9-]{1,63}$/.test(id);
const safeMarker = (name: string) => /^[\w.-]+$/.test(name) && name !== "." && name !== "..";
const safeCommand = (command: string) => command.length <= 300 && /^[\w@./:=+\s-]+$/.test(command) && !/[\r\n]/.test(command);
const within = (root: string, target: string) => { const rel = relative(root, target); return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); };

export function validateProjectPlugin(input: WorkspaceProjectPlugin): WorkspaceProjectPlugin {
  if (!input || !safeId(input.id) || builtins.some(item => item.id === input.id) || !input.name?.trim() || input.name.length > 80
    || !input.language?.trim() || input.language.length > 40 || !input.framework?.trim() || input.framework.length > 60
    || !["node", "vue", "nuxt", "java", "spring", "python", "code"].includes(input.icon)
    || !Array.isArray(input.markers) || !input.markers.length || input.markers.length > 8 || input.markers.some(marker => typeof marker !== "string" || !safeMarker(marker))
    || (input.dependencies !== undefined && (!Array.isArray(input.dependencies) || input.dependencies.length > 8 || input.dependencies.some(value => typeof value !== "string" || !/^[\w@./-]+$/.test(value))))
    || (input.commands !== undefined && (!Array.isArray(input.commands) || input.commands.length > 20 || input.commands.some(item => !item?.name?.trim() || item.name.length > 50 || !safeCommand(item.command) || (item.port !== undefined && (!Number.isInteger(item.port) || item.port < 1 || item.port > 65535))))))
    throw new Error("项目检测插件清单无效；只接受标记文件、依赖名和单条命令，不执行插件代码");
  return { id: input.id, name: input.name.trim(), language: input.language.trim(), framework: input.framework.trim(), icon: input.icon,
    markers: [...input.markers], ...(input.dependencies ? { dependencies: [...input.dependencies] } : {}),
    ...(input.commands ? { commands: input.commands.map(item => ({ name: item.name.trim(), command: item.command.trim(), ...(item.port ? { port: item.port } : {}) })) } : {}) };
}

export async function listProjectPlugins(): Promise<WorkspaceProjectPlugin[]> {
  let names: string[] = [];
  try { names = (await readdir(pluginDir())).filter(name => /^[a-z][a-z0-9-]{1,63}\.json$/.test(name)).slice(0, 100); } catch { /* Not installed yet. */ }
  const installed: WorkspaceProjectPlugin[] = [];
  for (const name of names) {
    try {
      const path = join(pluginDir(), name);
      const info = await lstat(path);
      if (!info.isFile() || info.size > 32_000) continue;
      installed.push(validateProjectPlugin(JSON.parse(await readFile(path, "utf8")) as WorkspaceProjectPlugin));
    }
    catch { /* A broken manifest cannot break project scanning. */ }
  }
  return [...installed, ...builtins];
}
export async function installProjectPlugin(input: WorkspaceProjectPlugin): Promise<void> {
  const plugin = validateProjectPlugin(input);
  await mkdir(pluginDir(), { recursive: true });
  await writeFile(join(pluginDir(), `${plugin.id}.json`), JSON.stringify(plugin, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
}
export async function removeProjectPlugin(id: string): Promise<void> {
  if (!safeId(id) || builtins.some(item => item.id === id)) throw new Error("无法删除内置或无效的插件");
  await unlink(join(pluginDir(), `${id}.json`));
}

async function textFile(path: string, limit = 256_000): Promise<string> {
  const info = await lstat(path);
  if (!info.isFile() || info.size > limit) return "";
  const bytes = await readFile(path);
  return bytes.length <= limit ? bytes.toString("utf8") : "";
}
function packageCommand(name: string, files: Set<string>): string {
  const manager = files.has("pnpm-lock.yaml") ? "pnpm" : files.has("yarn.lock") ? "yarn" : files.has("bun.lockb") || files.has("bun.lock") ? "bun" : "npm";
  return `${manager} run ${name}`;
}
async function springPort(path: string): Promise<number | undefined> {
  const candidates = ["application.properties", "application.yml", "application.yaml"];
  const found: number[] = [];
  for (const name of candidates) {
    const content = await textFile(join(path, "src", "main", "resources", name), 64_000).catch(() => "");
    if (!content) continue;
    const properties = /^\s*server\.port\s*=\s*(\d{1,5})\s*$/m.exec(content)?.[1];
    const yaml = /^server:\s*\n(?:[ \t]+[^\n]*\n)*?[ \t]+port:\s*(\d{1,5})\s*$/m.exec(content)?.[1];
    const port = Number(properties ?? yaml);
    if (port >= 1 && port <= 65535) found.push(port);
    else if (/\bserver\.port\b|^server:\s*$/m.test(content)) return undefined;
  }
  return found.length && new Set(found).size !== 1 ? undefined : found[0] ?? 8080;
}
async function frontendPort(path: string, pluginId: string, files: Set<string>): Promise<number | undefined> {
  if (!["nuxt", "vue-vite", "vite"].includes(pluginId)) return undefined;
  const prefix = pluginId === "nuxt" ? "nuxt.config." : "vite.config.";
  const configs = [...files].filter(name => name.startsWith(prefix) && /\.(?:js|cjs|mjs|ts|mts)$/.test(name));
  if (!configs.length) return pluginId === "nuxt" ? 3000 : 5173;
  if (configs.length !== 1) return undefined;
  const content = await textFile(join(path, configs[0]!), 64_000).catch(() => "");
  const section = pluginId === "nuxt" ? "devServer" : "server";
  const block = new RegExp(`\\b${section}\\s*:\\s*\\{([\\s\\S]{0,1000}?)\\}`).exec(content)?.[1];
  if (!block) return undefined;
  const value = /\bport\s*:\s*(\d{1,5})\b/.exec(block)?.[1];
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : undefined;
}
async function projectAt(root: string, path: string, files: Set<string>, plugins: WorkspaceProjectPlugin[]): Promise<WorkspaceProject | null> {
  if (!plugins.some(plugin => plugin.markers.some(marker => files.has(marker)))) return null;
  let packageData: Record<string, unknown> | undefined;
  if (files.has("package.json")) {
    try { const parsed: unknown = JSON.parse(await textFile(join(path, "package.json"))); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) packageData = parsed as Record<string, unknown>; } catch { /* Other marker may still match. */ }
  }
  const dependencies = { ...(packageData?.dependencies && typeof packageData.dependencies === "object" ? packageData.dependencies : {}), ...(packageData?.devDependencies && typeof packageData.devDependencies === "object" ? packageData.devDependencies : {}) } as Record<string, unknown>;
  let repo = path;
  let foundGit = files.has(".git");
  while (within(root, repo) && !foundGit) {
    if (repo === root) break;
    repo = dirname(repo);
    try { const entries = await readdir(repo); if (entries.includes(".git")) foundGit = true; } catch { break; }
  }
  if (!foundGit) repo = path;
  for (const plugin of plugins) {
    if (!plugin.markers.some(marker => files.has(marker))) continue;
    if (plugin.dependencies?.length) {
      const source = plugin.id.startsWith("spring-") ? await textFile(join(path, files.has("pom.xml") ? "pom.xml" : files.has("build.gradle") ? "build.gradle" : "build.gradle.kts")) : "";
      if (!plugin.dependencies.every(dep => dep in dependencies || source.includes(dep))) continue;
    }
    const scripts = packageData?.scripts && typeof packageData.scripts === "object" && !Array.isArray(packageData.scripts) ? packageData.scripts as Record<string, unknown> : {};
    const configuredPort = await frontendPort(path, plugin.id, files);
    const commands = Object.entries(scripts).filter(([, command]) => typeof command === "string")
      .map(([name, script]) => {
        const explicit = /(?:--port(?:=|\s+)|-p\s+)(\d{1,5})/.exec(String(script))?.[1];
        const port = explicit ? Number(explicit) : ["dev", "start"].includes(name) ? configuredPort : undefined;
        return { name, command: /^[\w.:-]+$/.test(name) ? packageCommand(name, files) : "", script: String(script), ...(port && port >= 1 && port <= 65535 ? { port } : {}) };
      });
    const bootPort = plugin.id.startsWith("spring-") ? await springPort(path) : undefined;
    if (plugin.id === "spring-maven") commands.push({ name: "spring-boot:run", command: process.platform === "win32" && files.has("mvnw.cmd") ? "mvnw.cmd spring-boot:run" : files.has("mvnw") ? "./mvnw spring-boot:run" : "mvn spring-boot:run", script: "Spring Boot Maven", ...(bootPort ? { port: bootPort } : {}) });
    if (plugin.id === "spring-gradle") commands.push({ name: "bootRun", command: process.platform === "win32" && files.has("gradlew.bat") ? "gradlew.bat bootRun" : files.has("gradlew") ? "./gradlew bootRun" : "gradle bootRun", script: "Spring Boot Gradle", ...(bootPort ? { port: bootPort } : {}) });
    if (plugin.id === "python") for (const entry of ["main.py", "app.py"]) if (files.has(entry)) {
      const python = process.platform === "win32" ? "py -3" : "python3";
      commands.push({ name: entry, command: `${python} ${entry}`, script: "Python entry point" });
      try {
        const source = await textFile(join(path, entry), 64_000);
        if (/\bapp\s*=\s*FastAPI\s*\(/.test(source)) commands.push({ name: `${entry} · Uvicorn`, command: `${python} -m uvicorn ${entry.slice(0, -3)}:app --port 8000`, script: "FastAPI/Uvicorn", port: 8000 });
      } catch { /* A missing entry cannot provide a proven runtime. */ }
    }
    for (const command of plugin.commands ?? []) commands.push({ name: command.name, command: command.command, script: "Plugin manifest", ...(command.port ? { port: command.port } : {}) });
    const markerContents = await Promise.all(plugin.markers.filter(marker => files.has(marker)).map(marker => textFile(join(path, marker)).catch(() => "")));
    const runtimeConfig = plugin.id.startsWith("spring-") ? await Promise.all(["application.properties", "application.yml", "application.yaml"]
      .map(name => textFile(join(path, "src", "main", "resources", name), 64_000).catch(() => "")))
      : ["nuxt", "vue-vite", "vite"].includes(plugin.id) ? await Promise.all([...files].filter(name => /^(?:vite|nuxt)\.config\.(?:js|cjs|mjs|ts|mts)$/.test(name))
        .map(name => textFile(join(path, name), 64_000).catch(() => ""))) : [];
    const fingerprint = createHash("sha256").update(JSON.stringify({ plugin, markerContents, runtimeConfig })).digest("hex");
    // Mirror directories have no Git identity. Use the project artifact, not its Maven parent.
    const manifestName = typeof packageData?.name === "string" ? packageData.name : plugin.id === "spring-maven"
      ? /<artifactId>\s*([\w.-]+)\s*<\/artifactId>/.exec((markerContents[0] ?? "")
          .replace(/<!--[\s\S]*?-->/g, "").replace(/<parent>[\s\S]*?<\/parent>/g, "").split(/<(?:dependencies|build|profiles)>/)[0]!)?.[1] : undefined;
    return { ...(manifestName && { manifestName }), path, relativePath: relative(root, path) || ".", name: typeof packageData?.name === "string" ? packageData.name : basename(path), repositoryPath: repo,
      pluginId: plugin.id, language: plugin.language, framework: plugin.framework, icon: plugin.icon, fingerprint, commands };
  }
  return null;
}

/** Async directory walk avoids following symlinks or scanning build/dependency trees. */
export async function scanWorkspaceProjectCatalog(workspaceRoot: string): Promise<WorkspaceProjectScan> {
  const root = await realpath(workspaceRoot);
  const plugins = await listProjectPlugins();
  const queue: string[] = [root];
  const projects: WorkspaceProject[] = [];
  const repositoryPaths: string[] = [];
  let inspected = 0;
  let cursor = 0;
  while (cursor < queue.length && inspected < 15_000) {
    const current = queue[cursor++]!; inspected++;
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); } catch { continue; }
    const files = new Set(entries.map(entry => entry.name));
    // A worktree or submodule can have a .git file instead of a directory.
    if (entries.some(entry => entry.name === ".git" && (entry.isDirectory() || entry.isFile()))) repositoryPaths.push(current);
    const project = await projectAt(root, current, files, plugins);
    if (project) projects.push(project);
    for (const entry of entries) if (entry.isDirectory() && !entry.isSymbolicLink() && !skip.has(entry.name))
      queue.push(join(current, entry.name));
  }
  return { projects: projects.sort((a, b) => a.relativePath.localeCompare(b.relativePath)), repositoryPaths,
    truncated: cursor < queue.length, scannedDirectories: inspected };
}
export async function scanWorkspaceProjects(workspaceRoot: string, selectedPath?: string): Promise<WorkspaceProject[]> {
  if (!selectedPath) return (await scanWorkspaceProjectCatalog(workspaceRoot)).projects;
  // A launch re-reads only the selected recipe. Enforce the catalog's containment,
  // symlink and excluded-directory rules even when the renderer supplies the path.
  const root = await realpath(workspaceRoot);
  if (!isAbsolute(selectedPath) || !within(root, selectedPath)
    || relative(root, selectedPath).split(sep).some(part => skip.has(part))
    || await realpath(selectedPath) !== selectedPath) return [];
  const project = await projectAt(root, selectedPath, new Set(await readdir(selectedPath)), await listProjectPlugins());
  return project ? [project] : [];
}
