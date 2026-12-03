import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

/** 桌面启动可能没有终端 PATH；只为 CLI 探测/子进程补常见目录，不修改系统环境。 */
export function cliSearchPath(): string {
  const home = homedir();
  const dirs = (process.env.PATH ?? process.env.Path ?? "").split(delimiter).filter(Boolean);
  dirs.push(
    join(home, ".local", "bin"), join(home, ".bun", "bin"), join(home, ".volta", "bin"),
    join(home, ".npm-global", "bin"), join(home, ".vite-plus", "bin"),
  );
  if (process.platform === "win32") {
    if (process.env.APPDATA) dirs.push(join(process.env.APPDATA, "npm"));
    if (process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, "Programs", "nodejs"));
    if (process.env.ProgramFiles) dirs.push(join(process.env.ProgramFiles, "nodejs"));
  } else {
    if (process.platform === "darwin") dirs.push("/opt/homebrew/bin");
    dirs.push("/usr/local/bin", "/usr/bin", "/bin");
  }
  return [...new Set(dirs)].join(delimiter);
}

/** npm 安装的 CLI 可能通过 env node 启动；将命令目录一并传给子进程。 */
export function cliExecutionEnv(commandPath: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (process.platform === "win32") {
    // Windows 环境变量名不区分大小写，避免 PATH / Path 两份值互相遮蔽。
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path") delete env[key];
    }
  }
  env.PATH = [...new Set([dirname(commandPath), ...cliSearchPath().split(delimiter)])].join(delimiter);
  return env;
}

/** 去掉终端着色与回车覆盖，避免流式正文里混入控制字符 */
export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
}
