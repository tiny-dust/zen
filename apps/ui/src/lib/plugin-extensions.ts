import { ref } from "vue";

import type { LocalPlugin, PluginCodeThemeExtension, PluginPanelExtension, PluginThemeExtension } from "@vela/shared";
import type { CodeThemeOption } from "@/lib/code-themes";

import { setPluginCodeThemes } from "@/lib/code-themes";
import { setPluginIconOverrides } from "@/lib/file-icons";

export interface ActivePluginPanel extends PluginPanelExtension {
  pluginId: string;
  pluginName: string;
}

/** 当前已启用插件贡献的扩展；由 usePluginsStore.refresh() 统一同步 */
export const pluginPanels = ref<ActivePluginPanel[]>([]);
export const pluginThemes = ref<Array<PluginThemeExtension & { pluginId: string }>>([]);

const STYLE_ID = "vela-plugin-theme";

function tokenBlock(tokens: Record<string, string> | undefined): string {
  if (!tokens) return "";
  return Object.entries(tokens)
    .filter(([key, value]) => /^--[A-Za-z0-9-]{1,60}$/.test(key) && typeof value === "string" && value.length <= 160 && !/[;{}]/.test(value))
    .map(([key, value]) => `${key}:${value}`)
    .join(";");
}

function applyThemeCss(themes: Array<PluginThemeExtension & { pluginId: string }>): void {
  let style = document.getElementById(STYLE_ID);
  if (!themes.length) {
    style?.remove();
    return;
  }
  const light = themes.map((theme) => tokenBlock(theme.light)).filter(Boolean).join(";");
  const dark = themes.map((theme) => tokenBlock(theme.dark)).filter(Boolean).join(";");
  const css = `${light ? `:root{${light}}` : ""}${dark ? `.dark{${dark}}` : ""}`;
  if (!css) {
    style?.remove();
    return;
  }
  if (!style) {
    style = document.createElement("style");
    style.id = STYLE_ID;
    document.head.appendChild(style);
  }
  style.textContent = css;
}

/** 把主进程返回的插件清单中的扩展投影到前端：主题、图标、代码高亮、右栏面板 */
export function syncPluginExtensions(plugins: LocalPlugin[]): void {
  const enabled = plugins.filter((plugin) => plugin.enabled);
  pluginPanels.value = enabled.flatMap((plugin) =>
    (plugin.extensions?.panels ?? []).map((panel) => ({
      ...panel,
      pluginId: plugin.id,
      pluginName: plugin.name,
    })),
  );
  pluginThemes.value = enabled.flatMap((plugin) =>
    plugin.extensions?.theme ? [{ ...plugin.extensions.theme, pluginId: plugin.id }] : [],
  );
  setPluginIconOverrides(Object.assign({}, ...enabled.map((plugin) => plugin.extensions?.icons ?? {})));
  const codeThemes: Array<PluginCodeThemeExtension & { label: string }> = enabled.flatMap(
    (plugin) => plugin.extensions?.codeThemes ?? [],
  );
  setPluginCodeThemes(
    codeThemes.map((theme) => ({
      id: theme.id,
      label: theme.label,
      light: theme.light,
      dark: theme.dark,
    })) as CodeThemeOption[],
  );
  applyThemeCss(pluginThemes.value);
}
