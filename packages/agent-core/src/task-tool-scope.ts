import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import type { AgentSessionConfig } from "./agent-config";

type TaskScope = NonNullable<AgentSessionConfig["taskScope"]>;

export function taskAllowsTool(scope: TaskScope, name: string, native: boolean): boolean {
  // MCP, desktop control, skills and unscoped recursive search cannot be
  // confined by a directory grant. Approval or a full-access setting cannot add them.
  switch (name) {
    // A native task explicitly granted shell still uses Vela's existing command
    // approval. We can bind its starting directory, not constrain arbitrary code.
    case "runTerminal": return native && scope.paths.length > 0 && scope.tools.includes("shell");
    case "updateTasks": return true;
    case "readFile":
    case "listDir": return scope.paths.length > 0 && scope.tools.includes("read");
    case "editFile":
    case "writeFile": return scope.paths.length > 0 && scope.tools.includes("file_write");
    case "webSearch":
    case "webFetch": return scope.tools.includes("web");
    default: return false;
  }
}

function contains(parent: string, target: string): boolean {
  const rel = relative(parent, target);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Verify the exact path used by the tools, including missing leaves and dangling links. */
export async function assertTaskPath(scope: TaskScope | undefined, absolute: string): Promise<void> {
  if (!scope) return;
  const target = resolve(absolute);
  for (const root of scope.paths) {
    if (!isAbsolute(root) || !contains(root, target)) continue;
    const base = await realpath(root);
    // The host grants canonical roots. A replaced root must not silently grant
    // a new directory via a symlink or Windows junction.
    if (base !== resolve(root)) continue;
    let cursor = target;
    // Walk back to an existing ancestor. realpath on a broken link must fail
    // closed, since creating the target could otherwise escape the grant.
    for (;;) {
      let stat;
      try {
        stat = await lstat(cursor);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(cursor) === cursor) throw error;
        cursor = dirname(cursor);
        continue;
      }
      const physical = await realpath(cursor);
      if (!contains(base, physical)) break;
      if (stat.isSymbolicLink()) stat = await lstat(physical);
      if (!(stat.isFile() && stat.nlink > 1)) return;
      break;
    }
  }
  throw new Error("该路径不在任务授权目录内，或指向未授权的文件");
}
