<script setup lang="ts">
import { reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";

import { DEFAULT_SERVICE_STARTUP_TIMEOUT_MS, type ManagedServiceDefinition, type WorkspaceRepositoryState } from "@vela/shared";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

const props = defineProps<{ workspaceId: string; workspaceRoot: string; repositories: WorkspaceRepositoryState[]; definitions: ManagedServiceDefinition[]; definition?: ManagedServiceDefinition; pending: boolean }>();
const emit = defineEmits<{ save: [definition: ManagedServiceDefinition]; cancel: [] }>();
const { t } = useI18n();
const form = reactive({
  id: props.definition?.id ?? crypto.randomUUID(), name: props.definition?.name ?? "", command: props.definition?.command ?? "",
  repositoryPath: props.definition?.repositoryPath ?? props.repositories[0]?.path ?? "", cwd: props.definition?.cwd ?? "",
  ports: props.definition?.ports.join(", ") ?? "", dependencies: [...(props.definition?.dependencies ?? [])],
  sourcePolicy: props.definition?.sourcePolicy ?? "unknown", trusted: props.definition?.trusted ?? false,
  keepAlive: props.definition?.keepAlive ?? false,
  healthType: props.definition?.health?.type ?? "none", healthPort: String(props.definition?.health?.port ?? ""),
  healthUrl: props.definition?.health?.url ?? "", healthTimeout: String(props.definition?.health?.timeoutMs ?? DEFAULT_SERVICE_STARTUP_TIMEOUT_MS),
});
const error = ref("");
watch(() => [form.command, form.repositoryPath, form.cwd, form.sourcePolicy, form.dependencies.join(",")], () => { form.trusted = false; });
function toggleDependency(id: string, checked: boolean | "indeterminate") {
  form.dependencies = checked === true ? [...form.dependencies, id] : form.dependencies.filter((item) => item !== id);
}
function save() {
  error.value = "";
  if (!form.name.trim() || !form.command.trim() || !form.repositoryPath || !form.trusted) { error.value = t("workspaceManagement.required"); return; }
  const ports = form.ports.trim() ? form.ports.split(",").map((port) => Number(port.trim())) : [];
  const validPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535;
  if (ports.some((port) => !validPort(port)) || (form.healthType === "tcp" && !validPort(Number(form.healthPort)))) { error.value = t("workspaceManagement.portsInvalid"); return; }
  emit("save", {
    id: form.id, workspaceId: props.workspaceId, workspaceRoot: props.workspaceRoot, name: form.name.trim(), command: form.command.trim(),
    repositoryPath: form.repositoryPath, cwd: form.cwd.trim() || undefined, ports: [...new Set(ports)], dependencies: [...form.dependencies],
    sourcePolicy: form.sourcePolicy, trusted: form.trusted, keepAlive: form.keepAlive,
    health: form.healthType === "none" ? undefined : { type: form.healthType === "tcp" ? "tcp" : "http", port: form.healthType === "tcp" ? Number(form.healthPort) : undefined, url: form.healthType === "http" ? form.healthUrl.trim() : undefined, timeoutMs: Number(form.healthTimeout) },
  });
}
</script>

<template>
  <form class="service-form" @submit.prevent="save">
    <h3>{{ t(`workspaceManagement.${definition ? 'editService' : 'createService'}`) }}</h3>
    <label class="service-field"><span>{{ t('workspaceManagement.name') }}</span><Input v-model="form.name" required /></label>
    <label class="service-field"><span>{{ t('workspaceManagement.repository') }}</span><Select v-model="form.repositoryPath"><SelectTrigger :aria-label="t('workspaceManagement.repository')"><SelectValue /></SelectTrigger><SelectContent><SelectItem v-for="repo in repositories" :key="repo.id" :value="repo.path">{{ repo.relativePath || repo.name }}</SelectItem></SelectContent></Select></label>
    <label class="service-field"><span>{{ t('workspaceManagement.commandLabel') }}</span><Textarea v-model="form.command" required class="min-h-16 font-[family-name:var(--font-mono)]" /></label>
    <label class="service-field"><span>{{ t('workspaceManagement.cwd') }}</span><Input v-model="form.cwd" :placeholder="form.repositoryPath" /></label>
    <label class="service-field"><span>{{ t('workspaceManagement.ports') }}</span><Input v-model="form.ports" inputmode="numeric" placeholder="3000, 8080" /></label>
    <div class="service-field"><span>{{ t('workspaceManagement.dependencies') }}</span><div class="flex flex-wrap gap-3"><label v-for="item in definitions.filter((item) => item.id !== form.id)" :key="item.id" class="service-check"><Checkbox :model-value="form.dependencies.includes(item.id)" @update:model-value="toggleDependency(item.id, $event)" />{{ item.name }}</label><span v-if="definitions.every((item) => item.id === form.id)" class="service-muted">{{ t('workspaceManagement.noDependencies') }}</span></div></div>
    <label class="service-field"><span>{{ t('workspaceManagement.sourcePolicy') }}</span><Select v-model="form.sourcePolicy"><SelectTrigger :aria-label="t('workspaceManagement.sourcePolicy')"><SelectValue /></SelectTrigger><SelectContent><SelectItem v-for="policy in (['runtime', 'codegen', 'unknown'] as const)" :key="policy" :value="policy">{{ t(`workspaceManagement.${policy}`) }}</SelectItem></SelectContent></Select></label>
    <label class="service-field"><span>{{ t('workspaceManagement.health') }}</span><Select v-model="form.healthType"><SelectTrigger :aria-label="t('workspaceManagement.health')"><SelectValue /></SelectTrigger><SelectContent><SelectItem v-for="kind in ['none', 'tcp', 'http']" :key="kind" :value="kind">{{ t(`workspaceManagement.${kind}`) }}</SelectItem></SelectContent></Select></label>
    <label v-if="form.healthType === 'tcp'" class="service-field"><span>{{ t('workspaceManagement.healthPort') }}</span><Input v-model="form.healthPort" type="number" min="1" max="65535" required /></label>
    <label v-if="form.healthType === 'http'" class="service-field"><span>{{ t('workspaceManagement.healthUrl') }}</span><Input v-model="form.healthUrl" type="url" required placeholder="http://localhost:3000/health" /></label>
    <label v-if="form.healthType !== 'none'" class="service-field"><span>{{ t('workspaceManagement.healthTimeout') }}</span><Input v-model="form.healthTimeout" type="number" min="50" :max="DEFAULT_SERVICE_STARTUP_TIMEOUT_MS" required /></label>
    <label class="service-check mt-3"><Checkbox v-model="form.keepAlive" />{{ t('workspaceManagement.keepAlive') }}</label>
    <label class="service-check mt-3"><Checkbox v-model="form.trusted" />{{ t('workspaceManagement.trust') }}</label>
    <p class="service-muted mt-1">{{ t('workspaceManagement.trustHint') }}</p>
    <p v-if="error" role="alert" class="service-error">{{ error }}</p>
    <div class="mt-3 flex justify-end gap-2"><Button type="button" variant="ghost" size="sm" :disabled="pending" @click="emit('cancel')">{{ t('workspaceManagement.cancel') }}</Button><Button type="submit" size="sm" :disabled="pending">{{ t('workspaceManagement.save') }}</Button></div>
  </form>
</template>

<style scoped>
.service-form { container-type:inline-size; max-width:720px; margin:16px 0; padding:16px; border:1px solid var(--color-line); border-radius:var(--radius-md); }
h3 { margin:0 0 12px; font-size:14px; font-weight:600; }
.service-field { display:grid; grid-template-columns:140px minmax(0,1fr); gap:12px; align-items:center; padding:6px 0; font-size:12px; color:var(--color-mut); }
.service-check { display:flex; align-items:center; gap:8px; font-size:12px; color:var(--color-txt); }
.service-muted { font-size:12px; line-height:1.6; color:var(--color-mut); }
.service-error { color:var(--color-err); font-size:12px; }
@container (max-width:540px) { .service-field { grid-template-columns:100px minmax(0,1fr); gap:8px; } }
@container (max-width:350px) { .service-field { grid-template-columns:minmax(0,1fr); gap:4px; } }
</style>
