import { expect, it, vi } from "vitest";
import { createPanelDiscovery } from "./git-ipc";
import { discoverGitRepositories } from "./git-discovery";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock("./git-discovery", () => ({ discoverGitRepositories: vi.fn() }));

it("同窗同根共用进行中的扫描，旧请求完成后不清除新请求，不影响其它窗口", async () => {
  const run = createPanelDiscovery();
  const completions: Array<() => void> = [];
  const scan = vi.mocked(discoverGitRepositories).mockImplementation((root, signal) => new Promise((resolve, reject) => {
    signal!.addEventListener("abort", () => reject(signal!.reason));
    completions.push(() => resolve([{ name: root, path: root, relativePath: "." }]));
  }));
  const a = run(1, "first");
  expect(run(1, "first")).toBe(a);
  const other = run(2, "first");
  const next = run(1, "second");
  expect(await a).toEqual([]);
  expect(run(1, "second")).toBe(next);
  expect(scan).toHaveBeenCalledTimes(3);
  completions[1]!();
  completions[2]!();
  expect((await other)[0]?.name).toBe("first");
  expect((await next)[0]?.name).toBe("second");
  scan.mockRejectedValueOnce(new Error("unavailable"));
  await expect(run(1, "second")).rejects.toThrow("unavailable");
  scan.mockResolvedValueOnce([]);
  await expect(run(1, "second")).resolves.toEqual([]);
});
