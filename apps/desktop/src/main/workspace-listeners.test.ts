import { createServer } from "node:net";
import { realpath } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { listWorkspaceListeners, posixTcpOwners } from "./workspace-listeners";

describe("workspace listener snapshots", () => {
  it("allows the repository root without inspecting unrelated sibling processes", async () => {
    const linuxArgv = vi.fn(async () => ["node", "apps/service/server.js"]);
    const rows = await listWorkspaceListeners(["/repo/apps/service"], {
      platform: "linux",
      repositoryRoots: new Set(["/repo"]),
      exec: async () => ({ stdout: 'LISTEN 0 128 *:8000 *:* users:(("node",pid=31,fd=1),("node",pid=32,fd=1))' }),
      linuxCwd: async pid => pid === 31 ? "/repo" : "/repo/another",
      linuxArgv,
    });
    expect(rows.map(row => row.pid)).toEqual([31]);
    expect(linuxArgv).toHaveBeenCalledTimes(1);
  });
  it("reads no local process information for an empty catalog", async () => {
    const exec = vi.fn();
    expect(await listWorkspaceListeners([], { exec })).toEqual([]);
    expect(exec).not.toHaveBeenCalled();
  });

  it("batches macOS inspection, scopes argv to matching directories and deduplicates dual-stack ports", async () => {
    const exec = vi.fn(async (command: string, args: readonly string[]) => {
      if (command === "ps") return { stdout: "   15 /My Tools/bin/node /my app/node_modules/vite/bin/vite.js --port 8080\n 17 java -cp classes app.Main\n" };
      if (args.includes("cwd")) return { stdout: "p15\ncnode\nfcwd\nn/my app\np16\ncnode\nn/my app2\np17\ncjava\nn/my app/ota-server\n" };
      return { stdout: "p15\nf10\nn*:8081\nf11\nn[::1]:8080\nn127.0.0.1:8080\np16\nn*:7777\np17\nn*:8080\n" };
    });
    const rows = await listWorkspaceListeners(["/my app"], { platform: "darwin", exec });
    expect(rows).toEqual([
      { pid: 15, cwd: "/my app", ports: [8080, 8081], argv: ["/My Tools/bin/node", "/my app/node_modules/vite/bin/vite.js", "--port", "8080"] },
      { pid: 17, cwd: "/my app/ota-server", ports: [8080], argv: ["java", "-cp", "classes", "app.Main"] },
    ]);
    expect(exec).toHaveBeenCalledTimes(3);
    expect(exec.mock.calls[0]?.[1]).toContain("-sTCP:LISTEN");
    expect(exec.mock.calls[2]?.[1]).toEqual(expect.arrayContaining(["-ww", "15,17"]));
  });

  it("falls back to the executable from lsof for visible macOS processes if ps is restricted", async () => {
    const rows = await listWorkspaceListeners(["/app"], { platform: "darwin", async exec(name, args) {
      if (name === "ps") throw new Error("access denied");
      return { stdout: args.includes("cwd") ? "p4\ncjava\nn/app\np5\nn/app\n" : "p4\nn*:9100\np5\nn*:9101\n" };
    } });
    expect(rows).toEqual([{ pid: 4, ports: [9100], cwd: "/app", argv: ["java"] }]);
  });

  it("handles Linux shared ports, hidden owners and a disappearing process without reading foreign arguments", async () => {
    const linuxArgv = vi.fn(async () => ["node", "./dev.js"]);
    const rows = await listWorkspaceListeners(["/app"], {
      platform: "linux",
      exec: async () => ({ stdout: [
        'LISTEN 0 128 *:8800 *:* users:(("node",pid=51,fd=1),("node",pid=52,fd=1))',
        'LISTEN 0 128 [::]:8801 [::]:* users:(("java",pid=53,fd=2))',
        'LISTEN 0 128 *:8802 *:* users:(("node",pid=54,fd=3))',
        "LISTEN 0 128 *:8803 *:*",
      ].join("\n") }),
      async linuxCwd(pid) {
        if (pid === 53) throw new Error("process no longer exists");
        return pid === 54 ? "/sibling" : "/app";
      },
      linuxArgv,
    });
    expect(rows.map(row => [row.pid, row.ports])).toEqual([[51, [8800]], [52, [8800]]]);
    expect(linuxArgv).toHaveBeenCalledTimes(2);
    await expect(posixTcpOwners("linux", async () => ({ stdout: "LISTEN 0 128 *:8803 *:*" }), new Set([8803])))
      .rejects.toThrow("identity is unavailable");
  });

  it("can use lsof on Linux when ss is missing", async () => {
    const rows = await listWorkspaceListeners(["/app"], {
      platform: "linux",
      async exec(command) {
        if (command === "ss") throw new Error("missing");
        return { stdout: "p71\nn[::1]:5173\n" };
      },
      linuxCwd: async () => "/app",
      linuxArgv: async () => ["node", "./vite.js"],
    });
    expect(rows).toEqual([{ pid: 71, ports: [5173], cwd: "/app", argv: ["node", "./vite.js"] }]);
  });

  it("requires absolute Windows project evidence, including quoted paths and Java classpaths", async () => {
    const node = '"C:\\Program Files\\node.exe" "D:\\my app\\node_modules\\vite\\bin\\vite.js"';
    const cp = "c:\\lib;d:\\my app\\target\\classes;C:\\other";
    const exec = vi.fn(async () => ({ stdout: "\uFEFF" + JSON.stringify([
      { pid: 31, ports: [4200, 4200], args: node },
      { pid: 32, ports: [5500], args: `java.exe -cp "${cp}" app.Main` },
      { pid: 33, ports: [4100], args: 'node.exe "D:\\my app2\\index.js"' },
      { pid: 34, ports: [9001], args: "node app.js" },
      { pid: 35, ports: [5050], args: null },
    ]) }));
    const rows = await listWorkspaceListeners(["D:\\my app"], { platform: "win32", exec });
    expect(rows).toEqual([
      { pid: 31, ports: [4200], argv: ["C:\\Program Files\\node.exe", "D:\\my app\\node_modules\\vite\\bin\\vite.js"] },
      { pid: 32, ports: [5500], argv: ["java.exe", "-cp", cp, "app.Main"] },
    ]);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it.each(["linux", "darwin", "win32"] as const)("sanitizes whole-inventory errors on %s", async platform => {
    await expect(listWorkspaceListeners([platform === "win32" ? "C:\\project" : "/project"], {
      platform, async exec() { throw new Error("private command output"); },
    })).rejects.toThrow(/^Local service detection is unavailable\.$/);
  });

  it.skipIf(process.platform !== "darwin")("observes an actual macOS TCP listener without connecting to it", async () => {
    const connection = vi.fn();
    const server = createServer(connection);
    await new Promise<void>((resolve, reject) => {
      server.on("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing port");
      const rows = await listWorkspaceListeners([await realpath(process.cwd())]);
      expect(rows.find(row => row.pid === process.pid)?.ports).toContain(address.port);
      expect(connection).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
