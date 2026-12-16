import { BrowserWindow, ipcMain } from "electron";

import { listSkillFiles, listSkills, readSkillFile, readSkillPanel } from "@vela/skills";

import type {
  AgentSettings,
  SkillFileContent,
  SkillFileInfo,
  SkillPanelInfo,
  SkillSummary,
  WebSearchApiProviderId,
  WebSearchStatus,
  PermissionMode,
} from "@vela/shared";
import { PERMISSION_MODES } from "@vela/shared";
import { detectCliRuntimes, type CliRuntimeInfo } from "./cli-runtime";
import { showOpenDialogSafe } from "./dialog-safe";
import { currentLocale } from "./i18n";
import { syncLarkGatewayWithSettings } from "./lark/ipc";
import { localizedPromptPresets } from "./prompt-presets";
import { rebuildSandbox } from "./sandbox";
import {
  getWebSearchStatus,
  saveWebSearchApiKey,
  WEB_SEARCH_API_PROVIDERS,
} from "./websearch-auth-store";
import { loadAgentSettings, saveAgentSettings, zenSandboxRoot } from "./zen-dir";
import { pluginSkillPaths } from "./codex-plugins";
import { getCuaService } from "./abilities/cua";

/**
 * Agent 域 IPC：agent 设置（~/.zen/config.json）、技能列表、沙箱、提示词预设、
 * 网络搜索供应商 Key。MCP 配置在 mcp-ipc.ts，云同步在 config-sync.ts。
 */

export function registerAgentIpc(
  broadcast: (channel: string, payload: unknown) => void,
  applyPermissionMode: (mode: PermissionMode) => Promise<void>,
): void {
  let settingsWrites = Promise.resolve();
  ipcMain.handle("agent:get-settings", async (): Promise<AgentSettings> => {
    return loadAgentSettings();
  });

  ipcMain.handle(
    "agent:set-settings",
    (_event, partial: Partial<AgentSettings>): Promise<AgentSettings> => {
      if (!partial || typeof partial !== "object") {
        return loadAgentSettings();
      }
      if (partial.permissionMode !== undefined && !PERMISSION_MODES.some((item) => item.id === partial.permissionMode)) {
        return Promise.reject(new Error("无效的权限模式"));
      }
      // Preserve settings order when several windows change policy at once.
      const operation = settingsWrites.then(async () => {
        const previous = await loadAgentSettings();
        const next = await saveAgentSettings(partial);
        getCuaService().setEnabled(next.cuaEnabled === true);
        try {
          if (previous.permissionMode !== next.permissionMode) await applyPermissionMode(next.permissionMode);
        } finally {
          // Disk is already saved; even a failed worker update must not leave other windows stale.
          broadcast("agent:settings-changed", next);
        }
        void syncLarkGatewayWithSettings(next);
        return next;
      });
      settingsWrites = operation.then(() => undefined, () => undefined);
      return operation;
    },
  );

  ipcMain.handle("agent:list-skills", async (): Promise<SkillSummary[]> => {
    const settings = await loadAgentSettings();
    return listSkills(await pluginSkillPaths(settings.skillExtraPaths));
  });

  // 技能调用 tag 弹窗：技能目录文件枚举（dir 来自 listSkills 结果，仍在 @vela/skills 内做根目录校验）
  ipcMain.handle(
    "agent:skill-files",
    async (_event, dir: string): Promise<SkillFileInfo[]> => {
      const settings = await loadAgentSettings();
      return listSkillFiles(String(dir ?? ""), await pluginSkillPaths(settings.skillExtraPaths));
    },
  );

  ipcMain.handle(
    "agent:read-skill-file",
    async (_event, dir: string, path: string): Promise<SkillFileContent> => {
      const settings = await loadAgentSettings();
      return readSkillFile(String(dir ?? ""), String(path ?? ""), await pluginSkillPaths(settings.skillExtraPaths));
    },
  );

  // 技能面板清单：读技能目录里的 panel.json（缺清单/越权/非法一律 null，渲染层回退不显示）
  ipcMain.handle(
    "agent:skill-panel",
    async (_event, dir: string): Promise<SkillPanelInfo | null> => {
      const settings = await loadAgentSettings();
      return readSkillPanel(String(dir ?? ""), await pluginSkillPaths(settings.skillExtraPaths));
    },
  );

  ipcMain.handle("agent:pick-directory", async (event): Promise<string | null> => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      title: "选择目录",
      properties: ["openDirectory"],
    };
    const result = await showOpenDialogSafe(win, options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  ipcMain.handle("agent:prompt-presets", async () =>
    localizedPromptPresets(await currentLocale()),
  );

  // 外部 CLI 探测：只报告本机是否已安装，不安装、不探测登录态
  ipcMain.handle("agent:cli-runtimes", (): CliRuntimeInfo[] => detectCliRuntimes());

  ipcMain.handle("agent:sandbox-dir", () => zenSandboxRoot());

  ipcMain.handle("agent:rebuild-sandbox", async (_event, projectPath: string) => {
    if (typeof projectPath !== "string" || !projectPath) {
      return { ok: false, error: "invalid project path" };
    }
    try {
      const dir = await rebuildSandbox(projectPath);
      return { ok: true, dir };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "重建隔离区失败",
      };
    }
  });

  ipcMain.handle("agent:websearch-status", async (): Promise<WebSearchStatus> => {
    return getWebSearchStatus();
  });

  ipcMain.handle(
    "agent:websearch-set-key",
    async (
      _event,
      provider: WebSearchApiProviderId,
      key: string | null,
    ): Promise<WebSearchStatus> => {
      // 渲染层传来的 provider 不可信：非法值不落库也不抛，返回当前状态（与 set-settings 容错口径一致）
      if (!(WEB_SEARCH_API_PROVIDERS as readonly string[]).includes(provider)) {
        return getWebSearchStatus();
      }
      await saveWebSearchApiKey(provider, key);
      return getWebSearchStatus();
    },
  );
}
