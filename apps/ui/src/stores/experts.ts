import { defineStore } from "pinia";
import { computed, ref } from "vue";

import type { ExpertAiOptimizedPrompt, ExpertAiSuggestion, ExpertAiTarget, ExpertProfile } from "@vela/shared";

import { toPlain } from "@/lib/utils";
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
    const zen = window.vela;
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
    const zen = window.vela;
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
    const zen = window.vela;
    if (!zen?.experts) {
      throw new Error(i18n.global.t("settings.agent.experts.unavailable"));
    }
    // 列表内含 Vue 响应式对象（编辑行 draft.model、未编辑行原对象），直接过 IPC 会克隆失败
    const rows = await zen.experts.save(toPlain(next));
    experts.value = rows;
    loaded.value = true;
    error.value = "";
    return rows;
  }

  /** AI 自动配置：只产建议不落盘；入参过 toPlain，避免响应式 Proxy 过桥克隆失败 */
  async function aiAutoConfig(target: ExpertAiTarget): Promise<ExpertAiSuggestion[]> {
    const zen = window.vela;
    if (!zen?.experts) {
      throw new Error(i18n.global.t("settings.agent.experts.unavailable"));
    }
    return zen.experts.aiAutoConfig(toPlain(target));
  }

  /** 单专家角色指令优化：只产建议不落盘 */
  async function aiOptimize(
    expertId: string,
    target: ExpertAiTarget,
  ): Promise<ExpertAiOptimizedPrompt> {
    const zen = window.vela;
    if (!zen?.experts) {
      throw new Error(i18n.global.t("settings.agent.experts.unavailable"));
    }
    return zen.experts.aiOptimize(expertId, toPlain(target));
  }

  return {
    experts,
    templates,
    loading,
    loaded,
    error,
    enabled,
    byId,
    load,
    loadTemplates,
    save,
    aiAutoConfig,
    aiOptimize,
  };
});
