import { readFile, readdir, realpath, lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ManagedServiceDefinition, ManagedServiceInstance } from "@vela/shared";

/** Recipes stay single commands. Process arguments are inspected locally and never logged. */
export function managedServiceCommandWords(command: string): string[] | null {
  if (/[\r\n;&|`<>]/.test(command)) return null;
  const words: string[] = [];
  const pattern = /"([^"\n]*)"|'([^'\n]*)'|([^\s"']+)/gy;
  let offset = 0;
  while (offset < command.length) {
    if (/\s/.test(command[offset]!)) { offset++; continue; }
    pattern.lastIndex = offset;
    const match = pattern.exec(command); if (!match) return null;
    words.push(match[1] ?? match[2] ?? match[3]!); offset = pattern.lastIndex;
  }
  return words;
}
const within = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
async function viteRuntimePath(path: string): Promise<{ path: string; exists: boolean }> {
  let parent = path;
  // Dependency upgrades may remove an entry while its dev server continues to run.
  // Resolve every surviving ancestor so missing suffixes cannot hide an existing symlink.
  while (true) {
    try { return { path: resolve(await realpath(parent), relative(parent, path)), exists: parent === path }; }
    catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
      const next = dirname(parent); if (next === parent) throw error; parent = next;
    }
  }
}
async function recipeWords(definition: ManagedServiceDefinition, cwd: string): Promise<string[] | null> {
  let words = managedServiceCommandWords(definition.command);
  if (!words?.length) return null;
  if (["pnpm", "npm", "yarn", "bun"].includes(basename(words[0]!))) {
    words.shift(); if (words[0] === "run") words.shift();
    const script = words.shift(); if (script !== "dev" && script !== "start") return null;
    const contents: unknown = JSON.parse(await readFile(resolve(cwd, "package.json"), "utf8"));
    if (!contents || typeof contents !== "object" || !("scripts" in contents) || !contents.scripts || typeof contents.scripts !== "object") return null;
    const value: unknown = Reflect.get(contents.scripts, script);
    if (typeof value !== "string" || Reflect.get(contents.scripts, `pre${script}`) || Reflect.get(contents.scripts, `post${script}`)) return null;
    const actual = managedServiceCommandWords(value); if (!actual) return null;
    words = [...actual, ...words];
  }
  return words;
}
async function springApplication(cwd: string): Promise<string | null> {
  const source = resolve(cwd, "src/main/java");
  const files = await readdir(source, { recursive: true });
  if (files.length > 10000) return null;
  const matches: string[] = [];
  for (const file of files) {
    if (!file.endsWith("Application.java")) continue;
    const text = await readFile(resolve(source, file), "utf8");
    if (!/@SpringBootApplication\b/.test(text) || !/static\s+void\s+main\s*\(/.test(text)) continue;
    const pkg = /\bpackage\s+([\w.]+)\s*;/.exec(text)?.[1];
    if (pkg) matches.push(`${pkg}.${basename(file, ".java")}`);
  }
  return matches.length === 1 ? matches[0]! : null;
}
export interface ManagedServiceRuntimeIdentity { identity: string; version?: ManagedServiceInstance["version"] }
/** Positive runtime-entry evidence, in addition to cwd/ports. Unknown launchers fail closed. */
export async function managedServiceRuntimeIdentity(
  definition: ManagedServiceDefinition, cwd: string, processWords: string[],
  readManifest: (jar: string) => Promise<string>,
): Promise<ManagedServiceRuntimeIdentity | null> {
  const expected = await recipeWords(definition, cwd); if (!expected?.length || !processWords.length) return null;
  const launcher = basename(expected[0]!).replace(/\.(?:cmd|bat)$/i, "");
  const executable = basename(processWords[0]!).replace(/\.exe$/, "");
  const repository = await realpath(definition.repositoryPath);
  if (["mvn", "mvnw", "gradle", "gradlew"].includes(launcher)) {
    const maven = launcher === "mvn" || launcher === "mvnw";
    if (!(maven ? expected.includes("spring-boot:run") : expected.includes("bootRun")) || executable !== "java") return null;
    const application = await springApplication(cwd); if (!application) return null;
    const classpathIndex = processWords.findIndex(word => ["-cp", "-classpath", "--class-path"].includes(word));
    if (classpathIndex >= 0) {
      const classpath = processWords[classpathIndex + 1];
      const main = processWords[classpathIndex + 2];
      if (!classpath || main !== application) return null;
      const classes = await realpath(resolve(cwd, maven ? "target/classes" : "build/classes/java/main"));
      let found = false;
      for (const path of classpath.split(sep === "\\" ? ";" : ":")) {
        try { if (await realpath(resolve(cwd, path)) === classes) found = true; } catch { /* Missing optional entries do not prove application identity. */ }
      }
      if (!found) return null;
      return { identity: JSON.stringify({ application, classes }), version: { error: "已有进程使用编译产物，无法确认当前源码版本" } };
    }
    const jarIndex = processWords.indexOf("-jar"); const argument = processWords[jarIndex + 1];
    if (jarIndex < 0 || !argument) return null;
    const jar = await realpath(resolve(cwd, argument));
    if (maven) {
      const pom = (await readFile(resolve(cwd, "pom.xml"), "utf8")).replace(/<parent>[\s\S]*?<\/parent>/g, "");
      const artifact = /<artifactId>\s*([^<]+)\s*<\/artifactId>/.exec(pom)?.[1]?.trim();
      if (!artifact || !basename(jar).startsWith(`${artifact}-`) || !jar.endsWith(".jar")) return null;
    } else if (!within(resolve(cwd, "build/libs"), jar) || !jar.endsWith(".jar")) return null;
    const manifest = (await readManifest(jar)).replace(/\r\n /g, "").replace(/\n /g, "");
    if (!manifest.split(/\r?\n/).some(line => line === `Start-Class: ${application}`)) return null;
    return { identity: JSON.stringify({ application, jar }), version: { error: within(repository, jar) ? "已有进程使用编译产物，无法确认当前源码版本" : "已有进程使用外部构建产物，无法确认当前源码版本" } };
  }
  if (launcher === "python3" || launcher === "py") {
    if (!/^python(?:\d+(?:\.\d+)?)?$/.test(executable) && executable !== "py") return null;
    const moduleIndex = expected.indexOf("-m");
    if (moduleIndex < 0 || expected[moduleIndex + 1] !== "uvicorn") return null;
    const target = expected[moduleIndex + 2];
    const portIndex = expected.indexOf("--port");
    const port = expected[portIndex + 1];
    if (!target || !/^(?:main|app):app$/.test(target) || portIndex < 0 || !port || !/^\d+$/.test(port) || !definition.ports.includes(Number(port))) return null;
    const actualModule = processWords.indexOf("-m");
    const actualPort = processWords.indexOf("--port");
    if (actualModule < 0 || processWords[actualModule + 1] !== "uvicorn" || processWords[actualModule + 2] !== target
      || actualPort < 0 || processWords[actualPort + 1] !== port) return null;
    const entry = await realpath(resolve(cwd, `${target.split(":")[0]}.py`));
    const entryInfo = await lstat(entry);
    if (!entryInfo.isFile() || entryInfo.size > 64_000) return null;
    const source = await readFile(entry, "utf8");
    if (!within(repository, entry) || source.length > 64_000 || !/\bapp\s*=\s*FastAPI\s*\(/.test(source)) return null;
    return { identity: JSON.stringify({ entry, target, port }) };
  }
  if (!["node", "nodejs"].includes(executable) && await realpath(processWords[0]!).catch(() => "") !== await realpath(process.execPath)) return null;
  const actualEntry = processWords[1]; if (!actualEntry || actualEntry.startsWith("-")) return null;
  if (launcher === "node" || launcher === "nodejs") {
    const entry = expected[1]; if (!entry || entry.startsWith("-")) return null;
    const wanted = await realpath(resolve(cwd, entry));
    const actual = await realpath(resolve(cwd, actualEntry));
    return actual === wanted && within(repository, wanted) ? { identity: wanted } : null;
  }
  const isVite = launcher === "vite" && !["build", "preview"].includes(expected[1] ?? "");
  const isVp = launcher === "vp" && expected[1] === "dev";
  if (!isVite && !isVp) return null;
  const runtime = await viteRuntimePath(resolve(cwd, actualEntry));
  const actual = runtime.path;
  const normalized = actual.split(sep).join("/");
  const matchesVite = normalized.endsWith("/node_modules/vite/bin/vite.js");
  const matchesVp = normalized.endsWith("/node_modules/@voidzero-dev/vite-plus-core/dist/vite/node/cli.js");
  if (!within(resolve(repository, "node_modules"), actual) || !(isVp ? matchesVp : matchesVite || matchesVp)) return null;
  if (["build", "preview"].includes(processWords[2] ?? "")) return null;
  return { identity: actual, ...(!runtime.exists ? { version: { error: "已有进程的运行入口已变化，无法确认当前源码版本" } } : {}) };
}
