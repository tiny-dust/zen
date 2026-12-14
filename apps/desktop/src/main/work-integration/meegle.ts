import { spawn, spawnSync } from "node:child_process";

import type { WorkProjectSummary } from "@vela/shared";

/**
 * 飞书项目（Meegle）CLI 调用层：只负责「怎么把 meegle 跑起来」与「失败怎么归因」。
 *
 * 为什么不能裸 exec `meegle`：桌面 GUI 进程继承的是 Finder 的 PATH，里面没有 node，
 * `meegle` 的 shebang 是 `#!/usr/bin/env node`，直接跑会得到
 * `env: node: No such file or directory`。所以统一走登录 shell（`bash -lc`）把用户的
 * 完整 PATH 找回来；参数用 `exec "$@"` 透传，不做字符串拼接，MQL 里的引号/反引号
 * 不参与 shell 解析，避免注入。
 *
 * 本模块只做只读调用（project search / workitem query / meta-* / url decode），
 * 不创建、不修改任何工作项。
 */

/** 找不到 meegle（或它依赖的 node）：装 CLI 或修正 PATH */
export const MEEGLE_CLI_MISSING = "meegle_cli_missing";
/** CLI 在，但没登录 / 登录已过期 */
export const MEEGLE_NOT_LOGGED_IN = "meegle_not_logged_in";
/** 已登录，但当前账号读不到该空间 / 被拒 */
export const MEEGLE_NO_ACCESS = "meegle_no_access";
/** 其它 CLI 或接口失败（含项目不存在、服务端错误、输出不是 JSON） */
export const MEEGLE_CLI_FAILED = "meegle_cli_failed";
/** 分页没取全：宁可报失败也不落半截数据 */
export const MEEGLE_QUERY_INCOMPLETE = "meegle_query_incomplete";

/** 一次 CLI 调用的原始结果；失败也当结果返回，由 classify 统一归因（便于注入假 runner） */
export interface MeegleExecResult {
  /** 退出码；null 表示进程没起来（spawn 失败） */
  code: number | null;
  stdout: string;
  stderr: string;
  /** 进程没起来时的错误码（ENOENT 等） */
  spawnError?: string | null;
}

/** 可注入的 runner：测试用假实现，生产用 execMeegle */
export type MeegleExec = (args: string[]) => Promise<MeegleExecResult>;

/** 可识别的 CLI 失败：message 就是原因码，不携带 token / 请求体 */
export class MeegleError extends Error {
  readonly code: string;

  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "MeegleError";
    this.code = code;
  }
}

const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * 组装实际要执行的命令。
 * - POSIX：`bash -lc 'exec "$@"' sh meegle <args...>`（登录 shell 补 PATH，argv 透传）
 * - Windows：`cmd /d /s /c "meegle <args>"`（npm 全局装的是 .cmd 垫片）
 */
export function meegleCommand(args: string[]): { command: string; argv: string[] } {
  if (process.platform === "win32") {
    const comSpec = process.env["ComSpec"] ?? "cmd.exe";
    const line = ["meegle", ...args].map(quoteWindowsToken).join(" ");
    return { command: comSpec, argv: ["/d", "/s", "/c", line] };
  }
  // "$@" 展开成 argv 原样传给 exec：不做二次解析，也不经过 shell 的引号规则
  return { command: "bash", argv: ["-lc", 'exec "$@"', "sh", "meegle", ...args] };
}

/** cmd.exe 里需要引号才能安全传的值：含空格/特殊字符就整体加双引号并转义内部引号 */
function quoteWindowsToken(token: string): string {
  if (!/[\s"&|<>^]/.test(token)) {
    return token;
  }
  return `"${token.replace(/"/g, '\\"')}"`;
}

/** 生产 runner：一次性子进程，超时即失败（不重试，调用方决定缓存与降级） */
export function execMeegle(args: string[], timeoutMs = DEFAULT_TIMEOUT_MS): Promise<MeegleExecResult> {
  const { command, argv } = meegleCommand(args);
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: MeegleExecResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, argv, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      finish({ code: null, stdout: "", stderr: "", spawnError: codeOfNodeError(error) });
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, stdout, stderr, spawnError: "ETIMEDOUT" });
    }, timeoutMs);
    timer.unref?.();
    child.on("error", (error) => {
      clearTimeout(timer);
      finish({ code: null, stdout, stderr, spawnError: codeOfNodeError(error) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish({ code, stdout, stderr, spawnError: null });
    });
  });
}

/** 同步 runner：设置迁移（`url decode`）在同步读取路径里用，超时短、只做离线解析 */
export function execMeegleSync(args: string[], timeoutMs = 5000): MeegleExecResult {
  const { command, argv } = meegleCommand(args);
  try {
    const result = spawnSync(command, argv, {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return {
      code: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      spawnError: result.error ? codeOfNodeError(result.error) : null,
    };
  } catch (error) {
    return { code: null, stdout: "", stderr: "", spawnError: codeOfNodeError(error) };
  }
}

function codeOfNodeError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

/** 未登录 / 登录过期的输出特征（CLI 与接口文案都覆盖到） */
const NOT_LOGGED_IN_PATTERNS = [
  /not logged in/i,
  /please (?:run )?(?:meegle )?auth login/i,
  /auth login/i,
  /登录已过期|未登录|请先登录|重新登录/i,
  /token (?:expired|invalid|is required)/i,
  /unauthorized/i,
];

/** 权限类失败特征：只用于区分「去要权限」与「其它读取失败」，不猜具体接口 */
const NO_ACCESS_PATTERNS = [
  /permission denied/i,
  /no permission/i,
  /forbidden/i,
  /not authorized/i,
  /\b403\b/,
  /无权|没有权限|权限不足|无访问权限/i,
];

/**
 * 把一次 CLI 结果归因成原因码。
 * 返回 null 表示「命令成功」。
 */
export function classifyMeegleFailure(result: MeegleExecResult): MeegleError | null {
  const spawnError = result.spawnError ?? "";
  // 成功就是不成功，不做文案猜测：工单标题里出现「未登录」「登录已过期」这类字样很常见
  // （实测 query 结果里就有），把它们当成鉴权失败会把整次读取误判成未登录。
  if (result.code === 0 && !spawnError) {
    return null;
  }
  // 失败时先看 stderr（CLI 的错误都打在这里）；stderr 为空才退回 stdout，
  // 避免正常数据里的业务文案干扰归因。
  const text = result.stderr.trim() ? result.stderr : result.stdout;
  // 进程没起来 / 找不到命令 / 找不到 node：都归「CLI 不可用」，界面据此提示装 CLI 或修 PATH
  if (
    spawnError === "ENOENT" ||
    result.code === 127 ||
    /command not found/i.test(text) ||
    /env: node: No such file or directory/i.test(text) ||
    /No such file or directory.*\bmeegle\b/i.test(text)
  ) {
    return new MeegleError(MEEGLE_CLI_MISSING);
  }
  if (NOT_LOGGED_IN_PATTERNS.some((pattern) => pattern.test(text))) {
    return new MeegleError(MEEGLE_NOT_LOGGED_IN);
  }
  if (NO_ACCESS_PATTERNS.some((pattern) => pattern.test(text))) {
    return new MeegleError(MEEGLE_NO_ACCESS);
  }
  if (spawnError === "ETIMEDOUT") {
    return new MeegleError(MEEGLE_CLI_FAILED, "timeout");
  }
  if (result.code !== 0) {
    return new MeegleError(MEEGLE_CLI_FAILED, firstLine(text));
  }
  return null;
}

function firstLine(text: string): string {
  const line = text
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return (line ?? "").slice(0, 120);
}

/** 取错误对象对应的原因码（MeegleError 直接用 code，其余按 unknown 处理） */
export function meegleErrorCode(error: unknown): string {
  if (error instanceof MeegleError) {
    return error.code;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/^meegle_|^state_filter_/.test(message)) {
    return message.split(":")[0]!.trim();
  }
  return MEEGLE_CLI_FAILED;
}

/**
 * 跑一条 CLI 命令并解析 JSON。
 * 命令失败、输出不是 JSON、返回体里带 `error` 都抛 MeegleError（绝不返回空对象冒充成功）。
 */
export async function meegleJson(
  exec: MeegleExec,
  args: string[],
): Promise<Record<string, unknown>> {
  const result = await exec(args);
  const failure = classifyMeegleFailure(result);
  if (failure) {
    throw failure;
  }
  const text = (result.stdout || result.stderr).trim();
  if (!text) {
    throw new MeegleError(MEEGLE_CLI_FAILED, "empty output");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 输出不是 JSON：多为 CLI 版本不兼容或半途打印了日志
    throw new MeegleError(MEEGLE_CLI_FAILED, firstLine(text));
  }
  if (!parsed || typeof parsed !== "object") {
    throw new MeegleError(MEEGLE_CLI_FAILED, "unexpected output");
  }
  const body = parsed as Record<string, unknown>;
  const apiError = body["error"];
  if (apiError && typeof apiError === "object") {
    throw (
      classifyMeegleFailure({ ...result, code: 1, stderr: JSON.stringify(apiError) }) ??
      new MeegleError(MEEGLE_CLI_FAILED, "api_error")
    );
  }
  return body;
}

/** 同步版本的 JSON 解析（只在设置迁移里用） */
export function meegleJsonSync(args: string[]): Record<string, unknown> | null {
  const result = execMeegleSync(args);
  if (classifyMeegleFailure(result)) {
    return null;
  }
  try {
    const parsed = JSON.parse((result.stdout || result.stderr).trim()) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const body = parsed as Record<string, unknown>;
    if (body["error"]) {
      return null;
    }
    return body;
  } catch {
    return null;
  }
}

/* ---------------- 项目空间 ---------------- */

/** 项目列表内存缓存时长：空间列表很少变，但也不能让「刚新建的空间」永远看不到 */
const PROJECT_CACHE_TTL_MS = 5 * 60_000;

let projectCache: { at: number; projects: WorkProjectSummary[] } | null = null;

/** 清掉项目列表缓存（测试与「刷新项目列表」按钮用） */
export function invalidateMeegleProjectCache(): void {
  projectCache = null;
}

/**
 * `meegle project search`（省略 --project-key 时是「最近访问」口径）。
 * 失败一律抛出可识别原因码，不返回空数组。
 */
export async function searchProjects(
  exec: MeegleExec,
  options: { now?: number } = {},
): Promise<WorkProjectSummary[]> {
  const now = options.now ?? Date.now();
  if (projectCache && now - projectCache.at < PROJECT_CACHE_TTL_MS) {
    return projectCache.projects;
  }
  const body = await meegleJson(exec, ["project", "search", "--page-num", "1"]);
  const raw = Array.isArray(body["projects"]) ? (body["projects"] as unknown[]) : [];
  const projects: WorkProjectSummary[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const name = typeof record["name"] === "string" ? record["name"].trim() : "";
    const key = typeof record["project_key"] === "string" ? record["project_key"].trim() : "";
    const simpleName =
      typeof record["simple_name"] === "string" ? record["simple_name"].trim() : "";
    if (!name || !key) {
      continue;
    }
    projects.push({ name, key, simpleName: simpleName || key });
  }
  projectCache = { at: now, projects };
  return projects;
}

/**
 * 把旧的项目链接解析成空间标识（`meegle url decode`，离线解析，不联网）。
 * 解析不出 simple_name 返回 null：旧链接的 host/path 可能是私有化部署或非工单页，
 * 这种情况留给用户手动选空间，不猜。
 */
export function decodeProjectKeyFromUrl(url: string): string | null {
  const body = meegleJsonSync(["url", "decode", "--url", url]);
  const simpleName = body?.["simple_name"];
  if (typeof simpleName !== "string") {
    return null;
  }
  const key = simpleName.trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(key) ? key : null;
}
