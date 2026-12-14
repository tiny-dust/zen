<script setup lang="ts">
import { ArrowLeft, Folder, RefreshCw, X } from "@lucide/vue";
import { uuidv7 } from "@vela/shared";
import { storeToRefs } from "pinia";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import WorkspaceServices from "./WorkspaceServices.vue";
import WorkspaceContext from "./WorkspaceContext.vue";
import { visibleManagedServiceInstances } from "@/lib/managed-services";
import { workspaceErrorMessage } from "@/lib/workspace-errors";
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
const { directoryIssue, directoryReady, directoryPath } = storeToRefs(store);
const { t } = useI18n();
const tab = ref<"services" | "changes">("services");
const session = ref("");
const creating = ref(false);
const createError = ref("");
const reconnecting = ref(false);
const reconnectError = ref("");
const canReconnect = !!window.vela?.workspaceManagement?.reconnect;
const servicesView = ref<InstanceType<typeof WorkspaceServices>>();
let refreshTimer: ReturnType<typeof setInterval> | undefined;
const workspace = computed(() => workspaces.groups.find((item) => item.id === props.workspaceId));
const sessions = computed(() => {
  const local = workspace.value?.sessions ?? [];
  const archived = new Set(local.filter(item => item.archived).map(item => item.id));
  return (overview.value?.sessions ?? local).filter(item => !archived.has(item.id));
});
const runningCount = computed(() => {
  const managed = visibleManagedServiceInstances(managedServices.instancesForWorkspace(props.workspaceId))
    .filter(item => item.status === "ready").length;
  return managed + (servicesView.value?.localCount ?? 0);
});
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
  // A blank chat has an ID before it exists in the main process.
  const available = workspace.value?.sessions.filter(item => !item.archived);
  if (chat.sessionWorkspaceId === props.workspaceId && chat.sessionId
    && (!available || available.some(item => item.id === chat.sessionId))) return chat.sessionId;
  return available?.[0]?.id ?? "";
}
function refresh(silent = false) { return store.load(props.workspaceId, session.value, { silent }); }
async function refreshPage() {
  reconnectError.value = "";
  const view = servicesView.value;
  await refresh();
  if (tab.value === "services" && directoryReady.value && view === servicesView.value) view?.reload();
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
      if (props.workspaceId === target.id) await refreshPage();
    } else if (props.workspaceId === target.id && result.code !== "cancelled") {
      reconnectError.value = t(`workspaceManagement.reconnectError.${result.code}`);
    }
  } catch (cause) {
    if (props.workspaceId === target.id) reconnectError.value = workspaceErrorMessage(cause);
  } finally {
    reconnecting.value = false;
  }
}
async function createSession() {
  if (creating.value || session.value) return;
  const workspaceId = props.workspaceId;
  creating.value = true;
  createError.value = "";
  try {
    if (!window.vela?.session?.create) throw new Error(t("workspaceManagement.unavailable"));
    const record = await window.vela.session.create(workspaceId, uuidv7());
    workspaces.appendSessionLocal(workspaceId, record);
    if (props.workspaceId === workspaceId && !session.value) session.value = record.id;
  } catch (cause) {
    if (props.workspaceId === workspaceId) createError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    creating.value = false;
  }
}
function changeDiff(repositoryPath: string, path: string, executionPath?: string) { void store.showDiff(executionPath || repositoryPath, path); }
watch(() => props.workspaceId, () => {
  tab.value = "services";
  createError.value = "";
  reconnectError.value = "";
  session.value = initialSession();
  void refresh();
}, { immediate: true });
watch(sessions, (items) => {
  // A freshly created session can reach the local sidebar before its overview.
  if (overview.value && store.sessionId === session.value && !items.some(item => item.id === session.value)) {
    session.value = items[0]?.id ?? "";
  }
});
watch(session, () => {
  if (store.workspaceId === props.workspaceId && store.sessionId !== session.value) void refresh();
});
watch(() => [chat.sessionId, chat.sessionWorkspaceId], () => {
  if (chat.sessionWorkspaceId === props.workspaceId && chat.sessionId) session.value = initialSession();
});
onMounted(() => {
  refreshTimer = setInterval(() => {
    if (!document.hidden && !directoryIssue.value && !pending.value && !refreshing.value) void refresh(true);
  }, 2500);
});
onBeforeUnmount(() => { clearInterval(refreshTimer); store.dispose(); });
</script>

<template>
  <section class="wm-page" :class="{ 'wm-embedded': embedded }" data-testid="workspace-management-page">
    <header class="wm-header">
      <Button v-if="!embedded" variant="ghost" size="icon-sm" :aria-label="t('workspaceManagement.back')" @click="pages.close()"><ArrowLeft class="size-4" /></Button>
      <WorkspaceContext class="flex-1"
        :name="embedded ? workspace?.name || t('workspaceManagement.title') : t('workspaceManagement.title')"
        :path="directoryPath || workspace?.path || overview?.root"
      />
      <Button v-if="!directoryIssue" variant="ghost" :size="embedded ? 'icon-xs' : 'sm'" :title="t('workspaceManagement.refresh')" :aria-label="t('workspaceManagement.refresh')" :disabled="refreshing || pending || managedServices.pending" @click="refreshPage">
        <RefreshCw class="size-3.5" :class="{ 'animate-spin': refreshing }" /><span v-if="!embedded">{{ t('workspaceManagement.refresh') }}</span>
      </Button>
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
    <nav v-if="directoryReady" class="wm-tabs" :aria-label="t('workspaceManagement.title')">
      <div class="wm-tab-group"><Button v-for="item in (['services', 'changes'] as const)" :key="item" variant="ghost" size="sm" :aria-pressed="tab === item" :data-testid="`tab-${item}`" :class="{ 'wm-selected': tab === item }" @click="tab = item">{{ t(`workspaceManagement.${item}`) }}</Button></div>
      <span v-if="tab === 'services'" class="wm-running" :class="{ 'wm-live': runningCount > 0 }" role="status">
        <span class="wm-running-dot" aria-hidden="true" />
        {{ servicesView?.localCount === undefined ? t('workspaceManagement.localChecking') : t(servicesView.localCount === null ? 'workspaceManagement.runningManaged' : 'workspaceManagement.runningInstances', { count: runningCount }) }}
      </span>
    </nav>
    <p v-if="error" class="wm-error" role="alert">{{ error }}</p>
    <div v-if="directoryReady" class="wm-body">
      <div v-if="sessions.length" class="wm-row mt-3">
        <span class="wm-meta">{{ t('workspaceManagement.session') }}</span>
        <Select v-model="session" :disabled="managedServices.pending">
          <SelectTrigger size="sm" class="min-w-0 flex-1 max-w-80 [&>span]:truncate" :aria-label="t('workspaceManagement.session')"><SelectValue :placeholder="t('workspaceManagement.selectSession')" /></SelectTrigger>
          <SelectContent><SelectItem v-for="item in sessions" :key="item.id" :value="item.id">{{ item.title || item.id }}</SelectItem></SelectContent>
        </Select>
      </div>
      <div v-else-if="!session && !loading && tab === 'services'" class="wm-row mt-3">
        <p class="wm-meta">{{ t('workspaceManagement.serviceSessionHint') }}</p>
        <Button variant="outline" size="sm" :disabled="creating" @click="createSession">{{ t("sidebar.newSession") }}</Button>
        <p v-if="createError" class="wm-error" role="alert">{{ createError }}</p>
      </div>
      <WorkspaceServices ref="servicesView" v-show="tab === 'services'" :suspended="tab !== 'services'" :key="workspaceId" :workspace-id="workspaceId" :workspace-root="directoryPath || workspace?.path || overview?.root || ''" :repositories="overview?.repositories || []" :sessions="sessions" :session-id="session" @directory-error="store.handleDirectoryError" />
      <template v-if="tab === 'changes'">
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
.wm-directory { border-top:1px solid var(--color-line-soft); }
.wm-directory h3 { margin:16px 0 4px; }
.wm-directory .wm-row { margin:12px 0; }
.wm-embedded { background:var(--color-panel); overflow:hidden; }
.wm-embedded .wm-header { gap:4px; padding:12px 16px; }
.wm-embedded .wm-tabs { padding-inline:16px; }
.wm-embedded .wm-body { padding-inline:16px; }
.wm-embedded > .wm-error { padding-inline:16px; }
.wm-page { container: workspace / inline-size; display:flex; flex-direction:column; height:100%; min-height:0; min-width:0; color:var(--color-txt); }
.wm-header { display:flex; align-items:center; gap:12px; padding:20px 24px 12px; }
h3 { margin:0; font-size:13px; font-weight:600; }
p { margin:0; }
.wm-tabs { display:flex; flex-wrap:wrap; align-items:center; gap:8px; padding:0 24px 12px; border-bottom:1px solid var(--color-line); }
.wm-tab-group { display:inline-flex; flex-wrap:wrap; max-width:100%; align-items:center; gap:2px; padding:3px; border-radius:var(--radius-sm); background:var(--color-sunken); }
.wm-tabs :deep(button) { padding-inline:8px; height:26px; font-size:12px; border-radius:var(--radius-xs); }
.wm-selected { border-color:var(--color-line); background:var(--color-panel); color:var(--color-accent); font-weight:600; }
.wm-running { display:inline-flex; align-items:center; gap:6px; margin-left:auto; color:var(--color-mut); font-size:12px; line-height:16px; white-space:nowrap; font-variant-numeric:tabular-nums; }
.wm-live { color:var(--color-ok); }
.wm-running-dot { width:6px; height:6px; border-radius:50%; background:currentColor; }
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
@container workspace (max-width:600px) { .wm-header { padding:16px 12px 12px; gap:6px; } .wm-tabs { padding-inline:12px; } .wm-body { padding-inline:12px; } }
</style>
