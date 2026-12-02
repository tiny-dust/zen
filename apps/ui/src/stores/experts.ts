import { defineStore } from "pinia";
import { computed, ref } from "vue";

import type { ExpertProfile } from "@zen/shared";

import { i18n } from "@/locales";

/**
 * 专家配置（设置页编辑 / 轨迹与面板展示共用）。
 * 保存成功即用主进程返回值覆盖本地列表；失败只抛错由表单一侧提示，不改动现有列表。
 */
export const useExpertsStore = defineStore("experts", () => {
  const experts = ref<ExpertProfile[]>([]);
  const templates = ref<ExpertProfile[]>([]);
  const loading = ref(false);
  const loaded = ref(false);
  const error = ref("");

  const enabled = computed(() => experts.value.filter((item) => item.enabled));
  const byId = computed(() => new Map(experts.value.map((item) => [item.id, item])));

  async function load(force = false): Promise<ExpertProfile[]> {
    const zen = window.zen;
    if (!zen?.experts) {
      return experts.value;
    }
    if (loaded.value && !force) {
      return experts.value;
    }
    loading.value = true;
    error.value = "";
    try {
      experts.value = await zen.experts.list();
      loaded.value = true;
      return experts.value;
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
      return experts.value;
    } finally {
      loading.value = false;
    }
  }

  async function loadTemplates(): Promise<ExpertProfile[]> {
    const zen = window.zen;
    if (!zen?.experts) {
      return [];
    }
    try {
      templates.value = await zen.experts.templates();
    } catch {
      templates.value = [];
    }
    return templates.value;
  }

  /** 保存整份列表；失败抛错（调用方保留用户输入并提示） */
  async function save(next: ExpertProfile[]): Promise<ExpertProfile[]> {
    const zen = window.zen;
    if (!zen?.experts) {
      throw new Error(i18n.global.t("settings.agent.experts.unavailable"));
    }
    const rows = await zen.experts.save(next);
    experts.value = rows;
    loaded.value = true;
    error.value = "";
    return rows;
  }

  return { experts, templates, loading, loaded, error, enabled, byId, load, loadTemplates, save };
});
