import { defineStore } from "pinia";
import { ref } from "vue";

import type { LocalPlugin } from "@vela/shared";
import { syncPluginExtensions } from "@/lib/plugin-extensions";

/** 系统插件状态：Codex 缓存插件 + Vela 自管插件统一在这里加载、启用、安装、卸载 */
export const usePluginsStore = defineStore("plugins", () => {
  const plugins = ref<LocalPlugin[]>([]);
  const loaded = ref(false);
  const busy = ref(false);
  const error = ref("");

  function apply(next: LocalPlugin[]): LocalPlugin[] {
    plugins.value = next;
    loaded.value = true;
    error.value = "";
    syncPluginExtensions(next);
    return next;
  }

  async function refresh(): Promise<LocalPlugin[]> {
    const api = window.vela?.plugins;
    if (!api) {
      return apply([]);
    }
    if (busy.value) return plugins.value;
    busy.value = true;
    error.value = "";
    try {
      return apply(await api.list());
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      apply([]);
      return [];
    } finally {
      busy.value = false;
    }
  }

  async function setEnabled(item: LocalPlugin, enabled: boolean): Promise<boolean> {
    const api = window.vela?.plugins;
    if (!api || busy.value) return false;
    busy.value = true;
    error.value = "";
    try {
      apply(await api.setEnabled(item.id, item.revision, enabled));
      return true;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function install(sourceDir: string): Promise<boolean> {
    const api = window.vela?.plugins;
    if (!api || busy.value) return false;
    busy.value = true;
    error.value = "";
    try {
      apply(await api.install(sourceDir));
      return true;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function uninstall(item: LocalPlugin): Promise<boolean> {
    const api = window.vela?.plugins;
    if (!api || busy.value) return false;
    busy.value = true;
    error.value = "";
    try {
      apply(await api.uninstall(item.id, item.revision));
      return true;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  return { plugins, loaded, busy, error, refresh, setEnabled, install, uninstall };
});
