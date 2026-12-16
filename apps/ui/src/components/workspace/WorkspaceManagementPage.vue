<script setup lang="ts">
import { ArrowLeft, Folder, RefreshCw } from "@lucide/vue";
import { storeToRefs } from "pinia";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import WorkspaceServices from "./WorkspaceServices.vue";
import { visibleManagedServiceInstances } from "@/lib/managed-services";
import { workspaceErrorMessage } from "@/lib/workspace-errors";
import { useManagedServicesStore } from "@/stores/managed-services";
import { useWorkbenchPageStore } from "@/stores/workbench-page";
import { useWorkspaceManagementStore } from "@/stores/workspace-management";
import { useWorkspaceStore } from "@/stores/workspace";

const props = defineProps<{ workspaceId: string; embedded?: boolean }>();
const store = useWorkspaceManagementStore();
const pages = useWorkbenchPageStore();
const workspaces = useWorkspaceStore();
const managedServices = useManagedServicesStore();
const { error, refreshing, directoryIssue, directoryReady, directoryPath } = storeToRefs(store);
const { t } = useI18n();
const reconnecting = ref(false);
const reconnectError = ref("");
const canReconnect = !!window.vela?.workspaceManagement?.reconnect;
const servicesView = ref<InstanceType<typeof WorkspaceServices>>();
let disposed = false;
const workspace = computed(() => workspaces.groups.find((item) => item.id === props.workspaceId));
const runningCount = computed(() => {
  const managed = visibleManagedServiceInstances(managedServices.instancesForWorkspace(props.workspaceId))
    .filter(item => item.status === "ready" && item.terminal !== "waiting").length;
  return managed + (servicesView.value?.localCount ?? 0);
});
async function refreshPage() {
  reconnectError.value = "";
  const view = servicesView.value;
  await store.load(props.workspaceId);
  if (directoryReady.value && view === servicesView.value) view?.reload();
}
async function reconnect() {
  const target = workspace.value;
  const bridge = window.vela?.workspaceManagement;
  if (reconnecting.value || !target?.path || !bridge?.reconnect) return;
  reconnecting.value = true;
  reconnectError.value = "";
  try {
    const result = await bridge.reconnect(target.id, target.path);
    if (result.ok) {
      const group = workspaces.groups.find(item => item.id === target.id);
      if (group) group.path = result.path;
      if (!disposed && props.workspaceId === target.id) await refreshPage();
    } else if (props.workspaceId === target.id && result.code !== "cancelled") {
      reconnectError.value = t(`workspaceManagement.reconnectError.${result.code}`);
    }
  } catch (cause) {
    if (props.workspaceId === target.id) reconnectError.value = workspaceErrorMessage(cause);
  } finally {
    reconnecting.value = false;
  }
}
watch(() => props.workspaceId, id => {
  reconnectError.value = "";
  void store.load(id);
}, { immediate: true });
onBeforeUnmount(() => { disposed = true; store.dispose(); });
</script>

<template>
  <section class="wm-page" :class="{ 'wm-embedded': embedded }" data-testid="workspace-management-page">
    <header class="wm-header">
      <Button v-if="!embedded" variant="ghost" size="icon-sm" :aria-label="t('workspaceManagement.back')" @click="pages.close()"><ArrowLeft class="size-4" /></Button>
      <span v-if="embedded" class="wm-identity" :class="{ 'wm-live': runningCount }"><Folder class="size-4" aria-hidden="true" /></span>
      <div class="wm-title min-w-0 flex-1"><h2 :title="workspace?.name">{{ embedded ? workspace?.name || t('workspaceManagement.title') : t('workspaceManagement.title') }}</h2><p class="wm-path" :title="directoryPath || workspace?.path || workspaceId">{{ directoryPath || workspace?.path || workspaceId }}</p></div>
      <span v-if="directoryReady" class="wm-running" :class="{ 'wm-live': runningCount }" role="status"><span class="wm-running-dot" aria-hidden="true" />{{ t(servicesView?.localCount === null ? 'workspaceManagement.runningManaged' : 'workspaceManagement.runningInstances', { count: runningCount }) }}</span>
      <Button v-if="!directoryIssue" variant="ghost" :size="embedded ? 'icon-sm' : 'sm'" :aria-label="t('workspaceManagement.refresh')" :disabled="refreshing || managedServices.pending" @click="refreshPage"><RefreshCw class="size-3.5" :class="{ 'animate-spin': refreshing }" /><span v-if="!embedded">{{ t('workspaceManagement.refresh') }}</span></Button>
    </header>
    <div v-if="directoryIssue" class="wm-body wm-directory" data-testid="directory-recovery">
      <div role="status">
        <h3>{{ t(directoryIssue === 'missing' ? 'workspaceManagement.directoryMissing' : 'workspaceManagement.directoryDenied') }}</h3>
        <p class="wm-meta">{{ t(directoryIssue === 'missing' ? 'workspaceManagement.directoryMissingHint' : 'workspaceManagement.directoryDeniedHint') }}</p>
      </div>
      <div class="wm-row">
        <Button v-if="directoryIssue === 'missing' && canReconnect && workspace?.path" size="sm" :disabled="reconnecting || refreshing" @click="reconnect">
          <Folder class="size-3.5" aria-hidden="true" />{{ t('workspaceManagement.reconnect') }}
        </Button>
        <Button size="sm" variant="outline" :disabled="reconnecting || refreshing" @click="refreshPage">{{ t('workspaceManagement.retryDirectory') }}</Button>
      </div>
      <p v-if="reconnectError" class="wm-meta" role="alert">{{ reconnectError }}</p>
    </div>
    <p v-if="error" class="wm-error" role="alert">{{ error }}</p>
    <div v-if="directoryReady" class="wm-body">
      <WorkspaceServices ref="servicesView" :key="workspaceId" :workspace-id="workspaceId"
        :workspace-root="directoryPath || workspace?.path || ''" @directory-error="store.handleDirectoryError" />
    </div>
  </section>
</template>

<style scoped>
.wm-directory { border-top:1px solid var(--color-line-soft); }
.wm-directory h3 { margin:16px 0 4px; }
.wm-directory .wm-row { margin:12px 0; }
.wm-embedded { border:1px solid var(--color-line-soft); border-radius:var(--radius-lg); background:var(--color-panel); overflow:hidden; }
.wm-embedded .wm-header { gap:10px; padding:16px 16px 10px; }
.wm-embedded .wm-header h2 { font-size:14px; }
.wm-embedded .wm-body { padding-inline:16px; }
.wm-embedded > .wm-error { padding-inline:16px; }
.wm-page { container: workspace / inline-size; display:flex; flex-direction:column; height:100%; min-height:0; min-width:0; color:var(--color-txt); }
.wm-header { display:flex; flex-wrap:wrap; align-items:center; gap:12px; padding:20px 24px 12px; }
h2 { margin:0; overflow-wrap:anywhere; font-size:16px; font-weight:600; color:var(--color-txt-strong); } h3 { margin:0; font-size:13px; font-weight:600; }
p { margin:0; } .wm-running { display:inline-flex; align-items:center; gap:6px; margin-left:auto; padding:3px 9px; border:1px solid color-mix(in srgb,var(--color-ok) 28%,var(--color-line-soft)); border-radius:999px; background:color-mix(in srgb,var(--color-ok) 10%,transparent); color:var(--color-ok); font-size:11px; line-height:16px; white-space:nowrap; }
.wm-identity { display:grid; place-items:center; flex:none; width:32px; height:32px; border-radius:var(--radius-md); border:1px solid var(--color-line-soft); background:var(--color-sunken); color:var(--color-mut); }
.wm-identity.wm-live { border-color:color-mix(in srgb,var(--color-ok) 38%,var(--color-line)); background:color-mix(in srgb,var(--color-ok) 10%,transparent); color:var(--color-ok); }
.wm-running:not(.wm-live) { background:var(--color-sunken); border-color:var(--color-line-soft); color:var(--color-mut); }
.wm-running-dot { width:6px; height:6px; border-radius:50%; background:currentColor; }
.wm-live .wm-running-dot { outline:3px solid color-mix(in srgb,currentColor 14%,transparent); }
.wm-body { flex:1; min-height:0; overflow:auto; padding:0 24px 24px; }
.wm-row { display:flex; align-items:center; flex-wrap:wrap; gap:8px; min-width:0; }
.wm-path { overflow-wrap:anywhere; font-family:var(--font-mono); font-size:12px; color:var(--color-mut); }
.wm-meta { color:var(--color-mut); font-size:12px; overflow-wrap:anywhere; line-height:1.6; }
.wm-error { color:var(--color-err); font-size:12px; white-space:pre-wrap; overflow-wrap:anywhere; padding:8px 0; }
.wm-page > .wm-error { padding:8px 24px; }
@container workspace (max-width:600px) { .wm-header { padding:16px 12px 12px; gap:6px; } .wm-body { padding-inline:12px; } }
.wm-title h2 { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.wm-title .wm-path { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
.wm-page > .wm-error { max-height:25%; overflow:auto; }
@container workspace (max-width:390px) {
  .wm-embedded .wm-header { gap:6px; padding:10px; }
  .wm-embedded .wm-body, .wm-embedded > .wm-error { padding-inline:10px; }
  .wm-embedded .wm-running { order:1; margin-left:38px; }
  .wm-embedded .wm-title { flex-basis:calc(100% - 76px); }
}
</style>
