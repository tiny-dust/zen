import { BrowserWindow, ipcMain } from "electron";

import {
  exportConfigFile, importConfigFile, mergePortableCatalog, portableCatalog, previewConfigFile,
  type PortabilityGroup, type PortableCatalog,
} from "./config-portability";
import { showOpenDialogSafe, showSaveDialogSafe } from "./dialog-safe";
import { listProviders } from "./model-db";
import { PROMPT_PRESETS } from "./prompt-presets";
import { getStoredAuthTokens } from "./user-ipc";
import { loadAgentSettings, readMcpConfig, saveAgentSettings } from "./zen-dir";

import type { AgentSettings, SyncResult } from "@vela/shared";

/** 继续读取 v1 文件。只同步可迁移的元数据，审批、凭证、连接参数和自定义提示词留在本机。 */
interface SyncPayload {
  version: 1;
  exportedAt: number;
  providers: PortableCatalog["models"];
  agentSettings: { prompt?: Pick<AgentSettings["prompt"], "presetId" | "version"> };
  mcpServers: PortableCatalog["mcp"];
}

const GITHUB_API = "https://api.github.com";

function zenHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "zen-desktop",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
}

async function ensureRepo(token: string, login: string, repoName: string, create: boolean): Promise<string> {
  if (!/^[\w.-]{1,100}$/.test(repoName) || repoName === "." || repoName === "..") {
    throw new Error("同步仓库名称无效");
  }
  const check = await fetch(`${GITHUB_API}/repos/${login}/${repoName}`, {
    headers: zenHeaders(token),
  });
  if (check.ok) {
    if ((await check.json() as { private?: boolean }).private !== true) {
      throw new Error("仅支持使用私密仓库同步配置");
    }
    return `${login}/${repoName}`;
  }
  if (check.status !== 404 || !create) throw new Error(`无法访问同步仓库（HTTP ${check.status}）`);
  const created = await fetch(`${GITHUB_API}/user/repos`, {
    method: "POST",
    headers: zenHeaders(token),
    body: JSON.stringify({ name: repoName, private: true, auto_init: false }),
  });
  if (!created.ok) {
    const detail = await created.text();
    throw new Error(`创建同步仓库失败（HTTP ${created.status}）：${detail.slice(0, 200)}`);
  }
  if ((await created.json() as { private?: boolean }).private !== true) {
    throw new Error("无法确认新仓库为私密仓库，已停止上传");
  }
  return `${login}/${repoName}`;
}

async function getLogin(token: string): Promise<string> {
  const response = await fetch(`${GITHUB_API}/user`, { headers: zenHeaders(token) });
  if (!response.ok) {
    throw new Error(`获取 GitHub 身份失败（HTTP ${response.status}）`);
  }
  const data = (await response.json()) as { login: string };
  return data.login;
}

function syncPrompt(prompt: SyncPayload["agentSettings"]["prompt"]) {
  if (!prompt || !PROMPT_PRESETS.some((preset) => preset.id === prompt.presetId)) return undefined;
  const { presetId, version } = prompt;
  return { presetId, version: version === "zh" || version === "en" ? version : "distilled" } as const;
}

async function buildPayload(settings: AgentSettings): Promise<SyncPayload> {
  const [providers, { servers }] = await Promise.all([listProviders(), readMcpConfig()]);
  const catalog = portableCatalog(providers, servers);
  return {
    version: 1,
    exportedAt: Date.now(),
    providers: catalog.models,
    agentSettings: { prompt: syncPrompt(settings.prompt) },
    mcpServers: catalog.mcp,
  };
}

async function putConfigFile(
  token: string,
  repo: string,
  payload: SyncPayload,
): Promise<void> {
  const path = "zen-config.json";
  let sha: string | undefined;
  const existing = await fetch(`${GITHUB_API}/repos/${repo}/contents/${path}`, {
    headers: zenHeaders(token),
  });
  if (existing.ok) {
    sha = ((await existing.json()) as { sha?: string }).sha;
  } else if (existing.status !== 404) {
    throw new Error(`无法读取云端配置（HTTP ${existing.status}）`);
  }
  const content = Buffer.from(JSON.stringify(payload, null, 2), "utf8").toString("base64");
  const response = await fetch(`${GITHUB_API}/repos/${repo}/contents/${path}`, {
    method: "PUT",
    headers: zenHeaders(token),
    body: JSON.stringify({
      message: `zen config sync ${new Date().toISOString()}`,
      content,
      sha,
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`上传配置失败（HTTP ${response.status}）：${detail.slice(0, 200)}`);
  }
}

async function fetchConfigFile(token: string, repo: string): Promise<SyncPayload> {
  const response = await fetch(`${GITHUB_API}/repos/${repo}/contents/zen-config.json`, {
    headers: zenHeaders(token),
  });
  if (!response.ok) {
    throw new Error(
      response.status === 404
        ? "同步仓库里还没有 zen-config.json，请先在其他设备上传"
        : `下载配置失败（HTTP ${response.status}）`,
    );
  }
  const data = (await response.json()) as { content?: string; encoding?: string };
  if (!data.content || data.encoding !== "base64") {
    throw new Error("同步文件格式异常");
  }
  return JSON.parse(Buffer.from(data.content, "base64").toString("utf8")) as SyncPayload;
}

/** 旧版文件可能含有本机专用字段，导入前与导出共用白名单。 */
async function applyPayload(payload: SyncPayload): Promise<string> {
  if (payload?.version !== 1 || !Array.isArray(payload.providers) || !Array.isArray(payload.mcpServers)) {
    throw new Error("同步文件格式异常");
  }
  const catalog = portableCatalog(payload.providers, payload.mcpServers);
  const prompt = syncPrompt(payload.agentSettings?.prompt);
  await mergePortableCatalog(catalog, new Set(["models", "mcp"]), true);
  if (prompt) {
    const current = await loadAgentSettings();
    await saveAgentSettings({ prompt: { ...current.prompt, ...prompt } });
  }
  const modelCount = catalog.models.reduce((count, provider) => count + provider.models.length, 0);
  return `${catalog.models.length} 个供应器 / ${modelCount} 个模型`;
}

async function withToken(repoName: string, create: boolean): Promise<{ token: string; repo: string }> {
  const token = await getStoredAuthTokens();
  if (!token) {
    throw new Error("未登录 GitHub，无法同步配置");
  }
  const login = await getLogin(token);
  const repo = await ensureRepo(token, login, repoName || "zen-config", create);
  return { token, repo };
}

let pendingImport: { path: string; password: string; expiresAt: number } | null = null;
const PORTABILITY_GROUPS: PortabilityGroup[] = ["models", "agent", "browser", "mcp", "ui"];

export function registerSyncIpc(getMainWindow: () => BrowserWindow | null): void {
  const parentFor = (event: Electron.IpcMainInvokeEvent): BrowserWindow => {
    const parent = getMainWindow();
    if (!parent || parent.isDestroyed() || event.sender !== parent.webContents) {
      throw new Error("未经授权的配置请求");
    }
    return parent;
  };
  const failure = (error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : String(error) });

  ipcMain.handle("sync:export-file", async (event, password: unknown) => {
    try {
      const parent = parentFor(event);
      if (typeof password !== "string" || password.length < 12) throw new Error("导出密码至少 12 个字符");
      const selected = await showSaveDialogSafe(parent, {
        title: "导出配置", defaultPath: "zen-config.zenbackup",
        filters: [{ name: "Vela 配置备份", extensions: ["zenbackup"] }],
      });
      if (selected.canceled || !selected.filePath) return { ok: false, canceled: true };
      await exportConfigFile(selected.filePath, password);
      return { ok: true };
    } catch (error) { return failure(error); }
  });

  ipcMain.handle("sync:preview-import", async (event, password: unknown) => {
    pendingImport = null;
    try {
      const parent = parentFor(event);
      if (typeof password !== "string" || !password) throw new Error("请输入导入密码");
      const selected = await showOpenDialogSafe(parent, {
        title: "导入配置", properties: ["openFile"],
        filters: [{ name: "Vela 配置备份", extensions: ["zenbackup"] }],
      });
      if (selected.canceled || !selected.filePaths[0]) return { ok: false, canceled: true };
      const path = selected.filePaths[0];
      const preview = await previewConfigFile(path, password);
      pendingImport = { path, password, expiresAt: Date.now() + 10 * 60_000 };
      return {
        ok: true,
        preview: { sections: PORTABILITY_GROUPS.map((id) => ({ id, label: ({
          models: "模型", agent: "Agent 设置", browser: "浏览器设置", mcp: "MCP 服务", ui: "界面设置",
        })[id], count: preview.groups[id].incoming, existing: preview.groups[id].existing })) },
      };
    } catch (error) { return failure(error); }
  });

  ipcMain.handle("sync:apply-import", async (event, sectionIds: unknown) => {
    try {
      parentFor(event);
      if (!pendingImport || pendingImport.expiresAt < Date.now()) throw new Error("导入预览已过期，请重新选择文件");
      if (!Array.isArray(sectionIds) || !sectionIds.length || sectionIds.some((id) => !PORTABILITY_GROUPS.includes(id))) {
        throw new Error("请选择有效的导入分类");
      }
      const { path, password } = pendingImport;
      await importConfigFile(path, password, { groups: sectionIds, overwrite: true });
      pendingImport = null;
      broadcastAgentSettings(await loadAgentSettings());
      return { ok: true };
    } catch (error) { return failure(error); }
  });

  ipcMain.handle("sync:upload", async (event): Promise<SyncResult> => {
    try {
      parentFor(event);
      const settings = await loadAgentSettings();
      if (!settings.syncEnabled) {
        return { ok: false, error: "配置云同步未开启，请在设置中开启后重试" };
      }
      const payload = await buildPayload(settings);
      const { token, repo } = await withToken(settings.syncRepo ?? "zen-config", true);
      await putConfigFile(token, repo, payload);
      return { ok: true, repo, summary: `${payload.providers.length} 个供应器` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle("sync:download", async (event): Promise<SyncResult> => {
    try {
      parentFor(event);
      const settings = await loadAgentSettings();
      if (!settings.syncEnabled) {
        return { ok: false, error: "配置云同步未开启，请在设置中开启后重试" };
      }
      const { token, repo } = await withToken(settings.syncRepo ?? "zen-config", false);
      const payload = await fetchConfigFile(token, repo);
      const summary = await applyPayload(payload);
      broadcastAgentSettings(await loadAgentSettings());
      return { ok: true, repo, summary };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

function broadcastAgentSettings(settings: AgentSettings): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("agent:settings-changed", settings);
    }
  }
}
