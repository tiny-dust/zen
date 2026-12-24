// 在 apps/desktop 运行 vitest bench --run --reporter=verbose src/main/git-status.bench.ts。
// 直接调用已注册的 IPC 处理函数，保留真实 Git 子进程与文件读取，仅替换计数步骤。
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import type { GitFileChange, GitStatus } from "@vela/shared";
import { git } from "./git-exec";
import { registerGitQueryIpc } from "./git-ipc-query";

const harness = vi.hoisted(() => ({
  baseline: false,
  handlers: new Map<string, (event: null, cwd: string) => Promise<GitStatus | null>>(),
}));
vi.mock("electron", () => ({ ipcMain: { handle: harness.handlers.set.bind(harness.handlers) } }));
vi.mock("./git-worktrees", () => ({ listRepoWorktrees: vi.fn() }));
vi.mock(import("./git-untracked-lines"), async (load) => {
  const current = await load();
  return {
    async populateUntrackedLines(cwd: string, files: GitFileChange[]) {
      if (!harness.baseline) return current.populateUntrackedLines(cwd, files);
      // 原实现逐个读取完整文件，按 LF 拆行后才限制行数。
      for (const file of files) {
        if (!file.untracked) continue;
        const rows = (await readFile(resolve(cwd, file.path), "utf8")).split("\n");
        if (rows.at(-1) === "") rows.pop();
        file.add = Math.min(rows.length, 2000);
      }
    },
  };
});
registerGitQueryIpc();

for (const [name, count, bytes] of [
  ["empty", 0, 0],
  ["256 × 4 KiB", 256, 4096],
  ["4 × 8 MiB", 4, 8 * 1024 * 1024],
  ["16 × 8 MiB", 16, 8 * 1024 * 1024],
] as const) {
  it(name, { timeout: 60_000 }, async ({ bench }) => {
    const cwd = await mkdtemp(join(tmpdir(), "vela-status-bench-"));
    try {
      await git(cwd, ["init", "-q", "-b", "main"]);
      const body = ("x".repeat(63) + "\n").repeat(bytes / 64);
      for (let i = 0; i < count; i++) await writeFile(join(cwd, i + ".txt"), body);

      async function query(baseline: boolean) {
        harness.baseline = baseline;
        const result = await harness.handlers.get("git:status")!(null, cwd);
        if (result?.files.length !== count) throw new Error("Incomplete Git status");
        return result;
      }
      const status = await query(false);
      expect(status).toEqual(await query(true));
      expect(status.files.every(file => file.untracked && file.add === Math.min(bytes / 64, 2000))).toBe(true);
      const results = await bench.compare(
        bench("serial", async () => { await query(true); }),
        bench("bounded", async () => { await query(false); }),
        { time: 1, iterations: 11, warmupTime: 1, warmupIterations: 2 },
      );
      const before = results.get("serial").latency.p50;
      const after = results.get("bounded").latency.p50;
      console.log(`${name} p50: ${before.toFixed(2)} → ${after.toFixed(2)} ms (${(before / after).toFixed(2)}×)`);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}
