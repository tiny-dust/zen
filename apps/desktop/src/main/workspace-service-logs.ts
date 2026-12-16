import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, readFile, readlink, realpath, stat } from "node:fs/promises";
import { relative } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import type { WorkspaceLocalServiceLog } from "@vela/shared";
import { inside } from "./workspace-repository-state";

const outputLimit = 16_000;
const startupLimit = 4_000;
const gap = "\n[…]\n";
const recentLimit = outputLimit - startupLimit - gap.length;

/** Preserve launch diagnostics even once subsequent output would evict the whole startup. */
export function appendServiceOutput(previous: string, chunk: string): string {
  const output = previous + chunk;
  if (output.length <= outputLimit) return output;
  return output.slice(0, startupLimit) + gap + output.slice(-recentLimit);
}

interface Redirection {
  path: string;
  ino: bigint;
  dev: bigint;
}

const exec = promisify(execFile);
async function outputFiles(pid: number): Promise<Redirection[]> {
  if (process.platform === "linux") {
    const files: Redirection[] = [];
    for (const fd of [1, 2]) {
      try {
        const file = "/proc/" + pid + "/fd/" + fd;
        const flags = /^flags:\s+([0-7]+)$/m.exec(await readFile("/proc/" + pid + "/fdinfo/" + fd, "utf8"))?.[1];
        if (!flags || !(parseInt(flags, 8) & (constants.O_WRONLY | constants.O_RDWR))) continue;
        const info = await stat(file, { bigint: true });
        if (info.isFile()) files.push({ path: await readlink(file), ino: info.ino, dev: info.dev });
      } catch { /* Closed or inaccessible descriptor. */ }
    }
    return files;
  }
  // Windows CIM has no reliable output descriptor. Never attempt to read a console or pipe.
  if (process.platform !== "darwin") return [];
  const { stdout } = await exec("lsof", ["-nP", "-a", "-p", String(pid), "-d", "1,2", "-F0pfaDint"],
    { timeout: 2000, maxBuffer: 64 * 1024 });
  // NUL-delimited output preserves filenames with whitespace and embedded newlines.
  const files: Redirection[] = [];
  for (const line of stdout.split("\0\n")) {
    const fields = new Map(line.split("\0").map(field => [field[0], field.slice(1)]));
    const path = fields.get("n");
    const dev = fields.get("D");
    const ino = fields.get("i");
    if (!path || !dev || !ino || !["1", "2"].includes(fields.get("f") ?? "")
      || fields.get("t") !== "REG" || !["w", "u"].includes(fields.get("a") ?? "")) continue;
    files.push({ path, ino: BigInt(ino), dev: BigInt(dev) });
  }
  return files;
}

function displayText(bytes: Buffer) {
  if (bytes.includes(0)) throw new Error("Binary data");
  const text = stripVTControlCharacters(bytes.toString("utf8"));
  if (/-----(?:BEGIN|END) [^\n]*KEY-----/i.test(text)) throw new Error("Sensitive data");
  return text.split("\n").map(line =>
    /(?:authorization|cookie|bearer|password|passwd|secret|token|api[_-]?key|private[_-]?key|:\/\/[^\s/@]+@|sk-[\w-]{12,})/i.test(line)
      ? "[…]" : line).join("\n");
}

async function sampleOutput(projectPath: string, file: Redirection) {
  const { path } = file;
  if (!inside(projectPath, path) || !/\.(?:log|out|err)$/i.test(path)
    || relative(projectPath, path).split("/").some(part => part.startsWith("."))
    || await realpath(path) !== path) return;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    // Bind the actual opened regular file to the OS descriptor, including after rotation.
    if (!info.isFile() || info.dev !== file.dev || info.ino !== file.ino || info.nlink !== 1n
      || info.uid !== BigInt(process.getuid!()) || await realpath(path) !== path) return;
    const size = Number(info.size);
    async function read(offset: number, length: number) {
      const bytes = Buffer.alloc(length);
      const { bytesRead } = await handle.read(bytes, 0, length, offset);
      return displayText(bytes.subarray(0, bytesRead));
    }
    if (size <= outputLimit) return await read(0, size);
    const first = await read(0, startupLimit);
    const last = await read(size - recentLimit, recentLimit);
    // Drop partial lines where a split could separate a sensitive value from its label.
    return first.slice(0, first.lastIndexOf("\n") + 1) + gap + last.replace(/^[^\n]*/, "");
  } finally { await handle.close(); }
}

/** Only called after the host has matched this PID to this canonical project. No log directory crawl. */
export async function readServiceRedirections(
  projectPath: string, pid: number, inspect = outputFiles,
): Promise<WorkspaceLocalServiceLog> {
  const unavailable = { source: "unavailable", text: "" } as const;
  if (!Number.isSafeInteger(pid) || pid < 1 || !process.getuid) return unavailable;
  const seen = new Set<string>();
  const text: string[] = [];
  for (const file of await inspect(pid).catch(() => [])) {
    if (seen.has(file.path)) continue;
    const value = await sampleOutput(projectPath, file).catch(() => undefined);
    if (value === undefined) continue;
    seen.add(file.path);
    text.push(value);
  }
  return text.length ? { source: "file", text: text.join("\n") } : unavailable;
}
