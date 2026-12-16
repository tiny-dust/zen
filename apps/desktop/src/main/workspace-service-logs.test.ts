import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, open, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendServiceOutput, readServiceRedirections } from "./workspace-service-logs";
import { discoverWorkspaceLocalServices } from "./workspace-local-services";
import { scanWorkspaceProjectCatalog } from "./workspace-project-plugins";

let root: string, project: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "vela-test-output-")));
  project = join(root, "my app");
  await mkdir(project);
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function descriptor(path: string) {
  const { ino, dev } = await stat(path, { bigint: true });
  return { ino, dev, path };
}

it("keeps the launch message and recent managed output under the original cap", () => {
  let output = appendServiceOutput("", "starting\n" + "s".repeat(20_000));
  output = appendServiceOutput(output, "r".repeat(23_000) + "\nhealthy");
  expect(output.length).toBeLessThanOrEqual(16_000);
  expect(output).toMatch(/^starting\n/);
  expect(output).toMatch(/\nhealthy$/);
  expect(output.match(/…/g)).toHaveLength(1);
});

it("skips invalid process identifiers before probing the OS", async () => {
  const inspect = vi.fn();
  await expect(readServiceRedirections(project, -1, inspect)).resolves.toMatchObject({ source: "unavailable" });
  expect(inspect).not.toHaveBeenCalled();
});

describe.skipIf(process.platform === "win32")("on-demand redirected listener output", () => {
  it("samples startup and latest output only, removes color codes and masks credentials", async () => {
    const path = join(project, "worker.log");
    await writeFile(path, "\x1b[32mstarted\x1b[0m\nAuthorization: Bearer abc\n" + "hello\n".repeat(5000) + "token=xyz\nready\n");
    const fd = await descriptor(path);
    const result = await readServiceRedirections(project, 42, async () => [fd, fd]);
    expect(result.source).toBe("file");
    expect(result.text.length).toBeLessThanOrEqual(16_000);
    expect(result.text).toMatch(/^started\n/);
    expect(result.text).toMatch(/ready\n$/);
    expect(result.text).not.toMatch(/abc|xyz|\x1b/);
  });

  it("declines rotated, out-of-scope, hidden, linked, binary, key-bearing and non-log files", async () => {
    const log = join(project, "service.log");
    const target = join(root, "outside.log");
    const hidden = join(project, ".secret.log");
    const binary = join(project, "data.log");
    const key = join(project, "private.log");
    const config = join(project, "config.json");
    const linked = join(project, "linked.log");
    for (const path of [log, target, hidden, config]) await writeFile(path, "private");
    await writeFile(binary, "x\0x");
    await writeFile(key, "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----");
    await symlink(target, linked);
    const fds = await Promise.all([target, hidden, linked, binary, config, key].map(descriptor));
    const rotated = { ...await descriptor(log), ino: 0n };
    await expect(readServiceRedirections(project, 42, async () => [...fds, rotated]))
      .resolves.toEqual({ source: "unavailable", text: "" });
  });

  it.skipIf(process.platform !== "darwin")("discovers the live nested service and its redirected startup log together", async () => {
    await mkdir(join(root, ".git"));
    const app = join(root, "api");
    await mkdir(app);
    await writeFile(join(app, "package.json"), JSON.stringify({ scripts: { start: "node server.cjs" } }));
    await writeFile(join(app, "server.cjs"), [
      "const s = require('node:net').createServer();",
      "s.listen(0,'127.0.0.1',()=>{console.log('listening');console.error(s.address().port)});",
      "process.stdin.resume().on('end',()=>s.close())",
    ].join("\n"));
    const file = await open(join(app, "server.log"), "w");
    const child = spawn(process.execPath, ["api/server.cjs"], { cwd: root, stdio: ["pipe", file.fd, "pipe"] });
    try {
      const [message] = await once(child.stderr!, "data");
      const scan = await scanWorkspaceProjectCatalog(root);
      const rows = await discoverWorkspaceLocalServices(scan.projects);
      expect(rows).toEqual([{ projectPath: app, pids: [child.pid], ports: [Number(message)], command: "npm run start" }]);
      await expect(readServiceRedirections(app, child.pid!)).resolves.toEqual({ source: "file", text: "listening\n" });
    } finally {
      child.stdin!.end();
      await file.close();
    }
  });

  it("reads only actual redirected stdout from a disposable child", async () => {
    const file = await open(join(project, "output.log"), "w");
    const child = spawn(process.execPath, ["-e", "console.log('server ready'); console.error('ok'); process.stdin.resume()"],
      { cwd: project, stdio: ["pipe", file.fd, "pipe"] });
    try {
      await once(child.stderr!, "data");
      await expect(readServiceRedirections(project, child.pid!)).resolves.toEqual({ source: "file", text: "server ready\n" });
    } finally {
      child.stdin!.end();
      await file.close();
    }
  });
});
