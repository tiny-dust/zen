import { mkdtemp, mkdir, rm, writeFile, realpath } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSessionRecord, getWorkspace } from "./workspace-db";
import { getManagedServicesManager } from "./managed-services-ipc";
import { scanWorkspaceProjects } from "./workspace-project-plugins";
import { getSessionWorktree } from "./session-worktree";
import { getAutomaticWorkspaceStates } from "./workspace-auto-isolation";
import { readWorkspaceOverview } from "./workspace-management-ipc";
import { launchWorkspaceProjectCommand } from "./workspace-project-launch";
import { managedServicePortAvailable } from "./managed-services-process";
import { withWorkspaceMutation } from "./workspace-control";
import { discoverManagedServiceCommand } from "./managed-services-command";
import { resolveAggregateWorkcopyRoot } from "./workspace-workcopies";

vi.mock("./workspace-db", () => ({ getSessionRecord: vi.fn(), getWorkspace: vi.fn() }));
vi.mock("./managed-services-ipc", () => ({ getManagedServicesManager: vi.fn() }));
vi.mock("./workspace-project-plugins", () => ({ scanWorkspaceProjects: vi.fn() }));
vi.mock("./session-worktree", () => ({ getSessionWorktree: vi.fn() }));
vi.mock("./workspace-auto-isolation", () => ({ getAutomaticWorkspaceStates: vi.fn() }));
vi.mock("./workspace-management-ipc", () => ({ readWorkspaceOverview: vi.fn() }));
vi.mock("./managed-services-process", () => ({ managedServicePortAvailable: vi.fn() }));
vi.mock("./managed-services-command", () => ({ discoverManagedServiceCommand: vi.fn() }));
vi.mock("./workspace-control", () => ({ withWorkspaceMutation: vi.fn((_request, action: () => Promise<void>) => action()) }));
vi.mock("./workspace-workcopies", () => ({ resolveAggregateWorkcopyRoot: vi.fn() }));

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zen-project-launch-"));
  vi.mocked(getWorkspace).mockReturnValue({ id: "w", path: root } as never);
  vi.mocked(getSessionRecord).mockImplementation(id => id === "a" || id === "b" ? { id, workspaceId: "w", archived: false } as never : undefined);
  vi.mocked(getSessionWorktree).mockReturnValue({ repoPath: root, branch: "feature" } as never);
  vi.mocked(scanWorkspaceProjects).mockResolvedValue([{ path: root, repositoryPath: root, name: "web", relativePath: ".", pluginId: "vite", language: "TypeScript", framework: "Vite", icon: "node", commands: [{ name: "dev", command: "npm run dev", port: 5173 }] }]);
  vi.mocked(readWorkspaceOverview).mockResolvedValue({ changes: [] } as never);
  vi.mocked(getAutomaticWorkspaceStates).mockReturnValue([]);
  vi.mocked(resolveAggregateWorkcopyRoot).mockResolvedValue(null);
  vi.mocked(managedServicePortAvailable).mockResolvedValue(true);
  vi.mocked(discoverManagedServiceCommand).mockImplementation(async (request, _id, roots) => ({ id: "auto", workspaceId: "w", workspaceRoot: roots[0], repositoryPath: request.cwd, cwd: request.cwd, name: "web", command: request.command, ports: [5173], dependencies: [], sourcePolicy: "runtime", trusted: true } as never));
  vi.mocked(getManagedServicesManager).mockReturnValue({ list: vi.fn().mockResolvedValue({ ok: true, value: [{ id: "old", definitionId: "d", cwd: root, command: "npm run dev", status: "ready", consumers: ["a"], version: { branch: "main" }, ports: [5173] }] }), definitions: vi.fn().mockResolvedValue({ ok: true, value: [{ id: "d", trusted: true, sourcePolicy: "runtime" }] }) } as never);
});
afterEach(async () => { vi.resetAllMocks(); await rm(root, { recursive: true, force: true }); });

describe("shared project service branch guard", () => {
  it.each(["single", "aggregate"])("launches a first service in the %s checkout and refuses an unexpected script there", async mode => {
    root = await realpath(root);
    const bound = join(root, "copy");
    await mkdir(bound);
    if (mode === "aggregate") {
      vi.mocked(getSessionWorktree).mockReturnValue(null);
      vi.mocked(resolveAggregateWorkcopyRoot).mockResolvedValue(bound);
    } else {
      vi.mocked(getSessionWorktree).mockReturnValue({ repoPath: root, projectPath: await realpath(root), worktreePath: bound, branch: "feature" } as never);
    }
    let script = "vite";
    vi.mocked(scanWorkspaceProjects).mockImplementation(async (_root, path) => [{
      path: path!, repositoryPath: path!, name: "web", relativePath: ".", pluginId: "vite", language: "TypeScript", framework: "Vite", icon: "node",
      commands: [{ name: "dev", command: "npm run dev", script: path === root ? "vite" : script, port: 5173 }],
    }]);
    const manager = { list: vi.fn().mockResolvedValue({ ok: true, value: [] }), definitions: vi.fn().mockResolvedValue({ ok: true, value: [] }),
      save: vi.fn().mockResolvedValue({ ok: true }), acquire: vi.fn().mockResolvedValue({ ok: true, value: { id: "bound", ports: [5173] } }) };
    vi.mocked(getManagedServicesManager).mockReturnValue(manager as never);
    const request = { workspaceId: "w", sessionId: "a", projectPath: root, command: "npm run dev" };
    expect(await launchWorkspaceProjectCommand(request)).toMatchObject({ ok: true, instanceId: "bound" });
    expect(manager.save).toHaveBeenCalledWith(expect.objectContaining({ cwd: bound, workspaceRoot: bound }));
    script = "different";
    expect(await launchWorkspaceProjectCommand(request)).toMatchObject({ ok: false, code: "conflict" });
    expect(manager.acquire).toHaveBeenCalledTimes(1);
  });
  it("asks for an explicit choice while another session consumes the service", async () => {
    const result = await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "b", projectPath: root, command: "npm run dev" });
    expect(result).toMatchObject({ ok: false, code: "choice-required", consumers: ["a"], ports: [5173] });
  });
  it("does not reuse a live service from a different branch", async () => {
    const result = await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "b", projectPath: root, command: "npm run dev", choice: "reuse" });
    expect(result).toMatchObject({ ok: false, code: "conflict" });
  });
  it("does not start a second port from the wrong branch without an isolated copy", async () => {
    const result = await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "b", projectPath: root, command: "npm run dev", choice: "new-port" });
    expect(result).toMatchObject({ ok: false, code: "conflict" });
    expect(vi.mocked(getManagedServicesManager)().list).toHaveBeenCalledTimes(1);
  });
  it("starts B on its existing isolated branch without switching A's source checkout", async () => {
    const isolated = join(root, "isolated"); await mkdir(isolated);
    execFileSync("git", ["init", "-q", "-b", "feature"], { cwd: isolated });
    const canonicalIsolated = await realpath(isolated);
    vi.mocked(getSessionWorktree).mockReturnValue(null);
    vi.mocked(readWorkspaceOverview).mockResolvedValue({ changes: [{ sessionId: "b", repositoryPath: root, branch: "feature" }] } as never);
    vi.mocked(getAutomaticWorkspaceStates).mockReturnValue([{ sessionId: "b", source: root, target: canonicalIsolated, state: "working" }]);
    vi.mocked(scanWorkspaceProjects).mockImplementation(async scanRoot => [{ path: scanRoot === canonicalIsolated ? canonicalIsolated : root, repositoryPath: scanRoot === canonicalIsolated ? canonicalIsolated : root, name: "web", relativePath: ".", pluginId: "vite", language: "TypeScript", framework: "Vite", icon: "node", commands: [{ name: "dev", command: "npm run dev", port: 5173 }] }] as never);
    const manager = { list: vi.fn().mockResolvedValue({ ok: true, value: [{ id: "old", definitionId: "d", cwd: root, command: "npm run dev", status: "ready", consumers: ["a"], version: { branch: "main" }, ports: [5173] }] }),
      definitions: vi.fn().mockResolvedValue({ ok: true, value: [{ id: "d", trusted: true, sourcePolicy: "runtime" }] }), save: vi.fn().mockResolvedValue({ ok: true, value: {} }), acquire: vi.fn().mockResolvedValue({ ok: true, value: { id: "new", ports: [5174] } }), stop: vi.fn() };
    vi.mocked(getManagedServicesManager).mockReturnValue(manager as never);
    const result = await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "b", projectPath: root, command: "npm run dev", choice: "new-port" });
    expect(result).toMatchObject({ ok: true, instanceId: "new" });
    expect(manager.save).toHaveBeenCalledWith(expect.objectContaining({ cwd: canonicalIsolated, ports: [5174] }));
    expect(manager.stop).not.toHaveBeenCalled();
  });
  it("starts a separate port on the same branch without stopping the first service", async () => {
    vi.mocked(getSessionWorktree).mockReturnValue({ repoPath: root, branch: "main" } as never);
    const manager = { list: vi.fn().mockResolvedValue({ ok: true, value: [{ id: "old", definitionId: "d", cwd: root, command: "npm run dev", status: "ready", consumers: ["a"], version: { branch: "main" }, ports: [5173] }] }),
      definitions: vi.fn().mockResolvedValue({ ok: true, value: [{ id: "d", trusted: true, sourcePolicy: "runtime" }] }), save: vi.fn().mockResolvedValue({ ok: true, value: {} }), acquire: vi.fn().mockResolvedValue({ ok: true, value: { id: "new", ports: [5174] } }), stop: vi.fn() };
    vi.mocked(getManagedServicesManager).mockReturnValue(manager as never);
    const result = await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "b", projectPath: root, command: "npm run dev", choice: "new-port" });
    expect(result).toEqual({ ok: true, instanceId: "new", ports: [5174], reused: false });
    expect(manager.save).toHaveBeenCalledWith(expect.objectContaining({ command: "npm run dev -- --port 5174", ports: [5174] }));
    expect(manager.stop).not.toHaveBeenCalled();
  });
  it("switches branches after the old consumer ends when the checkout is clean", async () => {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    await writeFile(join(root, "README.md"), "ready\n");
    execFileSync("git", ["add", "README.md"], { cwd: root });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: root });
    execFileSync("git", ["branch", "feature"], { cwd: root });
    vi.mocked(getSessionRecord).mockImplementation(id => id === "a" || id === "b" ? { id, workspaceId: "w", archived: id === "a" } as never : undefined);
    const manager = { list: vi.fn().mockResolvedValue({ ok: true, value: [{ id: "old", definitionId: "d", cwd: root, command: "npm run dev", status: "ready", consumers: ["a"], version: { branch: "main" }, ports: [5173] }] }),
      releaseConsumer: vi.fn().mockResolvedValue({ ok: true, value: undefined }), stop: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
      definitions: vi.fn().mockResolvedValue({ ok: true, value: [{ id: "d", trusted: true, sourcePolicy: "runtime" }] }), save: vi.fn().mockResolvedValue({ ok: true, value: {} }), acquire: vi.fn().mockResolvedValue({ ok: true, value: { id: "next", ports: [5173] } }) };
    vi.mocked(getManagedServicesManager).mockReturnValue(manager as never);
    const result = await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "b", projectPath: root, command: "npm run dev" });
    expect(result).toMatchObject({ ok: true, instanceId: "next" });
    expect(execFileSync("git", ["branch", "--show-current"], { cwd: root, encoding: "utf8" }).trim()).toBe("feature");
    expect(manager.releaseConsumer).not.toHaveBeenCalled();
    expect(manager.stop).toHaveBeenCalledWith({ instanceId: "old", sessionId: "b" });
    expect(withWorkspaceMutation).toHaveBeenCalled();
  });
  it("keeps the old branch and process when local changes are present", async () => {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    await writeFile(join(root, "local.txt"), "uncommitted\n");
    vi.mocked(getSessionRecord).mockImplementation(id => id === "a" || id === "b" ? { id, workspaceId: "w", archived: id === "a" } as never : undefined);
    const stop = vi.fn();
    vi.mocked(getManagedServicesManager).mockReturnValue({ list: vi.fn().mockResolvedValue({ ok: true, value: [{ id: "old", definitionId: "d", cwd: root, command: "npm run dev", status: "ready", consumers: ["a"], version: { branch: "main" }, ports: [5173] }] }), definitions: vi.fn().mockResolvedValue({ ok: true, value: [{ id: "d", trusted: true, sourcePolicy: "runtime" }] }), stop } as never);
    const result = await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "b", projectPath: root, command: "npm run dev" });
    expect(result).toMatchObject({ ok: false, code: "conflict" });
    if (!result.ok) expect(result.error).toContain("未提交改动");
    expect(stop).not.toHaveBeenCalled();
    expect(execFileSync("git", ["branch", "--show-current"], { cwd: root, encoding: "utf8" }).trim()).toBe("main");
  });
});

describe("cross-session runtime sharing", () => {
  it("starts panel scripts without a session or read-only declaration and reuses the workspace lease", async () => {
    const manager = managerFor("npm run dev", 5173);
    vi.mocked(discoverManagedServiceCommand).mockResolvedValue(null);
    const request = { workspaceId: "w", projectPath: root, command: "npm run dev" };
    expect(await launchWorkspaceProjectCommand(request)).toMatchObject({ ok: true, reused: false });
    expect(manager.save).toHaveBeenCalledWith(expect.objectContaining({ trusted: false, sourcePolicy: "unknown" }));
    expect(await launchWorkspaceProjectCommand(request)).toMatchObject({ ok: true, reused: true });
    expect(manager.acquire).toHaveBeenCalledWith(expect.objectContaining({ consumerId: "workspace:w" }), "w");
    expect(getSessionRecord).not.toHaveBeenCalled();
    expect(getSessionWorktree).not.toHaveBeenCalled();
    expect(readWorkspaceOverview).not.toHaveBeenCalled();
  });
  it("starts the exact registered sibling checkout on a free port and refuses a forged location", async () => {
    root = await realpath(root);
    const source = join(root, "source");
    const checkout = join(root, "feature");
    await mkdir(source);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: source });
    git("init", "-q", "-b", "main");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "fixture");
    git("worktree", "add", "-q", "-b", "feature", checkout);
    vi.mocked(getWorkspace).mockReturnValue({ id: "w", path: source } as never);
    vi.mocked(scanWorkspaceProjects).mockImplementation(async (_root, path) => [{
      path: path!, repositoryPath: path!, name: "web", relativePath: ".", pluginId: "vue-vite", language: "TypeScript", framework: "Vite", icon: "vue",
      commands: [{ name: "dev", command: "npm run dev", script: "vp dev", port: 5173 }],
    }]);
    const manager = managerFor("npm run dev -- --port 5175", 5175);
    vi.mocked(managedServicePortAvailable).mockResolvedValueOnce(false);
    const request = { workspaceId: "w", projectPath: source, checkoutPath: checkout, command: "npm run dev", choice: "new-port" as const };
    expect(await launchWorkspaceProjectCommand({ ...request, checkoutPath: root })).toMatchObject({ ok: false, code: "invalid" });
    expect(manager.save).not.toHaveBeenCalled();
    expect(await launchWorkspaceProjectCommand(request)).toMatchObject({ ok: true, ports: [5175] });
    expect(manager.save).toHaveBeenCalledWith(expect.objectContaining({
      cwd: checkout, workspaceRoot: checkout, command: "npm run dev -- --port 5175", ports: [5175],
    }));
  });
  function managerFor(command: string, port: number) {
    let saved: Record<string, unknown> | undefined;
    let started = false;
    const manager = {
      list: vi.fn(async () => ({ ok: true, value: started ? [{ id: "service", definitionId: saved!.id, cwd: root, command, status: "ready", consumers: ["a"], version: { branch: "main" }, ports: [port] }] : [] })),
      definitions: vi.fn(async () => ({ ok: true, value: saved ? [saved] : [] })),
      save: vi.fn(async (definition: Record<string, unknown>) => { saved = definition; return { ok: true, value: definition }; }),
      acquire: vi.fn(async () => { started = true; return { ok: true, value: { id: "service", ports: [port] } }; }),
    };
    vi.mocked(getManagedServicesManager).mockReturnValue(manager as never);
    return manager;
  }

  it("applies an edited port to the command and health check, and recognizes the resulting service", async () => {
    const manager = managerFor("npm run dev -- --port 6200", 6200);
    const request = { workspaceId: "w", sessionId: "a", projectPath: root, command: "npm run dev", portOverride: 6200 };
    expect(await launchWorkspaceProjectCommand(request)).toMatchObject({ ok: true, ports: [6200] });
    expect(scanWorkspaceProjects).toHaveBeenCalledWith(await realpath(root), root);
    expect(readWorkspaceOverview).not.toHaveBeenCalled();
    expect(manager.save).toHaveBeenCalledWith(expect.objectContaining({
      command: "npm run dev -- --port 6200", ports: [6200], health: { type: "tcp", port: 6200 },
    }));
    expect(await launchWorkspaceProjectCommand({ ...request, sessionId: "b" })).toMatchObject({
      ok: false, code: "choice-required", ports: [6200],
    });
    expect(manager.acquire).toHaveBeenCalledTimes(1);
  });

  it("reports the failed generation so its process log can be inspected", async () => {
    const manager = managerFor("npm run dev", 5173);
    manager.acquire.mockResolvedValueOnce({ ok: false, instanceId: "broken", error: "failed to listen" } as never);
    expect(await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "a", projectPath: root, command: "npm run dev" }))
      .toMatchObject({ ok: false, instanceId: "broken", error: "failed to listen" });
  });

  it("does not retain a previous shared trust declaration after a conservative relaunch", async () => {
    const manager = managerFor("npm run dev", 5173);
    const request = { workspaceId: "w", sessionId: "a", projectPath: root, command: "npm run dev" };
    expect(await launchWorkspaceProjectCommand(request)).toMatchObject({ ok: true });
    manager.list.mockResolvedValueOnce({ ok: true, value: [] });
    expect(await launchWorkspaceProjectCommand({ ...request, runtimePolicy: "conservative" })).toMatchObject({ ok: true });
    expect(manager.save).toHaveBeenLastCalledWith(expect.objectContaining({ trusted: false, sourcePolicy: "unknown" }));
  });

  it.each([
    ["spring-maven", "spring-boot:run", process.platform === "win32" ? "mvnw.cmd spring-boot:run" : "./mvnw spring-boot:run", 8080],
    ["spring-gradle", "bootRun", process.platform === "win32" ? "gradlew.bat bootRun" : "./gradlew bootRun", 8080],
    ["python", "main.py · Uvicorn", `${process.platform === "win32" ? "py -3" : "python3"} -m uvicorn main:app --port 8000`, 8000],
  ])("shares recognized %s service between A and B", async (pluginId, name, command, port) => {
    vi.mocked(getSessionWorktree).mockReturnValue({ repoPath: root, branch: "main" } as never);
    vi.mocked(discoverManagedServiceCommand).mockResolvedValue(null);
    vi.mocked(scanWorkspaceProjects).mockResolvedValue([{ path: root, repositoryPath: root, name: "app", relativePath: ".", pluginId, language: "", framework: "", icon: "code", fingerprint: "v1",
      commands: [{ name, command, port, script: pluginId === "python" ? "FastAPI/Uvicorn" : "Spring Boot" }] }] as never);
    const manager = managerFor(command, port);
    const a = await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "a", projectPath: root, command });
    expect(a).toMatchObject({ ok: true, reused: false });
    expect(manager.save).toHaveBeenCalledWith(expect.objectContaining({ trusted: true, sourcePolicy: "runtime", ports: [port], configurationVersion: "v1" }));
    const choice = await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "b", projectPath: root, command });
    expect(choice).toMatchObject({ ok: false, code: "choice-required" });
    const b = await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "b", projectPath: root, command, choice: "reuse" });
    expect(b).toMatchObject({ ok: true, reused: true, instanceId: "service" });
    expect(manager.acquire).toHaveBeenCalledTimes(2);
  });

  it("requires explicit review and a port before a custom plugin can share", async () => {
    vi.mocked(getSessionWorktree).mockReturnValue({ repoPath: root, branch: "main" } as never);
    vi.mocked(discoverManagedServiceCommand).mockResolvedValue(null);
    const command = "python3 custom.py";
    vi.mocked(scanWorkspaceProjects).mockResolvedValue([{ path: root, repositoryPath: root, name: "custom", relativePath: ".", pluginId: "custom-detector", language: "Python", framework: "Custom", icon: "python", fingerprint: "custom-v1", commands: [{ name: "serve", command }] }] as never);
    const manager = managerFor(command, 9000);
    expect(await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "a", projectPath: root, command })).toMatchObject({ ok: false, code: "trust-required" });
    expect(manager.save).not.toHaveBeenCalled();
    expect(await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "a", projectPath: root, command, runtimePolicy: "confirmed-read-only" })).toMatchObject({ ok: false, code: "trust-required" });
    expect(await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "a", projectPath: root, command, runtimePolicy: "confirmed-read-only", portOverride: 9000 })).toMatchObject({ ok: true });
    expect(manager.save).toHaveBeenCalledWith(expect.objectContaining({ trusted: true, sourcePolicy: "runtime", ports: [9000] }));
    expect(await launchWorkspaceProjectCommand({ workspaceId: "w", sessionId: "b", projectPath: root, command, choice: "reuse" })).toMatchObject({ ok: true, reused: true });
  });
});
