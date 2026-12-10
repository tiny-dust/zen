import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { promisify } from "node:util";
const exec = promisify(execFile);
export interface RepoSnapshot {
  path: string;
  branch: string;
  head: string;
  dirtyFiles: string[];
  hashes: Map<string, string>;
}
export function repositoryId(path: string): string {
  return createHash("sha256").update(path).digest("hex").slice(0, 24);
}
export function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  );
}
export function overlaps(a: string, b: string): boolean {
  return inside(a, b) || inside(b, a);
}
export async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await canonical(parent), basename(path));
  }
}
async function gitRead(cwd: string, args: string[]): Promise<string> {
  return (
    await exec("git", args, {
      cwd,
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    })
  ).stdout;
}
async function hashFile(path: string): Promise<string> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return "directory";
    if (info.size > 16 * 1024 * 1024)
      return `large:${info.size}:${info.mtimeMs}`;
    return createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}
export async function repoAt(path: string): Promise<string | null> {
  let dir = path;
  while (!(await stat(dir).catch(() => null))?.isDirectory()) {
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  try {
    return await canonical(
      (await gitRead(dir, ["rev-parse", "--show-toplevel"])).trim(),
    );
  } catch {
    return null;
  }
}
export async function snapshot(
  path: string,
  targets: string[] = [],
): Promise<RepoSnapshot> {
  const raw = await gitRead(path, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  const entries = raw.split("\0");
  const dirtyFiles: string[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (entry.length < 4) continue;
    dirtyFiles.push(entry.slice(3));
    if (/R|C/.test(entry.slice(0, 2))) {
      // Porcelain -z gives destination then source. A rename is one change with two paths.
      const previousPath = entries[++index];
      if (entry.slice(0, 2).includes("R") && previousPath) dirtyFiles.push(previousPath);
    }
  }
  if (dirtyFiles.length > 2000)
    throw new Error("仓库改动过多，无法安全核对；请先整理改动");
  const [branch, head] = await Promise.all([
    gitRead(path, ["symbolic-ref", "--short", "HEAD"]).catch(() => "HEAD"),
    gitRead(path, ["rev-parse", "--verify", "HEAD"]).catch(() => ""),
  ]);
  const hashes = new Map<string, string>();
  for (const file of new Set([
    ...dirtyFiles,
    ...targets
      .filter((item) => inside(path, item))
      .map((item) => relative(path, item)),
  ])) {
    const target = resolve(path, file);
    if (!inside(path, target)) throw new Error("Git文件路径超出仓库范围");
    hashes.set(file, await hashFile(target));
  }
  return { path, branch: branch.trim(), head: head.trim(), dirtyFiles, hashes };
}
