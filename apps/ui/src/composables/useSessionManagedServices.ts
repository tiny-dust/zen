import { onScopeDispose, ref, shallowRef, watch } from "vue";

import type { Ref } from "vue";
import type { ManagedServiceInstance } from "@vela/shared";

/** Every chat observes the same workspace services without changing the management page. */
export function useSessionManagedServices(_sessionId: Readonly<Ref<string>>, workspaceId: Readonly<Ref<string>>) {
  const instances = shallowRef<ManagedServiceInstance[]>([]);
  const error = ref("");
  let revision = 0;
  const filter = (items: ManagedServiceInstance[]) => items.filter((item) => item.workspaceId === workspaceId.value);
  const unbind = window.vela?.managedServices?.onChange((items) => {
    revision++;
    instances.value = filter(items);
  });
  watch([workspaceId], async ([workspace], _old, onCleanup) => {
    const request = ++revision;
    let active = true;
    onCleanup(() => { active = false; });
    instances.value = [];
    error.value = "";
    if (!workspace || !window.vela?.managedServices) return;
    try {
      const result = await window.vela.managedServices.list({ workspaceId: workspace });
      if (!active || request !== revision) return;
      if (result.ok) instances.value = filter(result.value);
      else error.value = result.error;
    } catch (cause) {
      if (active && request === revision) error.value = cause instanceof Error ? cause.message : String(cause);
    }
  }, { immediate: true });
  onScopeDispose(() => { revision++; unbind?.(); });
  return { instances, error };
}
