import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scanWorkspaceProjectCatalog } from "./workspace-project-plugins";
import { serviceCheckoutCatalog } from "./workspace-service-checkouts";

const git = vi.hoisted(() => vi.fn());
vi.mock("./git-exec", () => ({ execFileAsync: git }));
vi.mock("./git-remote", () => ({}));
vi.mock("./session-worktree", () => ({}));
vi.mock("./zen-dir", () => ({ zenRoot: () => root }));

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "vela-service-checkouts-")));
  git.mockReset().mockRejectedValue(new Error("No Git metadata"));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function manifest(path: string, file: string, contents: string, repo = false) {
  const dir = join(root, path);
  await mkdir(repo ? join(dir, ".git") : dir, { recursive: true });
  await writeFile(join(dir, file), contents);
  return dir;
}

function web(path: string, name?: string, repo = false) {
  return manifest(path, "package.json", JSON.stringify({
    name, dependencies: { vue: "3", vite: "7" }, scripts: { dev: "vite" },
  }), repo);
}

function maven(path: string, name?: string, repo = false) {
  return manifest(path, "pom.xml", `<project>
    <!-- <artifactId>unused</artifactId> -->
    <parent><artifactId>spring-boot-starter-parent</artifactId></parent>
    ${name ? "<artifactId>" + name + "</artifactId>" : ""}
    <dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies>
  </project>`, repo);
}

describe("workspace service checkouts", () => {
  it("groups the five tars mirrors by declared package and Maven artifact, without synthesizing Git identity", async () => {
    const mirrors = [
      ["manual/ui", "x-console-server-ui", web],
      ["manual/auth-runtime/frontend", "x_auth_frontend", web],
      ["manual/auth-runtime/backend", "x-auth-server", maven],
      ["upgrade-before", "x-console-server", maven],
      ["upgrade-after", "x-console-server", maven],
    ] as const;
    for (const [path, name, create] of mirrors) {
      await create(join(".qa217-fixes", path), name);
      await create(name, name, true);
    }
    const scan = await scanWorkspaceProjectCatalog(root);
    expect(scan.projects).toHaveLength(9);
    const { checkouts, additional } = await serviceCheckoutCatalog(scan);
    expect(checkouts).toHaveLength(5);
    expect(additional).toEqual([]);
    for (const [path, name] of mirrors) {
      const copy = join(root, ".qa217-fixes", path);
      expect(scan.projects.find(project => project.path === copy)?.manifestName).toBe(name);
      expect(checkouts.find(entry => entry.path === copy)).toEqual({
        path: copy, root: copy, projectPath: join(root, name),
      });
    }
    expect(git).toHaveBeenCalledTimes(4);
  });

  it("does not infer identity from ambiguous names, directories, a different plugin, Maven metadata or a visible copy", async () => {
    await web("first", "shared", true);
    await web("second", "shared", true);
    await web(".qa/ambiguous", "shared");
    await web("frontend", "unique", true);
    await web(".qa/unique");
    await manifest(".qa/plain", "package.json", JSON.stringify({ name: "unique" }));
    await maven("parent", "spring-boot-starter-parent", true);
    await maven("dependency", "spring-boot-starter-web", true);
    await maven(".qa/parent");
    await web("visible", "unique");
    await web(".qa/independent-repo", "unique", true);
    const scan = await scanWorkspaceProjectCatalog(root);
    expect(scan.projects.find(item => item.path === join(root, ".qa/parent"))?.manifestName).toBeUndefined();
    expect(await serviceCheckoutCatalog(scan)).toEqual({ checkouts: [], additional: [] });
  });

  it("keeps the Git worktree owner and branch even if another project matches the changed manifest", async () => {
    const main = await web("main", "owner", true);
    const linked = await web(".qa/linked", "renamed", true);
    const other = await web("other", "renamed", true);
    const stdout = [
      "worktree " + main, "HEAD abc123", "branch refs/heads/main", "",
      "worktree " + linked, "HEAD def456", "branch refs/heads/qa/test", "", "",
    ].join("\0");
    git.mockImplementation(async (_cmd, _args, options) => ({ stdout: options.cwd === other ? "" : stdout }));
    const scan = await scanWorkspaceProjectCatalog(root);
    const { checkouts, additional } = await serviceCheckoutCatalog(scan);
    expect(checkouts.filter(entry => entry.path === linked)).toEqual([
      { path: linked, root: linked, projectPath: main, branch: "qa/test", head: "def456" },
    ]);
    expect(additional).toEqual([]);
  });
});
