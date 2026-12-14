import { defineStore } from "pinia";
import { computed, ref } from "vue";
import type { ComputerUseState } from "@vela/shared";
import { i18n } from "@/locales";

/** Host-owned control leases are shared by all chats; UI never invents a stopped state. */
export const useComputerUseStore = defineStore("computerUse", () => {
  const state = ref<ComputerUseState>({ enabled: false, sessions: [] });
  const error = ref("");
  const stoppingIds = ref<string[]>([]);
  const sessions = computed(() => state.value.sessions);
  let consumers = 0;
  let generation = 0;
  let revision = 0;
  let unsubscribe: (() => void) | undefined;

  async function refresh() {
    const api = window.vela?.cua;
    if (!api?.state) return;
    const version = revision;
    const current = generation;
    try {
      const next = await api.state();
      if (generation === current && revision === version) state.value = next;
    } catch {
      if (generation === current) error.value = i18n.global.t("computerUse.unavailable");
    }
  }

  function connect(): () => void {
    consumers++;
    if (consumers === 1) {
      const current = ++generation;
      unsubscribe = window.vela?.cua?.onChanged?.(next => {
        if (current !== generation) return;
        revision++;
        state.value = next;
      });
      void refresh();
    }
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      if (--consumers === 0) { generation++; unsubscribe?.(); unsubscribe = undefined; }
    };
  }

  async function stop(id?: string) {
    const key = id ?? "*";
    if (stoppingIds.value.includes(key) || stoppingIds.value.includes("*")) return;
    const api = window.vela?.cua;
    if (!api?.stop) { error.value = i18n.global.t("computerUse.unavailable"); return; }
    stoppingIds.value = [...stoppingIds.value, key];
    error.value = "";
    try {
      const result = await api.stop(id);
      if (!result.ok) error.value = result.error || i18n.global.t("computerUse.stopFailed");
      await refresh();
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : i18n.global.t("computerUse.stopFailed");
    } finally { stoppingIds.value = stoppingIds.value.filter(item => item !== key); }
  }

  function isStopping(id: string) { return stoppingIds.value.includes(id) || stoppingIds.value.includes("*"); }
  return { state, sessions, error, stoppingIds, connect, refresh, stop, isStopping };
});
