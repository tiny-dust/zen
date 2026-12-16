<script setup lang="ts">
import { SquareTerminal, RefreshCw } from "@lucide/vue";
import type { WorkspaceLocalService } from "@vela/shared";
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { useWorkspaceStore } from "@/stores/workspace";
import { useAgentServicesStore } from "@/stores/agent-services";
import ServiceOutput from "./ServiceOutput.vue";

const props = defineProps<{ workspaceId: string; listener: WorkspaceLocalService }>();
const { t } = useI18n();
const agentServices = useAgentServicesStore();
const workspace = useWorkspaceStore();
const sessionIds = computed(() => new Set(workspace.groups.find(item => item.id === props.workspaceId)?.sessions?.map(item => item.id)));
const agent = computed(() => agentServices.items.find(item =>
  (item.cwd === props.listener.projectPath || sessionIds.value.has(item.sessionId.split("::")[0]!))
    && item.pids.some(pid => props.listener.pids.includes(pid))));
const label = computed(() => props.listener.ports.map(port => ":" + port).join(", "));
const expanded = ref(false);
const loading = ref(false);
const logs = ref<string>();
// Only fetch project-bound output when requested. Ordinary terminal stdout cannot be replayed.
async function refresh() {
  if (loading.value || agent.value) return;
  const pid = props.listener.pids[0];
  if (!pid) return;
  loading.value = true;
  try {
    const result = await window.vela?.workspaceManagement?.localServiceLogs?.(props.workspaceId, props.listener.projectPath, pid);
    logs.value = result?.source === "file" ? result.text : undefined;
  } catch {
    logs.value = undefined;
  } finally {
    loading.value = false;
  }
}
function toggle() {
  expanded.value = !expanded.value;
  if (expanded.value) void refresh();
}
</script>

<template>
  <div class="local-output">
    <div class="log-heading">
      <span class="port-label">{{ t('workspaceManagement.localRunning') }} · {{ label }}</span>
      <Button :aria-label="t('workspaceManagement.localLogs') + ' ' + label" :title="t('workspaceManagement.localLogs')" variant="ghost" size="icon-xs" class="log-toggle" :aria-expanded="expanded" @click="toggle">
        <SquareTerminal aria-hidden="true" />
      </Button>
      <Button v-if="expanded && !agent" variant="ghost" size="icon-sm" :disabled="loading"
        :aria-label="t('workspaceManagement.refreshLogs')" @click="refresh"><RefreshCw aria-hidden="true" /></Button>
    </div>
    <template v-if="expanded">
      <p class="log-origin">{{ agent ? t('workspaceManagement.terminalOutput') : t('workspaceManagement.localReadonly') }} · PID {{ listener.pids.join(", ") }}</p>
      <p v-if="loading" role="status">{{ t('workspaceManagement.loading') }}</p>
      <ServiceOutput v-else-if="agent || logs !== undefined" :label="label" :text="agent ? agent.output : logs" />
      <p v-else class="log-hint" role="status">{{ t("workspaceManagement.localLogUnavailable") }}</p>
    </template>
  </div>
</template>

<style scoped>
.local-output { min-width:0; max-width:100%; }
.local-output:has([aria-expanded="true"]) { flex-basis:100%; }
.log-heading { display:flex; align-items:center; flex-wrap:wrap; gap:3px; }
.port-label { font:var(--font-size-xs)/1.5 var(--font-mono); color:var(--color-ok); }
p { margin:4px; font-size:var(--font-size-xs); line-height:1.6; overflow-wrap:anywhere; color:var(--color-mut); }
</style>
