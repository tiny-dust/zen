import { constants } from "node:fs";
import { posix, win32 } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  accessSync: vi.fn(),
  statSync: vi.fn(),
  homedir: vi.fn(),
  spawn: vi.fn(),
}));

// Discovery never executes commands; avoid importing main's coordinator/DB dependency graph.
vi.mock("./workspace-auto-isolation", () => ({ createAutomaticMutationBridge: vi.fn() }));
vi.mock("./agent-process-cleanup", () => ({ terminateAgentCommands: vi.fn() }));

vi.mock("node:fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs")>(),
  accessSync: mocks.accessSync,
  statSync: mocks.statSync,
}));
vi.mock("node:os", () => ({ homedir: mocks.homedir }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

// 用真实的 win32/posix 路径算法模拟平台，不依赖运行测试的机器安装了什么。
describe.each(["darwin", "linux", "win32"] as const)("CLI discovery (%s)", (platform) => {
  const paths = platform === "win32" ? win32 : posix;
  const home = platform === "win32" ? "C:\\Users\\cli-test" : "/home/cli-test";
  const inheritedDir = paths.join(home, "gui-bin");
  const localBin = paths.join(home, ".local", "bin");
  const command = platform === "win32" ? "codex.cmd" : "codex";
  const executableFiles = new Set<string>();
  const directories = new Set<string>();
  const deniedFiles = new Set<string>();
  let runtime: typeof import("./cli-runtime");

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    executableFiles.clear();
    directories.clear();
    deniedFiles.clear();
    Object.defineProperty(process, "platform", { configurable: true, value: platform });
    vi.stubEnv("PATH", inheritedDir);
    vi.stubEnv("PATHEXT", ".EXE;.CMD;.BAT");
    vi.stubEnv("APPDATA", paths.join(home, "AppData", "Roaming"));
    vi.stubEnv("LOCALAPPDATA", paths.join(home, "AppData", "Local"));
    vi.stubEnv("ProgramFiles", "C:\\Program Files");
    vi.stubEnv("ZEN_CLI_DISCOVERY_TEST", "preserved");
    mocks.homedir.mockReturnValue(home);
    mocks.accessSync.mockImplementation((candidate: string) => {
      if (deniedFiles.has(candidate) || (!executableFiles.has(candidate) && !directories.has(candidate))) {
        throw new Error("not executable");
      }
    });
    mocks.statSync.mockImplementation((candidate: string) => {
      if (!executableFiles.has(candidate) && !directories.has(candidate)) {
        throw new Error("not found");
      }
      return { isFile: () => executableFiles.has(candidate), isDirectory: () => directories.has(candidate) };
    });
    vi.doMock("node:path", () => ({ ...paths, default: paths }));
    runtime = await import("./cli-runtime");
  });

  afterEach(() => {
    if (originalPlatform) {
      Object.defineProperty(process, "platform", originalPlatform);
    }
    vi.unstubAllEnvs();
    vi.doUnmock("node:path");
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("GUI 精简 PATH 仍能找到 ~/.local/bin/codex", () => {
    const executable = paths.join(localBin, command);
    executableFiles.add(executable);

    expect(runtime.resolveOnPath("codex")).toBe(executable);
    expect(runtime.detectCliRuntimes().find((item) => item.id === "codex")?.path).toBe(executable);
    expect(mocks.accessSync).toHaveBeenCalledWith(executable, constants.X_OK);
  });

  it("外部会话能力探测使用相同的桌面 PATH 回退，显式 PATH 仍保持隔离", async () => {
    const executable = paths.join(localBin, command);
    executableFiles.add(executable);
    const { detectExternalCapabilities } = await import("./external-resume");

    const capabilities = await detectExternalCapabilities({ fresh: true });
    expect(capabilities.find((item) => item.client === "codex")).toMatchObject({
      path: executable, resume: "supported",
    });
    const strict = await detectExternalCapabilities({ pathEnv: inheritedDir, fresh: true });
    expect(strict.find((item) => item.client === "codex")).toMatchObject({
      path: null, resume: "missing-cli",
    });
  });

  it("继承 PATH 优先于补充安装目录", () => {
    const inherited = paths.join(inheritedDir, command);
    executableFiles.add(inherited);
    executableFiles.add(paths.join(localBin, command));

    expect(runtime.resolveOnPath("codex")).toBe(inherited);
    expect(runtime.cliSearchPath().split(paths.delimiter)[0]).toBe(inheritedDir);
  });

  it("显式 PATH（包括空字符串）不隐式回退用户目录", () => {
    executableFiles.add(paths.join(localBin, command));

    expect(runtime.resolveOnPath("codex", inheritedDir)).toBeNull();
    expect(runtime.resolveOnPath("codex", "")).toBeNull();
    expect(runtime.detectCliRuntimes(inheritedDir).every((item) => item.path === null)).toBe(true);
    expect(runtime.resolveOnPath("codex", localBin)).toBe(paths.join(localBin, command));
  });

  it("目录即使通过 accessSync 也不能冒充 CLI", () => {
    directories.add(paths.join(inheritedDir, command));
    const fallback = paths.join(localBin, command);
    executableFiles.add(fallback);

    expect(runtime.resolveOnPath("codex")).toBe(fallback);
    expect(runtime.resolveOnPath("codex", inheritedDir)).toBeNull();
  });

  it("无执行权限的文件不会误报已安装", () => {
    const denied = paths.join(inheritedDir, command);
    executableFiles.add(denied);
    deniedFiles.add(denied);

    expect(runtime.resolveOnPath("codex", inheritedDir)).toBeNull();
  });

  it("补充用户安装目录及当前平台的系统目录", () => {
    const searchDirs = runtime.cliSearchPath().split(paths.delimiter);
    expect(searchDirs).toEqual(expect.arrayContaining([
      paths.join(home, ".local", "bin"),
      paths.join(home, ".bun", "bin"),
      paths.join(home, ".volta", "bin"),
      paths.join(home, ".npm-global", "bin"),
      paths.join(home, ".vite-plus", "bin"),
    ]));
    const systemDirs = platform === "darwin"
      ? ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
      : platform === "linux"
        ? ["/usr/local/bin", "/usr/bin", "/bin"]
        : [
          paths.join(home, "AppData", "Roaming", "npm"),
          paths.join(home, "AppData", "Local", "Programs", "nodejs"),
          paths.join("C:\\Program Files", "nodejs"),
        ];
    expect(searchDirs).toEqual(expect.arrayContaining(systemDirs));
  });

  it("子进程 PATH 包含命令目录和搜索目录，保留其它变量且不改全局环境", () => {
    const commandDir = paths.join(home, "custom-cli");
    const globalPath = process.env.PATH;
    const searchPath = runtime.cliSearchPath();
    const env = runtime.cliExecutionEnv(paths.join(commandDir, command));

    expect(env).not.toBe(process.env);
    expect(env.ZEN_CLI_DISCOVERY_TEST).toBe("preserved");
    expect(env.PATH?.split(paths.delimiter)).toEqual(expect.arrayContaining([
      commandDir,
      ...searchPath.split(paths.delimiter),
    ]));
    expect(process.env.PATH).toBe(globalPath);
    expect(process.env.ZEN_CLI_DISCOVERY_TEST).toBe("preserved");
    env.ZEN_CLI_DISCOVERY_TEST = "child only";
    expect(process.env.ZEN_CLI_DISCOVERY_TEST).toBe("preserved");
  });
});
