import { mkdtemp, mkdir, realpath, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanWorkspaceProjectCatalog, scanWorkspaceProjects, validateProjectPlugin } from "./workspace-project-plugins";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() { const root = await mkdtemp(join(tmpdir(), "zen-project-scan-")); roots.push(root); return root; }

describe("workspace project detector plugins", () => {
  it("retains nested repository headers without requiring a runnable manifest at each level", async () => {
    const root = await realpath(await fixture());
    const repo = join(root, "platform", "apps");
    const service = join(repo, "auth");
    await mkdir(join(root, ".git"));
    await mkdir(service, { recursive: true });
    await writeFile(join(repo, ".git"), "gitdir: ../metadata");
    await writeFile(join(service, "package.json"), "{}");
    const scan = await scanWorkspaceProjectCatalog(root);
    expect(scan.repositoryPaths).toEqual([root, repo]);
    expect(scan.projects).toMatchObject([{ path: service, repositoryPath: repo }]);
  });

  it("discovers nested Vue, Nuxt, Spring Boot and Python projects with every package script", async () => {
    const root = await fixture();
    const vue = join(root, "console", "web"); const nuxt = join(root, "docs"); const java = join(root, "auth"); const python = join(root, "worker");
    await Promise.all([vue, nuxt, java, python].map(path => mkdir(path, { recursive: true })));
    await writeFile(join(vue, "package.json"), JSON.stringify({ name: "console-web", scripts: { dev: "vite --port 5100", build: "vite build", "lint.fix": "eslint . --fix", "$(touch /tmp/injected)": "echo unsafe" }, dependencies: { vue: "3", vite: "7" } }));
    await writeFile(join(nuxt, "package.json"), JSON.stringify({ scripts: { dev: "nuxt dev", generate: "nuxt generate" }, dependencies: { nuxt: "4" } }));
    await writeFile(join(java, "pom.xml"), "<dependency>spring-boot-starter-web</dependency>");
    await mkdir(join(java, "src/main/resources"), { recursive: true });
    await writeFile(join(java, "src/main/resources/application.properties"), "server.port=8765\n");
    await writeFile(join(python, "pyproject.toml"), "[project]\nname='worker'\n");
    const projects = await scanWorkspaceProjects(root);
    expect(projects.map(project => project.pluginId)).toEqual(["spring-maven", "vue-vite", "nuxt", "python"]);
    expect(projects.find(project => project.pluginId === "vue-vite")?.commands.map(command => command.name)).toEqual(["dev", "build", "lint.fix", "$(touch /tmp/injected)"]);
    expect(projects.find(project => project.pluginId === "vue-vite")?.commands[0]?.port).toBe(5100);
    expect(projects.find(project => project.pluginId === "spring-maven")?.commands[0]?.port).toBe(8765);
    expect(projects.find(project => project.pluginId === "vue-vite")?.commands.at(-1)?.command).toBe("");
  });

  it("skips dependency trees and symbolic links", async () => {
    const root = await fixture(); const outside = await fixture();
    await mkdir(join(root, "node_modules", "hidden"), { recursive: true });
    await writeFile(join(root, "node_modules", "hidden", "package.json"), "{}");
    await writeFile(join(outside, "package.json"), "{}");
    await symlink(outside, join(root, "linked"));
    expect(await scanWorkspaceProjects(root)).toEqual([]);
    const canonical = await realpath(root);
    expect(await scanWorkspaceProjects(root, join(canonical, "linked"))).toEqual([]);
    expect(await scanWorkspaceProjects(root, join(canonical, "node_modules", "hidden"))).toEqual([]);
    expect(await scanWorkspaceProjects(root, await realpath(outside))).toEqual([]);
  });

  it("revalidates the selected command against fresh disk contents at launch", async () => {
    const root = await realpath(await fixture());
    const app = join(root, "app");
    await mkdir(app);
    await writeFile(join(root, "package.json"), "{}");
    const manifest = join(app, "package.json");
    await writeFile(manifest, JSON.stringify({ scripts: { dev: "vite" } }));
    const catalog = await scanWorkspaceProjects(root);
    expect(catalog).toHaveLength(2);
    expect(await scanWorkspaceProjects(root, app)).toEqual(catalog.filter(item => item.path === app));
    await writeFile(manifest, JSON.stringify({ scripts: { start: "vite" } }));
    expect(await scanWorkspaceProjects(root, app)).toMatchObject([{ commands: [{ name: "start" }] }]);
  });

  it("recognizes a simple Python entry point without a manifest", async () => {
    const root = await fixture();
    const service = join(root, "simple-python");
    await mkdir(service);
    await writeFile(join(service, "app.py"), "print('ready')\n");
    const projects = await scanWorkspaceProjects(root);
    expect(projects).toHaveLength(1);
    expect(projects[0]?.pluginId).toBe("python");
    expect(projects[0]?.repositoryPath).toBe(await realpath(service));
    expect(projects[0]?.commands[0]?.name).toBe("app.py");
  });

  it("rejects executable shell composition in plugin manifests", () => {
    expect(() => validateProjectPlugin({ id: "demo", name: "Demo", language: "Go", framework: "Echo", icon: "code", markers: ["go.mod"], commands: [{ name: "start", command: "go run .; rm -rf /" }] })).toThrow();
    expect(() => validateProjectPlugin({ id: "demo", name: "Demo", language: "Go", framework: "Echo", icon: "code", markers: ["go.mod"], commands: [{ name: "start", command: "go run ." }] })).not.toThrow();
    expect(() => validateProjectPlugin({ id: "demo", name: "Demo", language: "Go", framework: "Echo", icon: "code", markers: ["go.mod"], commands: [{ name: "start", command: "go run .", port: 70000 }] })).toThrow();
  });
});
