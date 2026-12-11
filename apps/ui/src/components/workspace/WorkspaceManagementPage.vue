<script setup lang="ts">
import { ArrowLeft, RefreshCw, X } from "@lucide/vue";
import { storeToRefs } from "pinia";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import WorkspaceServices from "./WorkspaceServices.vue";
import { visibleManagedServiceInstances } from "@/lib/managed-services";
import { useChatStore } from "@/stores/chat";
import { useManagedServicesStore } from "@/stores/managed-services";
import { useWorkbenchPageStore } from "@/stores/workbench-page";
import { useWorkspaceManagementStore } from "@/stores/workspace-management";
import { useWorkspaceStore } from "@/stores/workspace";

const props = defineProps<{ workspaceId: string; embedded?: boolean }>();
const store = useWorkspaceManagementStore();
const pages = useWorkbenchPageStore();
const chat = useChatStore();
const workspaces = useWorkspaceStore();
const managedServices = useManagedServicesStore();
const { overview, loading, refreshing, pending, error, diff, diffPath, diffLoading, diffError } = storeToRefs(store);
const { t } = useI18n();
const tab = ref<"services" | "changes">("services");
const session = ref("");
let refreshTimer: ReturnType<typeof setInterval> | undefined;
const workspace = computed(() => workspaces.groups.find((item) => item.id === props.workspaceId));
const sessions = computed(() => overview.value?.sessions ?? workspace.value?.sessions ?? []);
const runningCount = computed(() => visibleManagedServiceInstances(managedServices.instancesForWorkspace(props.workspaceId))
  .filter(item => ["ready", "unhealthy", "starting"].includes(item.status)).length);
const changes = computed(() => session.value ? overview.value?.changes.filter((item) => item.sessionId === session.value) ?? [] : []);
function normalizePath(path: string) { return path.replace(/\\/g, "/").replace(/\/+$/, ""); }
const repositories = computed(() => {
  const ids = new Set(changes.value.map((item) => item.repositoryId));
  return (overview.value?.repositories ?? []).filter((repo) => ids.has(repo.id)).map((repo) => ({
    ...repo,
    changes: changes.value.filter((item) => item.repositoryId === repo.id),
    isolations: (overview.value?.isolations ?? []).filter((item) => item.sessionId === session.value && normalizePath(item.source) === normalizePath(repo.path)),
  }));
});
const diffLines = computed(() => diff.value.split("\n"));
function initialSession() {
  return chat.sessionWorkspaceId === props.workspaceId && chat.sessionId ? chat.sessionId : workspace.value?.sessions[0]?.id ?? "";
}
function refresh(silent = false) { return store.load(props.workspaceId, session.value, { silent }); }
function changeDiff(repositoryPath: string, path: string, executionPath?: string) { void store.showDiff(executionPath || repositoryPath, path); }
watch(() => props.workspaceId, () => {
  tab.value = "services";
  session.value = initialSession();
  void refresh();
}, { immediate: true });
watch(sessions, (items) => { if (!session.value && items.length) session.value = items[0].id; });
watch(session, () => {
  if (store.workspaceId === props.workspaceId && store.sessionId !== session.value) void refresh();
});
watch(() => [chat.sessionId, chat.sessionWorkspaceId], () => {
  if (chat.sessionWorkspaceId === props.workspaceId && chat.sessionId) session.value = chat.sessionId;
});
onMounted(() => {
  refreshTimer = setInterval(() => {
    if (!document.hidden && !pending.value && !refreshing.value) void refresh(true);
  }, 2500);
});
onBeforeUnmount(() => { clearInterval(refreshTimer); store.dispose(); });
</script>

<template>
  <section class="wm-page" :class="{ 'wm-embedded': embedded }" data-testid="workspace-management-page">
    <header class="wm-header">
      <Button v-if="!embedded" variant="ghost" size="icon-sm" :aria-label="t('workspaceManagement.back')" @click="pages.close()"><ArrowLeft class="size-4" /></Button>
      <span v-if="embedded" class="wm-workspace-mark" aria-hidden="true" />
      <div class="min-w-0 flex-1"><h2>{{ embedded ? workspace?.name || t('workspaceManagement.title') : t('workspaceManagement.title') }}</h2><p class="wm-path">{{ workspace?.path || overview?.root || workspaceId }}</p></div>
      <Button variant="ghost" :size="embedded ? 'icon-sm' : 'sm'" :aria-label="t('workspaceManagement.refresh')" :disabled="refreshing || pending" @click="refresh()"><RefreshCw class="size-3.5" /><span v-if="!embedded">{{ t('workspaceManagement.refresh') }}</span></Button>
    </header>
    <nav class="wm-tabs" :aria-label="t('workspaceManagement.title')">
      <div class="wm-tab-group"><Button v-for="item in (['services', 'changes'] as const)" :key="item" variant="ghost" size="sm" :aria-pressed="tab === item" :data-testid="`tab-${item}`" :class="{ 'wm-selected': tab === item }" @click="tab = item">{{ t(`workspaceManagement.${item}`) }}</Button></div>
      <span class="wm-running" role="status"><span class="wm-running-dot" aria-hidden="true" />{{ t('workspaceManagement.runningInstances', { count: runningCount }) }}</span>
    </nav>
    <p v-if="error" class="wm-error" role="alert">{{ error }}</p>
    <div class="wm-body">
      <WorkspaceServices v-show="tab === 'services'" :key="workspaceId" :workspace-id="workspaceId" :workspace-root="workspace?.path || overview?.root || ''" :repositories="overview?.repositories || []" :sessions="sessions" :session-id="session" />
      <template v-if="tab === 'changes'">
        <div class="wm-row mt-3 mb-3"><Select v-model="session"><SelectTrigger class="w-full max-w-64" :aria-label="t('workspaceManagement.session')"><SelectValue :placeholder="t('workspaceManagement.selectSession')" /></SelectTrigger><SelectContent><SelectItem v-for="item in sessions" :key="item.id" :value="item.id">{{ item.title }}</SelectItem></SelectContent></Select></div>
        <p v-if="!session" class="wm-empty">{{ t('workspaceManagement.selectSession') }}</p>
        <p v-else-if="loading" class="wm-empty" role="status">{{ t('workspaceManagement.loading') }}</p>
        <p v-else-if="!repositories.length" class="wm-empty">{{ t('workspaceManagement.emptyChanges') }}</p>
        <article v-for="repo in repositories" :key="repo.id" class="wm-repository" :data-testid="`changed-repository-${repo.id}`">
          <div class="wm-row"><h3>{{ repo.name }}</h3><span class="wm-meta font-[family-name:var(--font-mono)]">{{ repo.branch || t('workspaceManagement.detached') }} · {{ repo.head.slice(0, 8) }}</span></div>
          <p class="wm-path">{{ repo.relativePath || repo.name }}</p>
          <div v-for="isolation in repo.isolations" :key="isolation.target" class="wm-isolation">
            <p class="wm-meta">{{ t(`workspaceManagement.isolationStates.${isolation.state}`) }}</p>
            <p v-if="isolation.state !== 'working'" class="wm-path">{{ t('workspaceManagement.retainedWorkcopy', { path: isolation.target }) }}</p>
            <p v-if="isolation.error" class="wm-error" role="alert">{{ isolation.error }}</p>
          </div>
          <div v-for="change in repo.changes" :key="change.id" class="wm-change">
            <div class="wm-row"><Button variant="ghost" size="xs" class="max-w-full font-[family-name:var(--font-mono)]" :data-testid="`diff-${change.path}`" @click="changeDiff(repo.path, change.path, change.executionPath)"><span class="truncate">{{ change.path }}</span></Button><span class="wm-meta">{{ t(`workspaceManagement.${change.certainty}`) }}</span></div>
            <p class="wm-meta">{{ change.branch }} · {{ new Date(change.at).toLocaleString() }}</p>
          </div>
        </article>
        <p v-if="repositories.length" class="wm-meta mt-3">{{ t('workspaceManagement.observedHint') }}</p>
        <section v-if="diffPath" class="wm-diff" :aria-label="t('workspaceManagement.diff')">
          <div class="wm-row justify-between"><h3 class="wm-path">{{ diffPath }}</h3><Button variant="ghost" size="icon-xs" :aria-label="t('workspaceManagement.closeDiff')" @click="store.clearDiff()"><X class="size-3.5" /></Button></div>
          <p v-if="diffLoading" class="wm-meta" role="status">{{ t('workspaceManagement.loading') }}</p>
          <p v-else-if="diffError" class="wm-error" role="alert">{{ diffError }}</p>
          <pre v-else-if="diff" data-testid="inline-diff"><code><span v-for="(line, index) in diffLines" :key="index" class="wm-diff-line" :class="{ 'wm-add': line.startsWith('+'), 'wm-del': line.startsWith('-') }">{{ line }}{{ '\n' }}</span></code></pre>
          <p v-else class="wm-meta">{{ t('workspaceManagement.emptyDiff') }}</p>
        </section>
      </template>
    </div>
  </section>
</template>

<style scoped>
.wm-embedded { border:1px solid var(--color-line-soft); border-radius:var(--radius-lg); background:var(--color-panel); overflow:hidden; }
.wm-embedded .wm-header { gap:10px; padding:16px 16px 10px; }
.wm-embedded .wm-header h2 { font-size:14px; }
.wm-embedded .wm-tabs { padding-inline:16px; }
.wm-embedded .wm-body { padding-inline:16px; }
.wm-embedded > .wm-error { padding-inline:16px; }
.wm-page { display:flex; flex-direction:column; height:100%; min-height:0; min-width:0; color:var(--color-txt); }
.wm-header { display:flex; align-items:center; gap:12px; padding:20px 24px 12px; }
.wm-workspace-mark { display:inline-flex; align-items:center; justify-content:center; flex:none; width:34px; height:34px; border:1px dashed color-mix(in srgb,var(--color-ok) 45%,transparent); border-radius:50%; }
.wm-workspace-mark::after { content:""; width:18px; height:18px; border-radius:var(--radius-sm); background:radial-gradient(circle at 50% 45%,color-mix(in srgb,var(--color-ok) 20%,white),var(--color-ok) 75%); box-shadow:0 0 12px color-mix(in srgb,var(--color-ok) 35%,transparent); }
h2 { margin:0; font-size:16px; font-weight:600; color:var(--color-txt-strong); } h3 { margin:0; font-size:13px; font-weight:600; }
p { margin:0; } .wm-tabs { display:flex; flex-wrap:wrap; align-items:center; gap:4px; padding:0 24px 12px; border-bottom:1px solid var(--color-line-soft); }
.wm-tab-group { display:inline-flex; align-items:center; gap:2px; padding:3px; border:1px solid var(--color-line-soft); border-radius:var(--radius-sm); background:var(--color-sunken); }
.wm-tabs :deep(button) { border:1px solid transparent; }
.wm-selected { border-color:color-mix(in srgb,var(--color-ok) 35%,var(--color-line-soft)) !important; background:color-mix(in srgb,var(--color-ok) 10%,transparent); color:var(--color-ok); }
.wm-running { display:inline-flex; align-items:center; gap:6px; margin-left:auto; padding:3px 9px; border:1px solid color-mix(in srgb,var(--color-ok) 28%,var(--color-line-soft)); border-radius:999px; background:color-mix(in srgb,var(--color-ok) 10%,transparent); color:var(--color-ok); font-size:11px; line-height:16px; white-space:nowrap; }
.wm-running-dot { width:6px; height:6px; border-radius:50%; background:currentColor; box-shadow:0 0 8px currentColor; }
.wm-body { flex:1; min-height:0; overflow:auto; padding:0 24px 24px; }
.wm-repository { padding:16px 0; border-bottom:1px solid var(--color-line-soft); }
.wm-row { display:flex; align-items:center; flex-wrap:wrap; gap:8px; min-width:0; }
.wm-path { overflow-wrap:anywhere; font-family:var(--font-mono); font-size:12px; color:var(--color-mut); }
.wm-meta { color:var(--color-mut); font-size:12px; overflow-wrap:anywhere; line-height:1.6; }
.wm-error { color:var(--color-err); font-size:12px; white-space:pre-wrap; overflow-wrap:anywhere; padding:8px 0; }
.wm-page > .wm-error { padding:8px 24px; }
.wm-empty { color:var(--color-mut); font-size:13px; padding:20px 0; }
.wm-isolation { margin-top:8px; padding-left:10px; border-left:1px solid var(--color-line-soft); }
.wm-workcopy { padding:20px 0; } .wm-change { padding:12px 0; border-bottom:1px solid var(--color-line-soft); }
.wm-diff { margin-top:16px; padding:12px; background:var(--color-sunken); border-radius:var(--radius-md); }
.wm-diff pre { overflow:auto; max-height:400px; margin:12px 0 0; font:12px/1.6 var(--font-mono); }
.wm-diff-line { min-width:100%; display:inline-block; } .wm-add { background:var(--diff-add-bg); color:var(--color-add); } .wm-del { background:var(--diff-del-bg); color:var(--color-del); }
@media(max-width:600px) { .wm-header { padding:16px 12px 12px; gap:6px; } .wm-tabs { padding-inline:12px; } .wm-body { padding-inline:12px; } }
</style>
