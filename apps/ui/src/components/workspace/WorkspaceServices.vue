<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
import { storeToRefs } from "pinia";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import type { ManagedServiceDefinition, ManagedServiceInstance, WorkspaceRepositoryState } from "@zen/shared";

import { managedServiceSessionConsumers, visibleManagedServiceInstances } from "@/lib/managed-services";
import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { Button } from "@/components/ui/button";
import ServiceDefinitionForm from "./ServiceDefinitionForm.vue";
import WorkspaceProjectCatalog from "./WorkspaceProjectCatalog.vue";
import ServiceValidationControls from "./ServiceValidationControls.vue";
import { useManagedServicesStore } from "@/stores/managed-services";

const props = defineProps<{ workspaceId: string; workspaceRoot: string; repositories: WorkspaceRepositoryState[]; sessions: { id: string; title: string }[]; sessionId?: string }>();
const store = useManagedServicesStore();
const { error, pending, loading } = storeToRefs(store);
const instances = computed(() => visibleManagedServiceInstances(store.instancesForWorkspace(props.workspaceId)));
const definitions = computed(() => store.definitionsForWorkspace(props.workspaceId));
const { t } = useI18n();
const consumer = ref(props.sessionId || "");
const configuring = ref(false);
const detailsOpen = ref(false);
const groups = computed(() => [...new Set(instances.value.map((item) => item.repositoryPath))].map((path) => ({ path, instances: instances.value.filter((item) => item.repositoryPath === path) })));
const recipeRepositories = computed(() => {
  const paths = [...new Set([...props.repositories.map((item) => item.path), ...definitions.value.map((item) => item.repositoryPath), ...instances.value.map((item) => item.repositoryPath), ...(props.workspaceRoot ? [props.workspaceRoot] : [])])];
  return paths.map((path) => props.repositories.find((item) => item.path === path) || { id: path, path, relativePath: path, name: path.split(/[\\/]/).pop() || path, branch: "", head: "", dirtyFiles: [], activeOperations: 0, pinnedServices: [] });
});
const editing = ref<ManagedServiceDefinition | null | undefined>(undefined);
const expanded = ref("");
const confirmation = ref<{ action: "stop" | "restart" | "acknowledge"; item: ManagedServiceInstance } | { action: "remove"; item: ManagedServiceDefinition } | null>(null);
watch(() => props.workspaceId, (id) => { confirmation.value = null; editing.value = undefined; expanded.value = ""; detailsOpen.value = false; consumer.value = props.sessionId || ""; void store.load(id); store.bindEvents(); }, { immediate: true });
watch(() => props.sessionId, (id) => { consumer.value = id || ""; confirmation.value = null; });
function sessionName(id: string) { return props.sessions.find((item) => item.id === id)?.title || id; }
function dependencyName(id: string) { return definitions.value.find((item) => item.id === id)?.name || id; }
async function save(definition: ManagedServiceDefinition) { if (await store.save(definition)) editing.value = undefined; }
async function confirm() {
  const action = confirmation.value;
  if (!action) return;
  if (action.action !== "remove") {
    const current = instances.value.find((item) => item.id === action.item.id);
    if (!current || (current.ownership === "external" && !current.controllable)) { confirmation.value = null; return; }
    if ((action.action === "restart" || action.action === "stop") && (!consumer.value || store.protectedByOther(current, consumer.value))) { confirmation.value = null; return; }
  }
  let ok: boolean;
  if (action.action === "restart") ok = await store.restart(action.item.id, consumer.value);
  else if (action.action === "stop") ok = await store.stop(action.item.id, consumer.value);
  else if (action.action === "acknowledge") ok = await store.acknowledge(action.item.id);
  else ok = await store.remove(action.item.id);
  if (ok) confirmation.value = null;
}
</script>

<template>
  <div class="service-workspace">
    <WorkspaceProjectCatalog :workspace-id="workspaceId" :session-id="consumer" />
    <p class="service-meta">{{ t('workspaceManagement.workspaceServicesHint') }}</p>
    <p v-if="error" class="service-error" role="alert">{{ error }}</p>
    <p v-if="loading" class="service-meta" role="status">{{ t('workspaceManagement.loading') }}</p>
    <p v-else-if="!instances.length" class="service-empty">{{ t('workspaceManagement.noRunningServices') }}</p>
    <Button v-if="instances.length" variant="ghost" size="sm" class="mt-4" data-testid="service-details-toggle" :aria-expanded="detailsOpen" @click="detailsOpen = !detailsOpen">{{ t('workspaceManagement.serviceDetails') }}</Button>
    <section v-if="instances.length && detailsOpen" class="mt-3" :aria-label="t('workspaceManagement.instances')">
      <div v-for="group in groups" :key="group.path">
      <h3 class="service-mono">{{ group.path }}</h3>
      <article v-for="instance in group.instances" :key="instance.id" class="service-row">
        <div class="service-toolbar"><strong>{{ instance.name }}</strong><Tag v-if="instance.ownership === 'external'" size="compact" variant="outline">{{ t('workspaceManagement.externalService') }}</Tag><Tag size="compact" variant="outline" :class="{ 'text-[var(--color-err)]': ['unhealthy', 'cleanup-unconfirmed', 'failed', 'unknown'].includes(instance.status) }">{{ t(`workspaceManagement.statuses.${instance.status}`) }}</Tag><span class="service-mono">{{ instance.ports.join(', ') }}</span></div>
        <p v-if="instance.ownership === 'external' && !instance.controllable" class="service-meta">{{ t('workspaceManagement.externalServiceReadonly') }}</p>
        <p class="service-meta">{{ managedServiceSessionConsumers(instance).length ? t('workspaceManagement.consumers', { names: managedServiceSessionConsumers(instance).map(sessionName).join(', ') }) : t('workspaceManagement.noConsumers') }}</p>
        <p v-if="instance.version" class="service-meta service-mono">{{ instance.version.branch }} · {{ instance.version.head?.slice(0, 8) }}<span v-if="instance.version.dirty"> · {{ t('workspaceManagement.dirtySource') }}</span></p>
        <p v-if="instance.version?.error" class="service-error" role="alert">{{ instance.version.error }}</p>
        <p class="service-meta">{{ t('workspaceManagement.creator', { name: sessionName(instance.creatorSessionId) }) }}</p>
        <p v-if="instance.error" class="service-error" role="alert">{{ instance.error }}</p>
        <div class="service-toolbar mt-2"><Button v-if="consumer && instance.consumers.includes(consumer)" variant="outline" size="xs" :disabled="pending" @click="store.release(instance.id, consumer)">{{ t('workspaceManagement.releaseConsumer') }}</Button><Button size="xs" variant="ghost" :aria-expanded="expanded === instance.id" @click="expanded = expanded === instance.id ? '' : instance.id">{{ t('workspaceManagement.logs') }}</Button><Button v-if="instance.ownership !== 'external' && instance.status === 'unknown'" size="xs" variant="outline" :disabled="pending" @click="confirmation = { action: 'acknowledge', item: instance }">{{ t('workspaceManagement.acknowledge') }}</Button><Button v-if="instance.ownership !== 'external' || instance.controllable" size="xs" variant="outline" :disabled="pending || !consumer || store.protectedByOther(instance, consumer) || ['reserved', 'starting', 'stopping', 'unknown', 'cleanup-unconfirmed'].includes(instance.status)" @click="confirmation = { action: 'restart', item: instance }">{{ t('workspaceManagement.restart') }}</Button><Button v-if="instance.ownership !== 'external' || instance.controllable" size="xs" variant="ghost" class="text-[var(--color-del)]" :disabled="pending || !consumer || store.protectedByOther(instance, consumer) || instance.status === 'exited' || instance.status === 'unknown'" @click="confirmation = { action: 'stop', item: instance }">{{ t('workspaceManagement.stop') }}</Button></div>
        <ServiceValidationControls :instance="instance" :session-id="consumer" :sessions="sessions" />
        <div v-if="expanded === instance.id" class="mt-2"><p class="service-mono break-all">{{ instance.command }} · {{ instance.cwd }}</p><pre class="service-output">{{ instance.output || t('workspaceManagement.noLogs') }}</pre></div>
      </article>
      </div>
    </section>
    <Button variant="ghost" size="sm" class="mt-4" :aria-expanded="configuring" data-testid="service-configuration" @click="configuring = !configuring">{{ t('workspaceManagement.configureServices') }}</Button>
    <div v-if="configuring" class="service-toolbar">
      <Button size="sm" variant="outline" :disabled="pending || !recipeRepositories.length" @click="editing = null">{{ t('workspaceManagement.createService') }}</Button>
    </div>
    <ServiceDefinitionForm v-if="configuring && editing !== undefined" :key="editing?.id || 'new'" :workspace-id="workspaceId" :workspace-root="workspaceRoot" :repositories="recipeRepositories" :definitions="definitions" :definition="editing || undefined" :pending="pending" @save="save" @cancel="editing = undefined" />
    <p v-if="configuring && !loading && !definitions.length" class="service-empty">{{ t('workspaceManagement.emptyServices') }}</p>
    <section v-if="configuring && definitions.length" :aria-label="t('workspaceManagement.definitions')">
      <div v-for="definition in definitions" :key="definition.id" class="service-row">
        <div class="service-toolbar"><strong>{{ definition.name }}</strong><Tag size="compact" variant="outline">{{ t(`workspaceManagement.${definition.sourcePolicy}`) }}</Tag><span v-if="definition.ports.length" class="service-mono">{{ definition.ports.join(', ') }}</span></div>
        <p class="service-mono break-all">{{ definition.command }}</p>
        <p class="service-meta break-all">{{ definition.cwd || definition.repositoryPath }}</p>
        <p class="service-meta">{{ t('workspaceManagement.dependencies') }}: {{ definition.dependencies.length ? definition.dependencies.map(dependencyName).join(', ') : t('workspaceManagement.noDependencies') }}</p>
        <div class="service-toolbar mt-2"><Button size="xs" :disabled="pending || !consumer || !definition.trusted" @click="store.acquire(definition.id, consumer)">{{ t('workspaceManagement.acquire') }}</Button><Button size="xs" variant="ghost" :disabled="pending" @click="editing = definition">{{ t('workspaceManagement.editService') }}</Button><Button size="xs" variant="ghost" class="text-[var(--color-del)]" :disabled="pending" @click="confirmation = { action: 'remove', item: definition }">{{ t('workspaceManagement.remove') }}</Button></div>
      </div>
    </section>
    <ConfirmDialog :open="!!confirmation" :title="t(`workspaceManagement.${confirmation?.action === 'acknowledge' ? 'acknowledgeTitle' : confirmation?.action === 'stop' ? 'stopTitle' : confirmation?.action === 'restart' ? 'restartTitle' : 'removeTitle'}`)" :description="confirmation ? t(`workspaceManagement.${confirmation.action === 'acknowledge' ? 'acknowledgeDescription' : confirmation.action === 'stop' ? 'stopDescription' : confirmation.action === 'restart' ? (confirmation.item.ownership === 'external' ? 'restartExternalDescription' : 'restartDescription') : 'removeDescription'}`, { name: confirmation.item.name, command: confirmation.item.command, n: confirmation.action !== 'remove' ? managedServiceSessionConsumers(confirmation.item).length : 0 }) : ''" :confirm-label="t(`workspaceManagement.${confirmation?.action === 'acknowledge' ? 'acknowledge' : confirmation?.action === 'stop' ? 'stop' : confirmation?.action === 'restart' ? 'restart' : 'remove'}`)" :pending="pending" @update:open="(open) => { if (!open) confirmation = null; }" @confirm="confirm" />
  </div>
</template>

<style scoped>
.service-workspace { padding-top:16px; } .service-toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; }
h3 { margin:0; font-size:13px; font-weight:600; } strong { font-size:13px; font-weight:600; min-width:0; overflow-wrap:anywhere; } p { margin:0; }
.service-row { padding:14px 0; border-bottom:1px solid var(--color-line-soft); }
.service-meta { font-size:12px; line-height:1.7; color:var(--color-mut); overflow-wrap:anywhere; }
.service-mono { font:12px/1.7 var(--font-mono); color:var(--color-mut); }
.service-error { white-space:pre-wrap; font-size:12px; color:var(--color-err); overflow-wrap:anywhere; }
.service-empty { padding:24px 0; font-size:13px; color:var(--color-mut); }
.service-output { margin:8px 0 0; max-height:320px; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; padding:12px; border-radius:var(--radius-md); background:var(--color-sunken); font:12px/1.6 var(--font-mono); }
</style>
