import { describe, expect, it } from "vitest";
import type { WorkspaceProject } from "@vela/shared";
import { launcherListeners, matchWorkspaceListeners } from "./workspace-local-services";

function project(path: string, pluginId: string, scripts: Record<string, string>): WorkspaceProject {
  return {
    name: "app", relativePath: ".", language: "", framework: "", icon: "code", path, repositoryPath: path, pluginId,
    commands: Object.entries(scripts).map(([name, script]) => ({ name, command: "npm run " + name, script })),
  };
}
function spring(path: string): WorkspaceProject {
  return { ...project(path, "spring-maven", {}), commands: [{ name: "spring-boot:run", command: "mvn spring-boot:run", port: 8080 }] };
}

describe("read-only workspace listener matching", () => {
  it("uses the nested entry when starting services from a parent repository", () => {
    const repo = project("/workspace", "node", { dev: "node start.js" });
    const app = project("/workspace/inspector", "node", { dev: "cross-env NODE_ENV=dev tsx watch src/index.ts" });
    const auth = spring("/workspace/apps/auth");
    const listeners = [
      { pid: 60, cwd: repo.path, ports: [4001], argv: ["node", "--import", "tsx", "inspector/src/index.ts"] },
      { pid: 61, cwd: repo.path, ports: [4002], argv: ["java", "-jar", "apps/auth/target/auth.jar"] },
      { pid: 62, cwd: app.path, ports: [4003], argv: ["java", "-jar", "../apps/auth/target/auth.jar"] },
    ];
    expect(matchWorkspaceListeners([app, auth, repo], listeners, "linux")).toEqual([
      { projectPath: app.path, command: "npm run dev", pids: [60], ports: [4001] },
      { projectPath: auth.path, command: "mvn spring-boot:run", pids: [61], ports: [4002] },
    ]);
  });

  it("distinguishes two matching dev scripts by their explicit ports", () => {
    const web = project("/workspace/web", "vite", { console: "cross-env MODE=test vite --port 3001", docs: "vite --port=3002" });
    web.commands[0]!.port = 3001;
    web.commands[1]!.port = 3002;
    const rows = [3001, 3002, 3003].map(port => ({
      pid: port, cwd: web.path, ports: [port], argv: ["node", web.path + "/node_modules/vite/bin/vite.js"],
    }));
    expect(matchWorkspaceListeners([web], rows, "darwin").map(row => row.command)).toEqual(["npm run console", "npm run docs", undefined]);
  });

  it("locates Node entry files without a declared port, merging workers and not disclosing arguments", () => {
    const app = project("/work/inspector", "node", { start: "node server.mjs", test: "node test.mjs" });
    const rows = [70, 71].map(pid => ({ pid, ports: [8099, 8100], cwd: app.path, argv: ["node", app.path + "/server.mjs", "--token=private"] }));
    expect(matchWorkspaceListeners([app], rows, "linux")).toEqual([
      { projectPath: app.path, command: "npm run start", ports: [8099, 8100], pids: [70, 71] },
    ]);
    expect(matchWorkspaceListeners([app], [], "linux")).toEqual([]);
  });

  it.each([
    ["vite", "vite", "vite/bin/vite.js", ""],
    ["vue-vite", "vp dev", "@voidzero-dev/vite-plus-core/dist/vite/node/cli.js", "dev"],
    ["nuxt", "nuxt dev", "nuxt/bin/nuxt.mjs", "dev"],
    ["nuxt", "nuxt preview", "nuxt/bin/nuxt.mjs", "preview"],
  ])("identifies %s scripts by runtime and subcommand, even on another port", (plugin, script, binary, mode) => {
    const app = project("/work/client", plugin, { dev: script.split(" ")[0] + (plugin === "vite" ? "" : " dev"), preview: script.split(" ")[0] + " preview" });
    app.commands[0]!.port = 5173;
    const argv = ["node", app.path + "/node_modules/" + binary, mode, "--port", "6000"].filter(Boolean);
    expect(matchWorkspaceListeners([app], [{ pid: 42, cwd: app.path, ports: [6000], argv }], "darwin")).toEqual([
      { projectPath: app.path, command: mode === "preview" ? "npm run preview" : "npm run dev", ports: [6000], pids: [42] },
    ]);
  });

  it("attributes a hoisted dev tool to the package running it and ignores a sibling tool", () => {
    const root = project("/repo", "node", { dev: "vite" });
    const app = project("/repo/packages/web", "vite", { dev: "vite" });
    const sibling = project("/repo/packages/web2", "vite", { dev: "vite" });
    const rows = [root, sibling].map((tool, i) => ({
      pid: i + 1, cwd: app.path, ports: [6000 + i], argv: ["node", tool.path + "/node_modules/vite/bin/vite.js"],
    }));
    expect(matchWorkspaceListeners([root, app, sibling], rows, "linux")).toEqual([
      { projectPath: app.path, command: "npm run dev", ports: [6000], pids: [1] },
    ]);
  });

  it("keeps a reloaded Nuxt server on its dev script when the CLI child takes over the listener", () => {
    const app = project("/work/docs", "nuxt", { dev: "nuxt dev", preview: "nuxt preview" });
    const entry = app.path + "/node_modules/.pnpm/@nuxt+cli@4/node_modules/@nuxt/cli/dist/dev/index.mjs";
    const row = { pid: 22, cwd: app.path, ports: [6688], argv: ["node", "--enable-source-maps", entry] };
    expect(matchWorkspaceListeners([app], [row], "darwin")).toEqual([
      { projectPath: app.path, ports: [6688], pids: [22], command: "npm run dev" },
    ]);
  });

  it("identifies the nested Spring app, not its parent or a dependency sharing that port", () => {
    const app = spring("/work/ota/server");
    const argv = ["java", "-cp", app.path + "/target/classes:/work/other/target/classes", "example.Application"];
    const rows = [{ pid: 33, cwd: app.path, ports: [8893], argv }];
    expect(matchWorkspaceListeners([spring("/work/ota"), spring("/work/other"), app], rows, "darwin")).toEqual([
      { projectPath: app.path, ports: [8893], pids: [33], command: "mvn spring-boot:run" },
    ]);
  });

  it("uses a Windows absolute entry or classes directory, never an unrelated argument", () => {
    const app = project("D:\\my app", "vue-vite", { dev: "vite" });
    const server = spring("D:\\auth");
    const rows = [
      { pid: 51, ports: [4100], argv: ["node.exe", "d:\\my app\\node_modules\\vite\\bin\\vite.js"] },
      { pid: 52, ports: [8893], argv: ["java.exe", "-cp", "c:\\lib;d:\\auth\\target\\classes;C:\\other", "app.Main"] },
      { pid: 53, ports: [4101], argv: ["node.exe", "vite", "--cache", app.path] },
    ];
    expect(matchWorkspaceListeners([app, server], rows, "win32")).toEqual([
      { projectPath: app.path, ports: [4100], pids: [51], command: "npm run dev" },
      { projectPath: server.path, ports: [8893], pids: [52], command: "mvn spring-boot:run" },
    ]);
  });

  it("does not promote a port collision, editor, different script, or another checkout", () => {
    const app = project("/work/app", "node", { start: "node server.js" });
    app.commands[0]!.port = 8080;
    const rows = [
      { cwd: "/work/app2", argv: ["node", "server.js"] },
      { cwd: app.path, argv: ["node", "other.js"] },
      { cwd: app.path, argv: ["node", "/other/app/server.js"] },
      { cwd: app.path, argv: ["editor", "--port", "8080"] },
      { cwd: "/work/app/other", argv: ["node", "server.js"] },
    ].map((row, i) => ({ ...row, pid: i + 1, ports: [8080] }));
    expect(matchWorkspaceListeners([app], rows, "linux")).toEqual([]);
  });

  it("keeps ambiguous script names and limited process information at project level only", () => {
    const app = project("/work/web", "vite", { dev: "vite", start: "vite" });
    for (const argv of [["node", "node_modules/vite/bin/vite.js"], ["node"]]) {
      expect(matchWorkspaceListeners([app], [{ cwd: app.path, pid: 1, ports: [5174], argv }], "darwin")).toEqual([
        { projectPath: app.path, ports: [5174], pids: [1] },
      ]);
    }
  });
});

it("attributes detached nested listeners to the actual launcher only, checking the full living ancestry", () => {
  const roots = [{ id: "bi", pid: 11, birth: 100 }];
  const rows = [
    { pid: 11, parent: 1, birth: 100 },
    { pid: 12, parent: 11, birth: 110 },
    { pid: 13, parent: 12, birth: 120 },
    { pid: 14, parent: 12, birth: 120 },
    { pid: 15, parent: 1, birth: 120 },
    { pid: 16, parent: 12, birth: 90 },
  ];
  const listeners = [
    { pid: 13, ports: [8787, 9004] }, { pid: 14, ports: [5173] },
    { pid: 15, ports: [5174] }, { pid: 16, ports: [8788] },
  ];
  expect(launcherListeners(roots, rows, listeners).get("bi")).toEqual({ pids: [13,14], ports: [5173,8787,9004] });
  expect(launcherListeners([{ ...roots[0]!, birth: 99 }], rows, listeners).size).toBe(0);
  expect(launcherListeners(roots, rows.filter(row => row.pid !== 12), listeners).size).toBe(0);
});
