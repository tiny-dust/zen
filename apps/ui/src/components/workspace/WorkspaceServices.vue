<script setup lang="ts">
import { Tag } from "@/components/ui/tag";
import { storeToRefs } from "pinia";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import type { ManagedServiceDefinition, ManagedServiceInstance } from "@vela/shared";

import { serviceCanStop, visibleManagedServiceInstances } from "@/lib/managed-services";
import ConfirmDialog from "@/components/base/ConfirmDialog.vue";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import ServiceDefinitionForm from "./ServiceDefinitionForm.vue";
import WorkspaceProjectCatalog from "./WorkspaceProjectCatalog.vue";
import { useManagedServicesStore } from "@/stores/managed-services";

const props = defineProps<{ workspaceId: string; workspaceRoot: string; suspended?: boolean }>();
const emit = defineEmits<{ "directory-error": [message: string] }>();
const store = useManagedServicesStore();
const { error, pending, loading } = storeToRefs(store);
const instances = computed(() => visibleManagedServiceInstances(store.instancesForWorkspace(props.workspaceId)));
const definitions = computed(() => store.definitionsForWorkspace(props.workspaceId));
const { t } = useI18n();
const configuring = ref(false);
const catalog = ref<InstanceType<typeof WorkspaceProjectCatalog>>();
function reload() {
  void store.load(props.workspaceId, { select: false });
  void catalog.value?.load();
}
const localCount = computed(() => catalog.value?.localCount);
defineExpose({ reload, localCount });
const recipeRepositories = computed(() => {
  const paths = [...new Set([...(catalog.value?.repositoryPaths ?? []), ...definitions.value.map((item) => item.repositoryPath), ...instances.value.map((item) => item.repositoryPath), ...(props.workspaceRoot ? [props.workspaceRoot] : [])])];
  return paths.map((path) => ({ id: path, path, relativePath: path, name: path.split(/[\\/]/).pop() || path, branch: "", head: "", dirtyFiles: [], activeOperations: 0, pinnedServices: [] }));
});
const editing = ref<ManagedServiceDefinition | null | undefined>(undefined);
const confirmation = ref<{ action: "stop" | "restart" | "acknowledge"; item: ManagedServiceInstance } | { action: "remove"; item: ManagedServiceDefinition } | null>(null);
watch(() => props.workspaceId, id => {
  confirmation.value = null;
  editing.value = undefined;
  configuring.value = false;
  store.bindEvents();
  void store.load(id);
}, { immediate: true });
function requestControl(action: "stop" | "restart" | "acknowledge", item: ManagedServiceInstance) {
  confirmation.value = { action, item };
}
function dependencyName(id: string) { return definitions.value.find((item) => item.id === id)?.name || id; }
async function save(definition: ManagedServiceDefinition) {
  const current = editing.value;
  if (await store.save(definition)) {
    if (current === editing.value) editing.value = undefined;
  } else if (error.value) toast.err(error.value);
}
async function acquire(definition: ManagedServiceDefinition) {
  const ok = await store.acquireShared(definition);
  if (definition.workspaceId !== props.workspaceId || store.cancelled.has(definition.id)) return;
  if (!ok) toast.err(store.actionErrors[definition.id] || error.value || t("workspaceManagement.actionFailed"));
  else toast.ok(`${definition.name} · ${t("workspaceManagement.serviceStarted")}`);
}
function targetLabel(item: ManagedServiceInstance | ManagedServiceDefinition) {
  if (!("status" in item)) return item.name;
  return [item.name, item.version?.branch, ...item.ports.map(port => ":" + port), item.cwd].filter(Boolean).join(" · ");
}
const confirming = computed(() => {
  const target = confirmation.value;
  if (!target) return false;
  return target.action === "remove" ? store.isAcquiring(target.item) : store.instancePending(target.item);
});
async function confirm() {
  const action = confirmation.value;
  if (!action || confirming.value) return;
  const scope = props.workspaceId;
  confirmation.value = null;
  let ok: boolean;
  if (action.action === "remove") ok = await store.remove(action.item.id);
  else {
    const current = instances.value.find(item => item.id === action.item.id && item.startedAt === action.item.startedAt);
    if (!current || current.workspaceId !== scope) {
      toast.err(t("workspaceManagement.serviceChanged"));
      return;
    }
    if (action.action === "acknowledge") ok = current.status === "unknown" && await store.acknowledge(current.id);
    else {
      if (!serviceCanStop(current) || store.validationFor(current)) {
        toast.err(t("workspaceManagement.serviceChanged"));
        return;
      }
      ok = await store.controlShared(action.action, current);
    }
  }
  if (scope !== props.workspaceId) return;
  if (!ok && !store.cancelled.has(action.item.id)) toast.err(store.actionErrors[action.item.id] || error.value || t("workspaceManagement.actionFailed"));
}
</script>

<template>
  <div class="service-workspace">
    <WorkspaceProjectCatalog ref="catalog" :workspace-id="workspaceId" :suspended="suspended"
      :workspace-root="workspaceRoot" @directory-error="emit('directory-error', $event)" @control="requestControl" />
    <p v-if="error" class="service-error" role="alert">{{ error }}</p>
    <p v-if="loading && !definitions.length && !instances.length" class="service-meta" role="status">{{ t('workspaceManagement.loading') }}</p>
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
        <div class="service-toolbar mt-2"><Button size="xs" :disabled="store.isAcquiring(definition) || !definition.trusted" @click="acquire(definition)">{{ t('workspaceManagement.acquire') }}</Button><Button size="xs" variant="ghost" :disabled="pending" @click="editing = definition">{{ t('workspaceManagement.editService') }}</Button><Button size="xs" variant="ghost" class="text-[var(--color-del)]" :disabled="pending" @click="confirmation = { action: 'remove', item: definition }">{{ t('workspaceManagement.remove') }}</Button></div>
      </div>
    </section>
    <ConfirmDialog :open="!!confirmation" :title="t(`workspaceManagement.${confirmation?.action === 'acknowledge' ? 'acknowledgeTitle' : confirmation?.action === 'stop' ? 'stopTitle' : confirmation?.action === 'restart' ? 'restartTitle' : 'removeTitle'}`)" :description="confirmation ? t(`workspaceManagement.${confirmation.action === 'acknowledge' ? 'acknowledgeDescription' : confirmation.action === 'stop' ? 'stopDescription' : confirmation.action === 'restart' ? (confirmation.item.ownership === 'external' ? 'restartExternalDescription' : 'restartDescription') : 'removeDescription'}`, { name: targetLabel(confirmation.item), command: confirmation.item.command }) : ''" :confirm-label="t(`workspaceManagement.${confirmation?.action === 'acknowledge' ? 'acknowledge' : confirmation?.action === 'stop' ? 'stop' : confirmation?.action === 'restart' ? 'restart' : 'remove'}`)" :pending="confirming" @update:open="(open) => { if (!open) confirmation = null; }" @confirm="confirm" />
  </div>
</template>

<style scoped>
.service-workspace { min-width:0; } .service-toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; }
h3 { margin:0; font-size:13px; font-weight:600; } strong { font-size:13px; font-weight:600; min-width:0; overflow-wrap:anywhere; } p { margin:0; }
.service-row { padding:14px 0; border-bottom:1px solid var(--color-line-soft); }

.service-meta { font-size:12px; line-height:1.7; color:var(--color-mut); overflow-wrap:anywhere; }
.service-mono { min-width:0; overflow-wrap:anywhere; font:12px/1.7 var(--font-mono); color:var(--color-mut); }
.service-error { white-space:pre-wrap; font-size:12px; color:var(--color-err); overflow-wrap:anywhere; }
.service-empty { padding:24px 0; font-size:13px; color:var(--color-mut); }
</style>
