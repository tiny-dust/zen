import { defineStore } from "pinia";
import { ref } from "vue";

import type { ExpertTeam } from "@vela/shared";

import { i18n } from "@/locales";

/**
 * 专家团队（会话信息面板「团队」节与团队编辑器共用）。
 * 保存/删除成功即用主进程返回值覆盖本地列表；失败只抛错由调用方提示，不改动现有列表。
 */
export const useTeamsStore = defineStore("teams", () => {
  const teams = ref<ExpertTeam[]>([]);
  const loading = ref(false);
  const loaded = ref(false);
  const error = ref("");

  function requireZen() {
    const zen = window.vela;
    if (!zen?.teams) {
      throw new Error(i18n.global.t("shell.teamsUnavailable"));
    }
    return zen.teams;
  }

  async function load(force = false): Promise<ExpertTeam[]> {
    const zen = window.vela;
    if (!zen?.teams) {
      return teams.value;
    }
    if (loaded.value && !force) {
      return teams.value;
    }
    loading.value = true;
    error.value = "";
    try {
      teams.value = await zen.teams.list();
      loaded.value = true;
      return teams.value;
    } catch (err) {
      error.value = i18n.global.t("shell.teamLoadFailed", { error: messageOf(err) });
      return teams.value;
    } finally {
      loading.value = false;
    }
  }

  /** 新增或替换一条团队（按 id 判断）；失败抛错，调用方保留表单内容 */
  async function save(team: ExpertTeam): Promise<ExpertTeam[]> {
    const api = requireZen();
    const exists = teams.value.some((item) => item.id === team.id);
    const next = exists
      ? teams.value.map((item) => (item.id === team.id ? team : item))
      : [...teams.value, team];
    const rows = await api.save(next);
    teams.value = rows;
    loaded.value = true;
    error.value = "";
    return rows;
  }

  async function remove(id: string): Promise<ExpertTeam[]> {
    const api = requireZen();
    const rows = await api.delete(id);
    teams.value = rows;
    loaded.value = true;
    error.value = "";
    return rows;
  }

  return { teams, loading, loaded, error, load, save, remove };
});

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
