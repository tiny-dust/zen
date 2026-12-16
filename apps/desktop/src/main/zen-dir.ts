import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { app } from "electron";

import type { AgentSettings, BrowserSettings, CommandApprovalRule, McpServerConfig } from "@vela/shared";
import { DEFAULT_AGENT_SETTINGS, DEFAULT_BROWSER_SETTINGS, PERMISSION_MODES } from "@vela/shared";
import { zenCacheRoot, zenRoot, zenSkillsRoot, zenWorktreesRoot } from "./user-paths";
import { settingsWriteQueue, writeSettingsJson } from "./settings-storage";

/**
 * ~/.vela 用户域目录（ADR-004）：技能、MCP、隔离区、agent 设置、本地加密密钥。
 * 凭据密文落 userData / SQLite，加密密钥为 ~/.vela/db/.secret-key（aes:v1，见 secret.ts）。
 */

export { zenCacheRoot, zenRoot, zenSkillsRoot, zenWorktreesRoot };

export function zenConfigFile(): string {
  return join(zenRoot(), "config.json");
}

export function zenMcpFile(): string {
  return join(zenRoot(), "mcp.json");
}

export function zenSandboxRoot(): string {
  return join(zenRoot(), "sandbox");
}

/** 无项目会话的 Agent 工作目录：~/.vela/cache/sessions/<sessionId>（按会话隔离，不污染主目录） */
export function sessionCacheDir(sessionId: string): string {
  return join(zenCacheRoot(), "sessions", sessionId);
}

/** 公共区新会话的文件和 Git 面板可能先于首轮 Agent 运行读取目录。 */
export async function ensureSessionCacheDir(sessionId: string): Promise<string> {
  if (!sessionId.trim() || sessionId === "." || sessionId === ".." || /[\\/:\0]/.test(sessionId)) {
    throw new Error("无效的会话标识");
  }
  const dir = sessionCacheDir(sessionId);
  await ensureDir(dir);
  return dir;
}

export function zenMemoryDir(): string {
  return join(zenRoot(), "memory");
}

/** 生图素材库：生成结果按文件存放（文件名即记录 id），元数据落同名 .json */
export function zenImagesDir(): string {
  return join(zenRoot(), "images");
}

/** 应用域 userData（auth/settings/db），与 ~/.vela 分离 */
export function appDataDir(): string {
  return app.getPath("userData");
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

const saveConfig = settingsWriteQueue();

async function readConfig(forUpdate = false): Promise<Record<string, unknown>> {
  await ensureDir(zenRoot());
  try {
    const raw: unknown = JSON.parse(await readFile(zenConfigFile(), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("无效配置");
    return raw as Record<string, unknown>;
  } catch (error) {
    if (!forUpdate || (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("无法读取 config.json，已保留原文件。请检查格式和访问权限。", { cause: error });
  }
}

export async function readMcpConfig(): Promise<{ servers: McpServerConfig[] }> {
  await ensureDir(zenRoot());
  try {
    const raw = await readFile(zenMcpFile(), "utf8");
    const parsed = JSON.parse(raw) as { servers?: McpServerConfig[] };
    return { servers: Array.isArray(parsed.servers) ? parsed.servers : [] };
  } catch {
    return { servers: [] };
  }
}

export async function writeMcpConfig(servers: McpServerConfig[]): Promise<void> {
  await writeSettingsJson(zenMcpFile(), { servers });
}

/** 初始化 ~/.vela 目录，仅在 config.json 不存在时创建默认配置。 */
export async function initZenDir(): Promise<void> {
  await Promise.all([
    ensureDir(zenRoot()),
    ensureDir(zenSkillsRoot()),
    ensureDir(zenSandboxRoot()),
    ensureDir(zenWorktreesRoot()),
    ensureDir(zenCacheRoot()),
    ensureDir(zenMemoryDir()),
  ]);
  try {
    await writeFile(zenConfigFile(), JSON.stringify(DEFAULT_AGENT_SETTINGS, null, 2), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** 命令前缀审批规则清洗：非数组/空 pattern/非法 decision 过滤，合法条目 trim pattern */
function sanitizeApprovalRules(rules: unknown): CommandApprovalRule[] {
  if (!Array.isArray(rules)) {
    return [];
  }
  return rules
    .filter(
      (item): item is CommandApprovalRule =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as CommandApprovalRule).pattern === "string" &&
        (item as CommandApprovalRule).pattern.trim().length > 0 &&
        ((item as CommandApprovalRule).decision === "allow" ||
          (item as CommandApprovalRule).decision === "ask"),
    )
    .map((item) => ({ pattern: item.pattern.trim(), decision: item.decision }));
}

function promptOverrides(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([key, value]) =>
    /^[a-z\d-]+:(zh|en|distilled)$/.test(key) && typeof value === "string" && value.trim(),
  ));
}

function agentSettings(raw: Record<string, unknown>): AgentSettings {
  // 只返回 Agent 字段。旧窗口保存快照时不能把 browser 或未来版本的数据带回写入。
  const stored = Object.fromEntries(
    Object.keys(DEFAULT_AGENT_SETTINGS).filter((key) => Object.hasOwn(raw, key)).map((key) => [key, raw[key]]),
  ) as Partial<AgentSettings>;
  return {
    ...DEFAULT_AGENT_SETTINGS,
    ...stored,
    permissionMode: PERMISSION_MODES.find((item) => item.id === stored.permissionMode)?.id ?? DEFAULT_AGENT_SETTINGS.permissionMode,
    skillExtraPaths: Array.isArray(stored.skillExtraPaths)
      ? stored.skillExtraPaths.filter((path) => typeof path === "string")
      : [],
    prompt: { ...DEFAULT_AGENT_SETTINGS.prompt, ...stored.prompt },
    promptOverrides: promptOverrides(stored.promptOverrides),
    // 旧配置缺 quickCommands 等新字段时按默认补齐，避免 undefined 进网关
    larkBridge: { ...DEFAULT_AGENT_SETTINGS.larkBridge, ...stored.larkBridge },
    // 旧配置缺审批规则表时按空表补齐；脏数据（空 pattern/非法 decision）清洗掉
    approvalRules: sanitizeApprovalRules(stored.approvalRules),
    approvalReviewer: stored.approvalReviewer === "assistant" ? "assistant" : "off",
  };
}

export async function loadAgentSettings(): Promise<AgentSettings> {
  return agentSettings(await readConfig());
}

export function saveAgentSettings(partial: Partial<AgentSettings>): Promise<AgentSettings> {
  return saveConfig(async () => {
    const raw = await readConfig(true);
    // 队列内按版本合并，两个窗口修改不同版本时互不覆盖。
    const next = agentSettings({
      ...raw, ...partial,
      promptOverrides: { ...promptOverrides(raw.promptOverrides), ...partial.promptOverrides },
    });
    await writeSettingsJson(zenConfigFile(), { ...raw, ...next });
    return next;
  });
}

/** 读取内嵌浏览器设置（config.json 顶层 browser 字段，与 AgentSettings 互不影响） */
function browserSettings(raw: Record<string, unknown>): BrowserSettings {
  const browser = (raw["browser"] ?? {}) as Partial<BrowserSettings>;
  return {
    ...DEFAULT_BROWSER_SETTINGS,
    ...browser,
    userAgent: typeof browser.userAgent === "string" ? browser.userAgent : DEFAULT_BROWSER_SETTINGS.userAgent,
    zoomPercent: typeof browser.zoomPercent === "number" && Number.isFinite(browser.zoomPercent)
      ? Math.min(300, Math.max(50, Math.round(browser.zoomPercent)))
      : DEFAULT_BROWSER_SETTINGS.zoomPercent,
    autoFillPasswords: typeof browser.autoFillPasswords === "boolean"
      ? browser.autoFillPasswords
      : DEFAULT_BROWSER_SETTINGS.autoFillPasswords,
    // pipBounds 只接受合法几何，脏数据回退缺省（悬浮窗居中由主进程兜底）
    pipBounds:
      browser.pipBounds &&
      Number.isFinite(browser.pipBounds.x) &&
      Number.isFinite(browser.pipBounds.y) &&
      Number.isFinite(browser.pipBounds.width) && browser.pipBounds.width > 40 &&
      Number.isFinite(browser.pipBounds.height) && browser.pipBounds.height > 40
        ? browser.pipBounds
        : null,
  };
}

export async function loadBrowserSettings(): Promise<BrowserSettings> {
  return browserSettings(await readConfig());
}

/** 保存内嵌浏览器设置（合并写入，不影响 config.json 其它字段） */
export function saveBrowserSettings(
  partial: Partial<BrowserSettings>,
): Promise<BrowserSettings> {
  return saveConfig(async () => {
    const raw = await readConfig(true);
    const next = browserSettings({ browser: { ...browserSettings(raw), ...partial } });
    await writeSettingsJson(zenConfigFile(), { ...raw, browser: next });
    return next;
  });
}
