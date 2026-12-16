import { computed, reactive } from "vue";

import { useRightPanelStore } from "@/stores/right-panel";

/**
 * 面板内的交互状态随工作区切换。异步操作先保存 current.value，
 * 后续回调只写回发起操作的对象，后台任务不必等待面板重新挂载。
 */
export function createPanelState<T extends object>(initial: () => T) {
  const panel = useRightPanelStore();
  const states = new Map<string, T>();
  const current = computed(() => {
    const key = panel.workspaceScope || "common";
    let state = states.get(key);
    if (!state) {
      state = reactive(initial()) as T;
      states.set(key, state);
    }
    return state;
  });

  function field<K extends keyof T>(key: K) {
    return computed({
      get: () => current.value[key],
      set: (value: T[K]) => { current.value[key] = value; },
    });
  }

  return { current, field, states };
}
