import { ipcMain, shell } from "electron";

import { createMcpClient, runBrowserAuthorization } from "@vela/mcp-client";

import type { McpDiscoveredServer, McpServerConfig, McpServerStatus, McpToolInfo } from "@vela/shared";
import type { McpClient } from "@vela/mcp-client";
import { clearMcpAuthExcept, getValidAccessToken, saveMcpAuthEntry } from "./mcp-auth-store";
import { installPlugin, listPlugins, pluginServers, setPluginEnabled, uninstallPlugin } from "./codex-plugins";
import { scanMcpSources } from "./mcp-scan";
import { currentLocale, mainT } from "./i18n";
import { readMcpConfig, writeMcpConfig } from "./zen-dir";

/**
 * MCP 进程池：按 ~/.zen/mcp.json 管理服务器，惰性连接，工具清单缓存。
 * agent:run 时从这里取已启用 server 的工具桥接进 ToolLoopAgent。
 */

const clients = new Map<string, McpClient>();
const toolsCache = new Map<string, McpToolInfo[]>();
/** 每个 client 建立时的配置签名；同 id 配置变化后据此重启旧进程并作废缓存 */
const configSignatures = new Map<string, string>();
const preparingClients = new WeakMap<McpClient, Promise<void>>();

function configSignature(config: McpServerConfig): string {
  return JSON.stringify([
    config.name,
    config.transport,
    config.command ?? "",
    config.pluginRoot ?? "",
    config.args ?? [],
    config.env ?? {},
    config.url ?? "",
    config.headers ?? {},
    config.enabled,
  ]);
}

function dropClient(id: string): void {
  clients.get(id)?.shutdown();
  clients.delete(id);
  toolsCache.delete(id);
  configSignatures.delete(id);
}

function clientFor(config: McpServerConfig): McpClient {
  const signature = configSignature(config);
  const existing = clients.get(config.id);
  if (existing) {
    if (configSignatures.get(config.id) === signature) {
      return existing;
    }
    dropClient(config.id);
  }
  const client = createMcpClient(config);
  clients.set(config.id, client);
  configSignatures.set(config.id, signature);
  return client;
}

/** 远程服务注入已存 OAuth token；本地 stdio 或无凭据时原样返回。token 变化会体现在签名里，从而触发重连 */
async function configWithAuth(config: McpServerConfig, forceRefresh = false): Promise<McpServerConfig> {
  if (config.id.startsWith("plugin:") || (config.transport !== "http" && config.transport !== "sse")) {
    return config;
  }
  const token = await getValidAccessToken(config.id, { forceRefresh });
  if (!token) {
    return config;
  }
  return {
    ...config,
    headers: {
      ...Object.fromEntries(Object.entries(config.headers ?? {}).filter(([key]) => key.toLowerCase() !== "authorization")),
      Authorization: `Bearer ${token}`,
    },
  };
}

function prepareClient(client: McpClient, id: string): Promise<void> {
  const existing = preparingClients.get(client);
  if (existing) return existing;
  const operation = (async () => {
    if (client.requiresAuth) toolsCache.delete(id);
    if (!client.isConnected || client.requiresAuth) await client.connect();
    if (!toolsCache.has(id)) {
      const tools = await client.listTools();
      // A settings edit may have replaced the client while the request was pending.
      if (clients.get(id) !== client) throw new Error("MCP configuration changed while connecting");
      toolsCache.set(id, tools);
    }
  })().finally(() => preparingClients.delete(client));
  preparingClients.set(client, operation);
  return operation;
}

/** Only handshake/list requests may be retried after renewal; never replay tools/call. */
async function readyClient(config: McpServerConfig): Promise<McpClient> {
  const wasUnauthorized = clients.get(config.id)?.requiresAuth === true;
  const authenticated = await configWithAuth(config, wasUnauthorized);
  let client = clientFor(authenticated);
  try {
    await prepareClient(client, config.id);
  } catch (error) {
    if (clients.get(config.id) === client) toolsCache.delete(config.id);
    if (!client.requiresAuth || wasUnauthorized) throw error;
    const refreshed = await configWithAuth(config, true);
    if (configSignature(refreshed) === configSignature(authenticated)) throw error;
    client = clientFor(refreshed);
    await prepareClient(client, config.id);
  }
  return client;
}

async function collectStatuses(servers: McpServerConfig[]): Promise<McpServerStatus[]> {
  const locale = await currentLocale();
  return Promise.all(
    servers.map(async (config) => {
      if (!config.enabled) {
        return { config, state: "stopped" as const, tools: [] };
      }
      try {
        await readyClient(config);
      } catch (error) {
        // 401 挑战单独标 needs-auth，UI 据此展示「去授权」入口而不是普通报错
        if (clients.get(config.id)?.requiresAuth) {
          return { config, state: "needs-auth" as const, error: mainT(locale, "mcp.needsAuth"), tools: [] };
        }
        return {
          config,
          state: "error" as const,
          error: error instanceof Error ? error.message : String(error),
          tools: [],
        };
      }
      return { config, state: "running" as const, tools: toolsCache.get(config.id) ?? [] };
    }),
  );
}

/** 同一 serverId 的浏览器授权防重入：往返可能持续数十秒，重复点击复用进行中的 Promise */
const inFlightAuthorizations = new Map<string, Promise<McpServerStatus[]>>();

async function runAuthorization(serverId: string): Promise<McpServerStatus[]> {
  const locale = await currentLocale();
  const { servers } = await readMcpConfig();
  const config = servers.find((item) => item.id === serverId);
  if (!config) {
    throw new Error(mainT(locale, "mcp.serverNotFound", { id: serverId }));
  }
  if (config.id.startsWith("plugin:") || (config.transport !== "http" && config.transport !== "sse")) {
    throw new Error(mainT(locale, "mcp.stdioNoAuth"));
  }
  // 401 时 client 里留着 WWW-Authenticate 挑战，传给授权流程可精确匹配 scope/resource
  const challenge = clients.get(serverId)?.authChallenge ?? null;
  const result = await runBrowserAuthorization(config, {
    challenge,
    openExternal: (url) => {
      void shell.openExternal(url);
    },
  });
  await saveMcpAuthEntry(serverId, result.tokens, result.registration);
  // 旧 client 是 401 未授权连接，丢弃后下方 collectStatuses 会带上新 token 惰性重建
  dropClient(serverId);
  const { servers: next } = await readMcpConfig();
  return collectStatuses(next);
}

function authorizeServer(serverId: string): Promise<McpServerStatus[]> {
  const inFlight = inFlightAuthorizations.get(serverId);
  if (inFlight) {
    return inFlight;
  }
  const promise = runAuthorization(serverId).finally(() => {
    inFlightAuthorizations.delete(serverId);
  });
  inFlightAuthorizations.set(serverId, promise);
  return promise;
}

async function runtimeServers() {
  const [{ servers }, plugins] = await Promise.all([readMcpConfig(), pluginServers()]);
  const additional = plugins.filter(plugin => !servers.some(server => server.name === plugin.name || server.id === plugin.id));
  for (const id of clients.keys()) {
    if (id.startsWith("plugin:") && !additional.some(server => server.id === id)) dropClient(id);
  }
  return [...servers, ...additional];
}

export function registerMcpIpc(host?: () => Electron.WebContents | undefined): void {
  const checkSender = (event: Electron.IpcMainInvokeEvent) => {
    if (!event.sender || event.sender !== host?.() || event.senderFrame !== event.sender.mainFrame) throw new Error("Unauthorized");
  };
  ipcMain.handle("plugins:list", async event => {
    checkSender(event);
    const plugins = await listPlugins();
    await runtimeServers();
    return plugins;
  });
  ipcMain.handle("plugins:set-enabled", async (event, id: string, revision: string, enabled: boolean) => {
    checkSender(event);
    const plugins = await setPluginEnabled(id, revision, enabled);
    await runtimeServers();
    return plugins;
  });
  ipcMain.handle("plugins:install", async (event, sourceDir: string) => {
    checkSender(event);
    if (typeof sourceDir !== "string" || !sourceDir.trim()) throw new Error("Invalid plugin directory");
    const plugins = await installPlugin(sourceDir);
    await runtimeServers();
    return plugins;
  });
  ipcMain.handle("plugins:uninstall", async (event, id: string, revision: string) => {
    checkSender(event);
    const plugins = await uninstallPlugin(id, revision);
    await runtimeServers();
    return plugins;
  });
  ipcMain.handle("mcp:list", async (): Promise<McpServerStatus[]> => {
    const { servers } = await readMcpConfig();
    return collectStatuses(servers);
  });

  // 扫描当前仓库与系统里已有的 MCP 配置，供设置页一键导入
  ipcMain.handle(
    "mcp:scan",
    async (_event, workspaceRoot?: string): Promise<McpDiscoveredServer[]> => {
      const { servers } = await readMcpConfig();
      return scanMcpSources(workspaceRoot, servers);
    },
  );

  ipcMain.handle("mcp:set-servers", async (_event, servers: McpServerConfig[]) => {
    if (!Array.isArray(servers)) {
      return [];
    }
    // 关掉被移除/禁用的进程；同 id 但配置变化的也要作废旧进程与缓存，随后按新配置惰性重建
    const nextById = new Map(servers.map((item) => [item.id, item]));
    for (const id of [...clients.keys()]) {
      const next = nextById.get(id);
      const unchanged = next?.enabled && configSignatures.get(id) === configSignature(next);
      if (!unchanged) {
        dropClient(id);
      }
    }
    await writeMcpConfig(servers);
    // 已移除服务的 OAuth 凭据一并清掉，避免 ~/.zen/mcp-auth.json 残留孤儿密文
    await clearMcpAuthExcept(servers.map((item) => item.id));
    return collectStatuses(servers);
  });

  ipcMain.handle("mcp:authorize", (_event, serverId: string): Promise<McpServerStatus[]> => {
    return authorizeServer(serverId);
  });
}

/** 已启用 server 的工具桥接描述（agent:run 组装 ToolSet 用，带 serverName） */
export interface McpToolSpec {
  serverId: string;
  serverName: string;
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}
export interface McpConnectionIssue {
  serverName: string;
  message: string;
  requiresAuth: boolean;
}

export async function collectMcpReadiness(): Promise<{ tools: McpToolSpec[]; issues: McpConnectionIssue[] }> {
  const servers = await runtimeServers();
  const readiness = await Promise.all(servers.filter(config => config.enabled).map(async config => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        readyClient(config),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { timedOut = true; reject(new Error("MCP readiness timeout")); }, 5000);
        }),
      ]);
      return { tools: (toolsCache.get(config.id) ?? []).map((tool) => ({ ...tool, serverName: config.name })), issues: [] };
    } catch {
      const requiresAuth = clients.get(config.id)?.requiresAuth === true;
      // Do not copy provider bodies/headers into model instructions; they can contain credentials.
      const issue: McpConnectionIssue = {
        serverName: config.name,
        requiresAuth,
        message: requiresAuth
          ? "需要在 MCP 设置中重新授权；服务已配置，不需要重复添加。"
          : timedOut
            ? "连接超时，本轮暂不提供该服务工具；请检查 MCP 设置中的状态后重试。"
            : "连接或工具列表读取失败；请检查 MCP 设置中的服务状态，不要调用旧的工具名。",
      };
      return { tools: [], issues: [issue] };
    } finally {
      clearTimeout(timer);
    }
  }));
  return { tools: readiness.flatMap(item => item.tools), issues: readiness.flatMap(item => item.issues) };
}

export async function enabledMcpTools(): Promise<McpToolSpec[]> {
  return (await collectMcpReadiness()).tools;
}

/** 按 "mcp.<serverName>.<toolName>" 调用（serverName 是配置里的 name 字段） */
export async function callMcpTool(
  serverName: string,
  toolName: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<{ ok: boolean; text: string; error?: string; html?: string }> {
  // 文案与 mcp-client 的取消错误一致，让人一眼看出是取消而不是超时
  const cancelled = { ok: false, text: "", error: "MCP tools/call 已取消" };
  if (signal?.aborted) {
    return cancelled;
  }
  const servers = await runtimeServers();
  const config = servers.find((item) => item.enabled && item.name === serverName);
  if (!config) {
    return {
      ok: false,
      text: "",
      error: mainT(await currentLocale(), "mcp.toolServerMissing", { name: serverName }),
    };
  }
  const authFailure = { ok: false, text: "", error: `MCP 服务「${serverName}」授权已失效；请在 MCP 设置中刷新或重新授权。服务已配置，无需重复安装；本次工具不会自动重试。` };
  let client: McpClient;
  try {
    client = await readyClient(config);
  } catch (error) {
    if (clients.get(config.id)?.requiresAuth) return authFailure;
    throw error;
  }
  // 握手本身不打断；握手期间被取消就不再发 tools/call
  if (signal?.aborted) {
    return cancelled;
  }
  const result = await client.callTool(toolName, args, signal);
  if (client.requiresAuth) {
    toolsCache.delete(config.id);
    return authFailure;
  }
  return result;
}

export function shutdownMcp(): void {
  for (const client of clients.values()) {
    client.shutdown();
  }
  clients.clear();
  toolsCache.clear();
  configSignatures.clear();
}
