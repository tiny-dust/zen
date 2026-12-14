import { createServer } from "node:net";
import { createSocket } from "node:dgram";
import { createServer as createHttpServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { ManagedServiceDefinition } from "@vela/shared";
import { observeExistingManagedService, managedServicePortAvailable, probeManagedService, verifyManagedServicePortOwnership } from "./managed-services-process";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
const definition = (port: number): ManagedServiceDefinition => ({ id: "server", name: "Server", workspaceId: "w", workspaceRoot: process.cwd(), repositoryPath: process.cwd(), command: "unused", ports: [port], dependencies: [], trusted: true, sourcePolicy: "runtime" });

describe("real local service resource checks", () => {
  it("finds IPv6-only dev servers without relaxing an explicit IPv4 health check", async context => {
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ port: 0, host: "::1", ipv6Only: true }, resolve);
      });
    } catch (error) {
      if (["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes((error as NodeJS.ErrnoException).code ?? "")) return context.skip();
      throw error;
    }
    cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("missing port");
    const recipe = definition(address.port);
    expect(await probeManagedService(recipe, 300)).toBe(true);
    expect(await probeManagedService({ ...recipe, health: { type: "tcp", host: "127.0.0.1" } }, 300)).toBe(false);
  });
  it("rejects an occupied TCP port without touching its external listener", async () => {
    const server = createServer(); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address(); if (!address || typeof address === "string") throw new Error("missing port");
    expect(await managedServicePortAvailable(address.port)).toBe(false);
    expect(await probeManagedService(definition(address.port), 300)).toBe(true);
    expect(server.listening).toBe(true);
  });
  it("treats UDP listeners as conflicts for conservative numeric port recipes", async () => {
    const socket = createSocket("udp4"); await new Promise<void>(resolve => socket.bind(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>(resolve => socket.close(resolve)));
    expect(await managedServicePortAvailable(socket.address().port)).toBe(false);
  });
  it("bounds health checks even when a connected HTTP server never responds", async () => {
    const server = createHttpServer((_request, _response) => undefined);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    const address = server.address(); if (!address || typeof address === "string") throw new Error("missing port");
    const start = Date.now();
    expect(await probeManagedService({ ...definition(address.port), health: { type: "http", url: `http://127.0.0.1:${address.port}/` } }, 75)).toBe(false);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});


describe("owned listening PID verification", () => {
  it.each([
    { platform: "darwin" as const, listener: "lsof", own: "p901\nn127.0.0.1:5555\n", foreign: "p999\nn127.0.0.1:5555\n", process: "901 901 S\n999 999 S\n" },
    { platform: "linux" as const, listener: "ss", own: 'LISTEN 0 128 127.0.0.1:5555 0.0.0.0:* users:(("node",pid=901,fd=3))\n', foreign: 'LISTEN 0 128 127.0.0.1:5555 0.0.0.0:* users:(("node",pid=999,fd=3))\n', process: "901 901 S\n999 999 S\n" },
    { platform: "win32" as const, listener: "powershell.exe", own: '[{"LocalPort":5555,"OwningProcess":901}]', foreign: '[{"LocalPort":5555,"OwningProcess":999}]', process: '[{"ProcessId":901,"ParentProcessId":50},{"ProcessId":999,"ParentProcessId":50}]' },
  ])("checks actual listener PIDs against the managed group on $platform", async fixture => {
    let foreign = false;
    const exec = async (command: string, args: readonly string[]) => ({ stdout: command === fixture.listener && !args.join(" ").includes("Win32_Process") ? (foreign ? fixture.foreign : fixture.own) : fixture.process });
    expect(await verifyManagedServicePortOwnership(definition(5555), 901, new Set(), { platform: fixture.platform, exec })).toBe(true);
    foreign = true;
    expect(await verifyManagedServicePortOwnership(definition(5555), 901, new Set(), { platform: fixture.platform, exec })).toBe(false);
  });
  it("fails closed when OS listener inventory is unavailable", async () => {
    await expect(verifyManagedServicePortOwnership(definition(5555), 901, new Set(), { platform: "darwin", async exec() { throw new Error("permission denied"); } })).rejects.toThrow("permission denied");
  });
});

it("limits macOS socket inventory to the recipe's declared listening ports", async () => {
  const argsSeen: string[][] = [];
  const owned = await verifyManagedServicePortOwnership({ ...definition(5555), ports: [5555, 5556] }, 901, new Set(), {
    platform: "darwin",
    async exec(command, args) {
      if (command === "lsof") { argsSeen.push([...args]); return { stdout: "p901\nn127.0.0.1:5555\nn127.0.0.1:5556\n" }; }
      return { stdout: "901 901 S\n" };
    },
  });
  expect(owned).toBe(true);
  expect(argsSeen[0]).toContain("-iTCP:5555");
  expect(argsSeen[0]).toContain("-iTCP:5556");
});

describe("external listener source evidence", () => {
  it("accepts macOS cwd plus birth evidence and rejects missing/foreign source evidence", async () => {
    let cwd = process.cwd();
    const entry = "src/main/managed-services.test.ts";
    const commands: string[][] = [];
    const exec = async (name: string, args: readonly string[]) => {
      commands.push([name, ...args]);
      if (name === "ps") return { stdout: args.includes("args=") ? `${process.execPath} ${entry}\n` : "901 Wed Dec 9 17:00:00 2026\n" };
      if (args.includes("cwd")) return { stdout: `p901\nn${cwd}\n` };
      return { stdout: "p901\nn127.0.0.1:5555\n" };
    };
    expect(await observeExistingManagedService({ ...definition(5555), command: `node ${entry}` }, { platform: "darwin", exec })).toMatchObject({ pids: [901] });
    cwd = process.cwd() + "/definitely-missing-service-source";
    expect(await observeExistingManagedService(definition(5555), { platform: "darwin", exec })).toBeNull();
    expect(commands.some(command => command.includes("args="))).toBe(true);
  });
  it("fails closed for Windows without authoritative cwd and for OS permissions failures", async () => {
    let calls = 0;
    const exec = async () => { calls++; throw new Error("permission denied"); };
    expect(await observeExistingManagedService(definition(5555), { platform: "win32", exec })).toBeNull();
    expect(calls).toBe(0);
    expect(await observeExistingManagedService(definition(5555), { platform: "darwin", exec })).toBeNull();
    expect(calls).toBe(1);
  });
});

it("rejects a different script listening in the expected cwd", async () => {
  const exec = async (name: string, args: readonly string[]) => {
    if (name === "ps") return { stdout: args.includes("args=") ? "/usr/bin/node unrelated.js\n" : "901 Wed Dec 9 17:00:00 2026\n" };
    if (args.includes("cwd")) return { stdout: `p901\nn${process.cwd()}\n` };
    return { stdout: "p901\nn127.0.0.1:5555\n" };
  };
  expect(await observeExistingManagedService({ ...definition(5555), command: "node expected.js" }, { platform: "darwin", exec })).toBeNull();
});
