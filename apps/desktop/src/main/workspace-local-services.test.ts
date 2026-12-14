import { describe, expect, it } from "vitest";
import type { WorkspaceProject } from "@vela/shared";
import { matchWorkspaceListeners } from "./workspace-local-services";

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
